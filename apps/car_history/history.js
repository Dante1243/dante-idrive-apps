'use strict';
/*
 * history.js - what the engine unit keeps about the car, turned into pages. No car in here: values in,
 * pages out.
 *
 *   const h = build(vals, { vin, clusterKm, at, prev });
 *     vals       { '40A3': [number|null, ...], ... }: each identifier's values in catalog.js's order; an
 *                identifier the unit did not answer is left out, a value it marks as not there is null
 *     vin        the unit's VIN, clusterKm the instrument cluster's odometer (both optional), at when it was read
 *     prev       an earlier reading's snap (below) with its at: what changed since is shown and judged
 *   h.pages      [{ name, panels: [{ title, rows: [{ l, v, c } | { bar: [{ p, c }] } | { legend: [{ l, v, c, f }] } | { note, c }] }] }]
 *                c: '' | 'dim' | 'go' | 'warn' | 'crit'; bar: shares, drawn as one stacked bar; legend: what the
 *                bar's bands are, one after the other on a line: a dot in the band's colour c (a '2' at its end:
 *                the paler one), the band l, its share v (f: the tone of v, when it stands out)
 *     x.ids      every identifier asked, to say which did not answer
 *   h.notes      [{ t, c }]: what stands out, in plain words (also the Summary page's last panel)
 *   h.lines      the same as plain text, for the QR report
 *     x.part     the reading was cut short: said, and no clean bill given
 *   h.snap       { km, hours, starts, knock, misf, cyl }: this reading's counters, to keep for next time (cyl: the
 *                misfires cylinder by cylinder, so one that did not answer once is not taken for new misfires)
 *   h.answered   how many of the identifiers answered
 *
 * These are the unit's own figures as BMW's description of it names them. What a first car showed (a G20 330i,
 * 2026-12-22) is built in: a row whose identifier did not answer is left out rather than shown empty; a counter
 * at its type's highest value is "not there" (a four cylinder's cylinders 5 and 6, a mode never driven in); the
 * shares by temperature and the driving modes start again at some reset (212 km of modes on a car of 89,731 km,
 * the outside temperature that of the last weeks) and say so; the oil history's fuel figure runs over the
 * distance given with it, which was the car's life. Counters start again with a replaced unit, some with a
 * reflash: one lower than last time is said to be lower, not taken off. The start counters are named after the last
 * starter motor change (LETZT_STARTERTAUSCH). Where a figure is worked out here, it says so; where it is the car's own
 * estimate, that too.
 */
const isNum = (v) => typeof v === 'number' && isFinite(v);
const sep = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const km = (n) => (isNum(n) ? sep(n) + ' km' : '--');
const pct = (n, d) => (isNum(n) ? n.toFixed(d == null ? (n > 0 && n < 10 ? 1 : 0) : d) + ' %' : '--');
const count = (n) => (isNum(n) ? sep(n) : '--');
const plus = (n) => (n > 0 ? '+' : '') + sep(n);
const HOURS_MAX = 6553;          // 583D is 16 bit in steps of 6 min: it can say no more
const FULL_KM = 100000;          // every bit of it set is its end only on a car that has gone this far, else "not there"
const SPEED_MAX = 130;           // km/h: an average over this is an hour counter that started again (a replaced unit)
const ODO_NOTE = 1000, ODO_MARK = 100;     // km the two odometers are apart: said as standing out, marked on its row
const LOWER = 'lower than last time';
const UNCLEAR = 'not clear (reads 255)';      // a one byte counter with every bit set: full, or not there, and the unit does not say which
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** A time as "1 Dec 2026". */
const day = (ms) => { const d = new Date(ms); return d.getDate() + ' ' + MONTH[d.getMonth()] + ' ' + d.getFullYear(); };
const RECENT = 'Since its last reset, not the car\'s life';

/** A bar's bands as a legend row: the band, its value, a dot in its colour; with skip, a band of nought is left out. */
function legend(labels, vals, cs, fmt, flag, skip) {
    const items = [];
    labels.forEach((l, i) => { if (!(skip && !(vals[i] > 0))) items.push({ l, v: fmt(vals[i], i), c: cs[i], f: flag ? flag(vals[i], i) : '' }); });
    return { legend: items };
}
/** Counts or times by band as a stacked bar and its legend in shares of the whole: [bar, legend], or null (none, or one missing). */
function histo(labels, vals, cs) {
    if (!vals.every(isNum)) return null;
    const sum = vals.reduce((a, b) => a + b, 0);
    if (!(sum > 0)) return null;
    return [{ bar: vals.map((p, i) => ({ p, c: cs[i] })) }, legend(labels, vals.map((v) => v * 100 / sum), cs, (v) => pct(v), null, true)];
}

/** Seconds as "12 h" / "45 min" / "30 s". */
function span(s) {
    if (!isNum(s)) return '--';
    if (s >= 36000) return sep(s / 3600) + ' h';
    if (s >= 3600) return (s / 3600).toFixed(1) + ' h';
    if (s >= 90) return Math.round(s / 60) + ' min';
    return Math.round(s) + ' s';
}

/**
 * The 5 day log: the odometer now in full, the five days before "shortened" to 16 bit. Taken as the low 16 bits
 * of the odometer on that day; used only when that gives days that make sense (never backwards, never 3000 km, and
 * none of them nought: a day not logged yet).
 */
function days(cur, shorts) {
    if (!isNum(cur) || shorts.some((s) => !isNum(s) || s === 0)) return null;
    const full = shorts.map((s) => { let f = cur - (cur % 65536) + s; if (f > cur) f -= 65536; return f; });
    const at = [cur].concat(full), out = [];
    for (let i = 0; i < 5; i++) { const d = at[i] - at[i + 1]; if (d < 0 || d > 3000) return null; out.push(d); }
    return out;
}

/**
 * The odometer the unit keeps in its own memory (2540: three bytes, no rule given). Read both ways round and in
 * steps of 1 and 10 km; taken only when one of them is within 1 % of the odometer it reports elsewhere.
 */
function memoryKm(bytes, near) {
    if (!bytes || bytes.length < 3 || bytes.some((b) => !isNum(b)) || !isNum(near) || near <= 0) return null;
    const be = bytes[0] * 65536 + bytes[1] * 256 + bytes[2], le = bytes[2] * 65536 + bytes[1] * 256 + bytes[0];
    const fit = [be, le, be * 10, le * 10].filter((k) => Math.abs(k - near) <= Math.max(20, near * 0.01));
    return fit.length ? fit[0] : null;
}

function build(vals, x) {
    x = x || {};
    const g = (id, i) => { const a = vals[id], v = a ? a[i || 0] : null; return isNum(v) ? v : null; };
    const has = (id) => Array.isArray(vals[id]);
    const row = (l, v, c) => ({ l, v, c: v === '--' ? 'dim' : c || '' });
    const notes = [];
    const note = (t, c) => notes.push({ t, c: c || 'warn' });
    const sum = (ids) => (ids.every((id) => g(id) !== null) ? ids.reduce((a, id) => a + g(id), 0) : null);
    // counters of which some did not answer: what the others counted is the least there can be (0: nothing to say)
    const least = (ids) => (sum(ids) === null ? ids.reduce((a, id) => a + (g(id) || 0), 0) : 0);

    /* ---- the car ---- */
    const dmeKm = g('40A3', 0) || null, clusterKm = isNum(x.clusterKm) ? x.clusterKm : null;
    // (every bit of the hour counter set, 6,553.5 h: at its end on a car with the kilometres for it, else not there)
    const hRaw = g('583D'), hours = hRaw === null || (hRaw / 60 >= HOURS_MAX + 0.5 && !(dmeKm >= FULL_KM)) ? null : Math.min(HOURS_MAX, hRaw / 60), hoursFull = hours !== null && hours >= HOURS_MAX;
    const starts = g('57A4'), autoStarts = g('57A3');
    const avg = isNum(dmeKm) && isNum(hours) && hours > 1 && !hoursFull ? dmeKm / hours : null, speed = avg !== null && avg <= SPEED_MAX ? avg : null;
    const diff = isNum(dmeKm) && isNum(clusterKm) ? Math.abs(dmeKm - clusterKm) : null;
    const memKm = has('2540') ? memoryKm(vals['2540'], dmeKm) : null;
    const car = [
        row('VIN (engine unit)', x.vin || '--'),
        row('Odometer, instrument cluster', km(clusterKm)),
        row('Odometer, engine unit', km(dmeKm), diff >= ODO_NOTE ? 'crit' : diff >= ODO_MARK ? 'warn' : ''),
    ];
    if (memKm !== null) car.push(row('Odometer, engine unit\'s own memory', km(memKm)));
    car.push(row('Engine running time', hours === null ? '--' : (hoursFull ? 'over ' : '') + sep(hours) + ' h'));
    car.push(row('Average speed (worked out)', speed === null ? '--' : Math.round(speed) + ' km/h'));
    // (a unit that gives the same figure for both counts every start in one: said so, not shown twice; both count
    // from the last starter motor change)
    if (starts !== null && autoStarts !== null && autoStarts !== starts) { car.push(row('Starts on this starter motor', count(starts))); car.push(row('... by auto start-stop', count(autoStarts))); }
    else car.push(row(starts !== null && autoStarts === starts ? 'Starts on this starter, start-stop included' : 'Starts on this starter motor', count(starts)));
    if (has('4883')) car.push(row('Starts that failed or stalled', count(g('4883')), g('4883') > 0 ? 'warn' : ''));
    if (has('4AB3')) car.push(row('Driven with the engine light on', km(g('4AB3')), g('4AB3') >= 1 ? 'warn' : ''));
    // the oil history's fuel figure runs over the car's whole life (7,515 l at 89,731 km on the first car read)
    const lifeL = g('404F', 2), lifeKm = g('404F', 1);
    if (lifeL > 0) {
        car.push(row('Fuel burnt on record', sep(lifeL) + ' l'));
        if (lifeKm > 0) { car.push(row('... over', km(lifeKm))); car.push(row('... average (worked out)', (lifeL * 100 / lifeKm).toFixed(1) + ' l/100 km')); }
    }
    // (nought is what a car that does not work it out says too: no row)
    const eth = [g('550D'), g('5939') <= 1 ? g('5939') * 100 : 0, g('5938') <= 1 ? g('5938') * 100 : 0].filter((v) => v > 0)[0];
    if (eth > 0) car.push(row('Ethanol in the fuel (car\'s estimate)', pct(eth, 0)));
    if (diff >= ODO_NOTE) note('The cluster and the engine unit disagree on the odometer by ' + km(diff), 'crit');
    if (speed !== null && speed < 20) note('Average speed ' + Math.round(speed) + ' km/h: mostly town driving or idling');
    if (g('4AB3') >= 1) note(km(g('4AB3')) + ' driven with the engine light on');

    /* ---- combustion (before the days: what changed since last time needs its sums) ---- */
    const knockIds = ['4B10', '4B11', '4B12', '4B13', '4B14', '4B15', '4B20', '4B21', '4B22'];
    const knock = sum(knockIds), knockMin = least(knockIds);
    // the engine's cylinders, where the unit says how many; else every counter that is there
    const nCyl = g('4502') >= 2 && g('4502') <= 6 ? g('4502') : 6;
    // (65,535 is the counter's "not there", also in a reading kept from before that was known)
    const cyl = ['4B23', '4B24', '4B25', '4B30', '4B31', '4B32'].slice(0, nCyl).map((id) => (g(id) === 65535 ? null : g(id)));
    const anyCyl = cyl.some(isNum), misf = cyl.filter(isNum).reduce((a, b) => a + b, 0);
    const comb = [];
    if (knock !== null) {
        comb.push(row('Super-knock events', count(knock), knock > 0 ? 'warn' : 'go'));
        // where: three rev bands, each by three load bands (the description numbers them, it gives no figures)
        if (knock > 0) [0, 1, 2].forEach((b) => comb.push(row('... rev band ' + (b + 1) + ', by load band 1 / 2 / 3', [0, 1, 2].map((l) => count(g(knockIds[b * 3 + l]))).join(' / '))));
    } else if (knockMin > 0) comb.push(row('Super-knock events', 'at least ' + count(knockMin), 'warn'));
    const irreg = g('554B');
    if (has('554B')) comb.push(irreg === 255 ? row('Irregular combustion events', UNCLEAR, 'dim') : row('Irregular combustion events', count(irreg), irreg > 0 ? 'warn' : ''));
    cyl.forEach((n, i) => { if (n !== null) comb.push(row('Misfires counted, cylinder ' + (i + 1), count(n), n > 0 ? 'warn' : '')); });
    if (has('58DB')) comb.push(row('Misfires that count for emissions', count(g('58DB')), g('58DB') > 0 ? 'warn' : ''));
    // (cylinders 5 and 6 have counters of their own, not read here)
    const sparkIds = ['572A', '572B', '572C', '572D'].slice(0, Math.min(4, nCyl)), spark = sum(sparkIds), sparkMin = least(sparkIds);
    if (spark !== null || sparkMin > 0) comb.push(row(nCyl <= 4 ? 'Spark duration faults, all cylinders' : 'Spark duration faults, cylinders 1 to 4', spark !== null ? count(spark) : 'at least ' + count(sparkMin), spark > 0 || sparkMin > 0 ? 'warn' : ''));
    if (has('589D')) comb.push(row('Valve lift control faults', count(g('589D')), g('589D') > 0 ? 'warn' : ''));
    if (g('5954') !== null) comb.push(row('Flywheel vibration events, in its life', count(g('5954')), g('5954') > 0 ? 'warn' : ''));
    if (!comb.length) comb.push(row('Combustion counters', '--'));
    if (knock > 0) note(sep(knock) + (knock === 1 ? ' super-knock event' : ' super-knock events') + ' on record');
    if (knockMin > 0) note('At least ' + sep(knockMin) + (knockMin === 1 ? ' super-knock event' : ' super-knock events') + ' on record (not every counter answered)');
    if (misf > 0) note(sep(misf) + ' misfires in the cylinders\' counters');

    /* ---- the last days, and since the reading before ---- */
    const snap = { km: dmeKm, hours: hoursFull ? null : hours, starts, knock, misf: anyCyl ? misf : null, cyl };
    const d5 = days(dmeKm, [1, 2, 3, 4, 5].map((i) => g('40A3', i)));
    const last = [];
    if (d5) ['In the last day', '1 to 2 days ago', '2 to 3 days ago', '3 to 4 days ago', '4 to 5 days ago'].forEach((l, i) => last.push(row(l, km(d5[i]))));
    const p = x.prev && isNum(x.prev.at) ? x.prev : null;
    if (p) {
        const since = day(p.at);
        const delta = (k) => (isNum(snap[k]) && isNum(p[k]) ? snap[k] - p[k] : null);
        // misfires: only the cylinders both readings have (an older reading kept their sum alone)
        const each = Array.isArray(p.cyl) ? cyl.map((n, i) => (isNum(n) && isNum(p.cyl[i]) ? n - p.cyl[i] : null)).filter(isNum) : null;
        const dMisf = !each ? delta('misf') : !each.length ? null : each.some((n) => n < 0) ? -1 : each.reduce((a, b) => a + b, 0);
        const moved = (l, d, v, c) => { if (d !== null) last.push(d < 0 ? row(l, LOWER) : row(l, v(d), c)); };
        last.push(row('Since the reading of ' + since, ''));
        moved('... driven', delta('km'), km);
        moved('... engine running', delta('hours'), (d) => (d < 10 ? d.toFixed(1) : sep(d)) + ' h');
        moved('... starts', delta('starts'), count);
        moved('... super-knock events', delta('knock'), plus, delta('knock') > 0 ? 'crit' : 'go');
        moved('... misfires', dMisf, plus, dMisf > 0 ? 'warn' : 'go');
        if (delta('knock') > 0) note(sep(delta('knock')) + ' more super-knock ' + (delta('knock') === 1 ? 'event' : 'events') + ' since ' + since, 'crit');
    }
    if (!last.length) last.push(row('Odometer log', '--'));

    /* ---- engine ---- */
    // five shares that make a whole: all nought is a record not started, well over 100 % five that are not there
    const share = (ids) => { const v = ids.map((id) => g(id)), all = v.every(isNum) ? v.reduce((a, b) => a + b, 0) : 0; return all > 0 && all <= 105 ? v : v.map(() => null); };
    const oilT = share(['4AF0', '4AF1', '4AF2', '4AF3', '4AF4']);
    const bar = (v, cs) => (v.some((s) => s === null) ? null : { bar: v.map((s, i) => ({ p: s, c: cs[i] })) });
    const HEAT = ['cold', 'go', 'warn', 'hot', 'crit'];
    const hotFlag = (v, i) => (i >= 3 && v >= 0.5 ? (i === 4 ? 'crit' : 'warn') : '');
    const oil = [];
    if (bar(oilT, HEAT)) {
        oil.push(row('Engine oil, share of running time', ''));
        oil.push(bar(oilT, HEAT));
        oil.push(legend(['<80\u00B0C', '80-110\u00B0C', '110-135\u00B0C', '135-150\u00B0C', '>150\u00B0C'], oilT, HEAT, (v) => pct(v), hotFlag));
        oil.push(row(RECENT, ''));
        if (oilT[0] > 50) note('Oil under 80\u00B0C for ' + pct(oilT[0], 0) + ' of the running time counted: mostly short trips');
        if (oilT[3] + oilT[4] >= 1) note('Oil over 135\u00B0C for ' + pct(oilT[3] + oilT[4]) + ' of the running time counted', oilT[4] >= 0.5 ? 'crit' : 'warn');
    }
    const catT = [0, 1, 2, 3, 4].map((i) => g('40F0', i)), catSum = catT.every(isNum) ? catT.reduce((a, b) => a + b, 0) : null;
    if (catSum > 0) { oil.push(row('Catalyst, time by temperature class', span(catSum))); histo(['Class 1', '2', '3', '4', '5'], catT, HEAT).forEach((r) => oil.push(r)); }
    // the highest the unit has seen (a figure outside what an engine can be is one it never set)
    const peak = (id) => { const v = g(id); return v !== null && v > -40 && v < 400 ? v : null; };
    const peakAir = peak('5519') !== null ? peak('5519') : peak('551A');
    if (peak('5516') !== null) oil.push(row('Highest engine temperature on record', Math.round(peak('5516')) + '\u00B0C', peak('5516') >= 125 ? 'warn' : ''));
    if (peakAir !== null) oil.push(row('Highest intake air temperature on record', Math.round(peakAir) + '\u00B0C'));
    if (!oil.length) oil.push(row('Temperature record', '--'));

    // component protection: extra fuel to keep the exhaust side's parts from overheating, as the unit logs it (a panel
    // of its own on a car that has it: under Wear its last rows did not fit)
    const prot = [];
    if (has('E83E')) {
        const bs = (i) => g('E83E', i), all = (a) => (a.every((i) => bs(i) !== null) ? a.reduce((n, i) => n + bs(i), 0) : null);
        const secs = all([0, 1, 2, 3]), n = all([20, 21, 22]);
        prot.push(row('Extra fuel to keep hot parts safe', ''));
        prot.push(row('Time in protection', span(secs)));
        prot.push(row('Times it stepped in', count(n)));
        if (n > 0) {
            prot.push(row('... by length class 1 / 2 / 3', [20, 21, 22].map((i) => count(bs(i))).join(' / ')));
            prot.push(row('... by richest mixture class 1 / 2 / 3', [23, 24, 25].map((i) => count(bs(i))).join(' / ')));
        }
        const bySpeed = secs > 0 ? histo(['Speed class 1', '2', '3', '4'], [0, 1, 2, 3].map(bs), ['cold', 'go', 'warn', 'crit']) : null;
        if (bySpeed) bySpeed.forEach((r) => prot.push(r));
        if (bs(32) !== null) prot.push(row('Counted over', km(bs(32))));
    }

    // (a spark plug record of noughts was never started)
    const plugRec = has('4163') && (g('4163', 2) > 0 || !!g('4163', 1));
    const cat = g('5768'), plugLeft = plugRec ? g('4163', 1) : g('5489') || null, plugKm = g('4163', 2), left = (n) => (n !== null && n <= 0 ? 'due' : km(n));
    // a set with kilometres on it and no figure for what is left (nought or every bit set, which may be used up or not
    // worked out): not said to be due, nor passed over
    const plugUnclear = plugLeft === null && (plugRec ? plugKm > 0 : has('5489') && g('5488') > 0);
    const wear = [];
    if (cat !== null) wear.push(row('Catalyst ageing (0 new, 100 aged)', pct(cat * 100, 0), cat >= 0.5 ? 'warn' : ''));
    if (plugRec) {
        wear.push(row('Spark plugs: driven on this set', km(plugKm)));
        wear.push(row('Spark plugs: left (car\'s estimate)', left(plugLeft), plugLeft !== null && plugLeft < 5000 ? 'warn' : ''));
    } else {
        if (g('5488') !== null) wear.push(row('Spark plugs: wear so far, as km driven', km(g('5488'))));
        if (plugLeft !== null || plugUnclear) wear.push(row('Spark plugs: left (car\'s estimate)', left(plugLeft), plugLeft !== null && plugLeft < 5000 ? 'warn' : ''));
    }
    if (has('55A4')) wear.push(row('Spark plug burn-clean runs', count(g('55A4'))));
    if (g('558F') !== null) wear.push(row('Fuel pump running time', sep(g('558F')) + ' h'));
    if (g('558E') > 0) wear.push(row('Fuel pump module, distance', km(g('558E'))));
    if (has('417B')) {
        wear.push(row('Valve lift position faults', count(g('417B', 0)), g('417B', 0) > 0 ? 'warn' : ''));
        wear.push(row('... warnings, lasting / passing', count(g('417B', 1)) + ' / ' + count(g('417B', 2)), g('417B', 1) > 0 ? 'warn' : ''));
    }
    if (g('593A') !== null) wear.push(row('Fuel in the oil', g('593A').toFixed(g('593A') < 10 ? 1 : 0) + ' g'));
    // a car with no particulate filter answers nought to all of it: not shown
    if (g('5444') > 0 || g('4119', 0) > 0 || g('4119', 2) > 0) {
        wear.push(row('Particulate filter soot', g('5444') === null ? '--' : g('5444').toFixed(1) + ' g'));
        wear.push(row('Filter regenerations (passive / active)', count(g('4119', 0)) + ' / ' + count(g('4119', 2))));
    }
    if (g('59D1') > 0) wear.push(row('Highest clutch speed stored', sep(g('59D1')) + ' rpm'));
    if (!wear.length) wear.push(row('Wear figures', '--'));
    if (cat >= 0.5) note('Catalyst ' + pct(cat * 100, 0) + ' aged (car\'s estimate)');
    if (plugLeft !== null && plugLeft < 5000) note(plugLeft <= 0 ? 'Spark plugs are due (car\'s estimate)' : 'Spark plugs: about ' + km(plugLeft) + ' left (car\'s estimate)');

    /* ---- use ---- */
    const dist = { eco: g('4095', 3), comfort: g('4095', 5), sport: g('4095', 7) };
    const sumD = [dist.eco, dist.comfort, dist.sport].every(isNum) ? dist.eco + dist.comfort + dist.sport : null;
    // (a first car: 598 km counted, 212 of them in Sport and none in the other two: the rest is in a mode the unit
    // does not count apart)
    const allD = g('4095', 1), whole = sumD === null ? null : Math.max(sumD, allD || 0), other = whole !== null && whole - sumD >= 1 ? whole - sumD : 0;
    const modes = [];
    if (whole > 0) modes.push({ bar: [{ p: dist.eco, c: 'go' }, { p: dist.comfort, c: 'cold' }, { p: dist.sport, c: 'crit' }, { p: other, c: 'dim' }] });
    const modeRow = (l, d, i) => row(l, d === null ? '--' : km(d) + (whole > 0 ? '  ' + pct(d * 100 / whole, 0) : '') + (d > 0 && g('4095', i) !== null ? '  ' + g('4095', i).toFixed(1) + ' l/100' : ''));
    if (has('4095')) {
        modes.push(modeRow('Eco Pro', dist.eco, 2), modeRow('Comfort', dist.comfort, 4), modeRow('Sport', dist.sport, 6));
        if (other > 0) modes.push(row('Other modes (worked out)', km(other) + '  ' + pct(other * 100 / whole, 0)));
        if (allD !== null) modes.push(row('Distance counted', km(allD)));
        if (g('4095', 0) > 0) modes.push(row('Average over all of it', g('4095', 0).toFixed(1) + ' l/100 km'));
        if (g('4095', 9) !== null) modes.push(row('Time idling', span(g('4095', 9))));
        if (g('4095', 8) > 0) modes.push(row('Fuel while idling', g('4095', 8).toFixed(2) + ' l/h'));
        // (a car whose modes were never reset has them over nearly all its kilometres: no "not the car's life" there)
        // (nor on a car that gives no odometer to hold them against)
        const lifeOf = dmeKm || clusterKm;
        modes.push(row(!(allD > 0) ? RECENT : !lifeOf || allD >= lifeOf * 0.9 ? 'Counted over ' + km(allD) : 'Counted over the last ' + km(allD) + ', not the car\'s life', ''));
        if (whole >= 500 && dist.sport / whole > 0.5) note('Sport mode for ' + pct(dist.sport * 100 / whole, 0) + ' of the last ' + km(whole) + ' counted');
    } else modes.push(row('Driving modes', '--'));
    const COOL = ['cold', 'go', 'go', 'warn', 'crit'];
    const outT = share(['4AFA', '4AFB', '4AFC', '4AFD', '4AFE']), gbT = share(['4AF5', '4AF6', '4AF7', '4AF8', '4AF9']);
    const outside = [];
    if (bar(outT, COOL)) {
        outside.push(row('Outside temperature, share of running time', ''));
        outside.push(bar(outT, COOL));
        outside.push(legend(['<3\u00B0C', '3-19\u00B0C', '20-29\u00B0C', '30-39\u00B0C', '>39\u00B0C'], outT, COOL, (v) => pct(v)));
    } else outside.push(row('Outside temperature shares', '--'));
    if (bar(gbT, HEAT)) {
        outside.push(row('Gearbox oil, share of running time', ''));
        outside.push(bar(gbT, HEAT));
        outside.push(legend(['<80\u00B0C', '80-109\u00B0C', '110-124\u00B0C', '125-129\u00B0C', '>129\u00B0C'], gbT, HEAT, (v) => pct(v), hotFlag));
        if (gbT[3] + gbT[4] >= 1) note('Gearbox oil over 125\u00B0C for ' + pct(gbT[3] + gbT[4]) + ' of the running time counted');
    } else outside.push(row('Gearbox oil temperature shares', '--'));
    if (bar(outT, COOL) || bar(gbT, HEAT)) outside.push(row(RECENT, ''));

    /* ---- service ---- */
    const oilS = g('411A', 2), setKm = g('5451');
    const oilRows = [];
    if (g('4404') !== null) oilRows.push(row('Driven on this oil', km(g('4404'))));
    else if (setKm > 0 && isNum(dmeKm) && dmeKm >= setKm) oilRows.push(row('Since the oil level was set (worked out)', km(dmeKm - setKm)));
    if (g('4412') !== null) oilRows.push(row('Months on this oil', count(g('4412'))));
    // (nought hours with nought left: a record never started, not an oil used up)
    const oilRec = oilS > 0 || g('411A', 0) > 0 || g('411A', 1) > 0;
    if (oilRec && oilS !== null) oilRows.push(row('Engine hours on this oil', oilS < 36000 ? (oilS / 3600).toFixed(1) + ' h' : sep(oilS / 3600) + ' h'));
    if (oilRec) oilRows.push(row('Oil life left, by fuel / by hours', pct(g('411A', 1), 0) + ' / ' + pct(g('411A', 0), 0)));
    if (g('4411')) oilRows.push(row('Distance left, by fuel used', left(g('4411')), g('4411') < 1000 ? 'warn' : ''));
    if (g('4411') && g('4411') < 1000) note(g('4411') <= 0 ? 'Engine oil is due, by fuel used (car\'s estimate)' : 'Engine oil: about ' + km(g('4411')) + ' left, by fuel used (car\'s estimate)');
    if (g('5450') > 0) oilRows.push(row('Oil level after the last change', g('5450').toFixed(0) + ' mm'));
    if (has('581F')) oilRows.push(row('Odometer at the last low oil warning', g('581F') ? km(g('581F')) : g('581F') === 0 ? 'none stored' : '--'));
    if (!oilRows.length) oilRows.push(row('Oil record', '--'));
    // (its quality figure at nought: shown, but not held up as something to look at)
    const soh = g('40B5', 11) > 0 && g('40B5', 11) <= 100 ? g('40B5', 11) : null, weak = soh !== null && soh < 70 && g('40B5', 12) !== 0, deepFull = g('59B3') === 255, deep = deepFull ? null : g('59B3'), changes = g('40AA', 0);
    const batt = [];
    if (has('40B5')) batt.push(row('Battery health (car\'s estimate)', pct(soh, 0), weak ? 'warn' : ''));
    if (g('59A4') > 0) batt.push(row('Capacity when full (car\'s estimate)', sep(g('59A4')) + ' Ah'));
    if (g('5988') !== null) batt.push(row('Full charge cycles', count(g('5988'))));
    if (has('59B3')) batt.push(deepFull ? row('Deep discharges', UNCLEAR, 'dim') : row('Deep discharges', count(deep), deep > 0 ? 'warn' : ''));
    if (has('40AA')) {
        batt.push(row('Battery changes registered', count(changes)));
        if (changes > 0) batt.push(row('Odometer when the last one went in', km(g('40AA', 1))));
        if (changes > 1) batt.push(row('... and the one before', km(g('40AA', 2))));
    } else if (g('59A2') > 0) batt.push(row('Odometer when this battery went in', km(g('59A2'))));
    if (!batt.length) batt.push(row('Battery record', '--'));
    // charging: the voltage and the battery's temperature with the alternator working, as shares of that time
    const charge = [];
    const volt = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => g('40C1', i));
    if (volt.every(isNum)) {
        // (a ninth class, 10 to 11 V, on some software: with the others under 12 V)
        const v = [volt[0] + volt[1] + volt[2] + (g('40C1', 8) || 0), volt[3], volt[4], volt[5], volt[6] + volt[7]];
        const hv = histo(['<12 V', '12-13 V', '13-14 V', '14-15 V', '>15 V'], v, ['crit', 'warn', 'go', 'cold', 'hot']);
        if (hv) { charge.push(row('Voltage while charging', span(v.reduce((a, b) => a + b, 0)))); hv.forEach((r) => charge.push(r)); }
    }
    const btemp = [0, 1, 2, 3, 4].map((i) => g('40A2', i)), ht = histo(['<0\u00B0C', '0-10\u00B0C', '10-30\u00B0C', '30-60\u00B0C', '>60\u00B0C'], btemp, ['cold', 'cold2', 'go', 'warn', 'crit']);
    if (ht) { charge.push(row('Battery temperature while charging', span(btemp.reduce((a, b) => a + b, 0) * 60))); ht.forEach((r) => charge.push(r)); }
    if (g('40DA', 0) !== null && g('40DA', 1) !== null) charge.push(row('Alternator at high load for', span(g('40DA', 0) + g('40DA', 1))));
    if (!charge.length) charge.push(row('Charging record', '--'));
    // the last days: charge in or out each day (parked / driving), and the charge it needs to start
    const signed = (n) => (n === null ? '-' : (n > 0 ? '+' : '') + n);
    const bdays = [];
    if (has('40A6') && [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].some((i) => g('40A6', i) !== null)) {
        bdays.push(row('Charge balance, alternator off / on', ''));
        ['Today', '1 day back', '2 days back', '3 days back', '4 days back', '5 days back'].forEach((l, i) => bdays.push(row(l, signed(g('40A6', 1 + i * 2)) + ' / ' + signed(g('40A6', 2 + i * 2)) + ' Ah')));
    }
    const need = [0, 1, 2, 3, 4, 5].map((i) => (g('40A5', i) >= 0 && g('40A5', i) <= 100 ? g('40A5', i) : null));
    if (need.some(isNum)) bdays.push(row('Charge needed to start, last 6 days', need.map((n) => (n === null ? '-' : n)).join(' ') + ' %'));
    const park = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => g('40B0', i));
    if (park.every(isNum)) {
        const pk = [park[0] + park[1]].concat(park.slice(2)), hp = histo(['gained', '0-5 Ah', '5-10', '10-15', '15-25', '25-50', '>50 Ah'], pk, ['go', 'cold', 'cold2', 'warn', 'warn2', 'hot', 'crit']);
        if (hp) { bdays.push(row('Times parked, by charge lost', count(pk.reduce((a, b) => a + b, 0)))); hp.forEach((r) => bdays.push(r)); }
    }
    if (!bdays.length) bdays.push(row('Battery days', '--'));
    if (weak) note('Battery health ' + pct(soh, 0) + ' (car\'s estimate)');
    if (deep > 0) note(sep(deep) + (deep === 1 ? ' deep discharge' : ' deep discharges') + ' of the battery on record');
    const remote = has('4162') ? [
        row('Remote start, total running', span(g('4162', 0))),
        row('... with the alternator at its limit', span(g('4162', 1))),
        row('Battery charged while running', g('4162', 6) === null ? '--' : sep(g('4162', 6)) + ' Ah'),
    ] : [row('Remote start record', '--')];

    /* ---- more ---- */
    // the radiator fan: hours in each of twelve drive bands (the description numbers them, lowest first)
    const fanH = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => g('4160', i)), fanSum = fanH.every(isNum) ? fanH.reduce((a, b) => a + b, 0) : null;
    const fan = [];
    const FANC = ['cold', 'cold2', 'go', 'go2', 'go', 'warn', 'warn2', 'warn', 'hot', 'hot2', 'crit', 'crit2'];
    if (fanSum > 0) {
        fan.push({ bar: fanH.map((h, i) => ({ p: h, c: FANC[i] })) });
        fan.unshift(row('Radiator fan, time by drive band', sep(fanSum) + ' h'));
        fan.push(legend(['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'], fanH.map((h) => h * 100 / fanSum), FANC, (v) => pct(v), null, true));
        const thr = [17, 18, 19, 20, 21, 22, 23, 24].map((i) => g('4160', i));
        if (thr.every(isNum) && thr.some((v) => v > 0)) fan.push(row('Where each band ends, drive %', thr.map((v) => Math.round(v)).join(' ')));
    } else fan.push(row('Fan record', '--'));
    // start-stop: how long the engine stood at each stop
    const stops = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => g('40BD', i)), hs = histo(['<1 s', '1-5 s', '5-10 s', '10-15 s', '15-20 s', '20-30 s', '30-60 s', '>60 s'], stops, ['cold', 'cold2', 'go', 'go2', 'warn', 'warn2', 'hot', 'crit']);
    if (hs) { const nStops = stops.reduce((a, b) => a + b, 0); fan.push(row('Start-stop stops, by how long', nStops >= 99 && nStops <= 101 ? '' : count(nStops))); hs.forEach((r) => fan.push(r)); }
    const drive = [];
    if (g('58A7') !== null) drive.push(row('Parked before the last start', span(g('58A7') * 60)));
    if (g('5882') !== null && g('5882') > -50 && g('5882') < 200) drive.push(row('Engine temperature at the last start', Math.round(g('5882')) + '\u00B0C'));
    if (g('4A04') !== null) drive.push(row('Poor starts, engine cold', count(g('4A04')), g('4A04') > 0 ? 'warn' : ''));
    if (g('4A03') !== null) drive.push(row('Poor starts, engine warm', count(g('4A03')), g('4A03') > 0 ? 'warn' : ''));
    if (g('4882') !== null) drive.push(row('Stalls before the mixture control ran', count(g('4882')), g('4882') > 0 ? 'warn' : ''));
    if (!drive.length) drive.push(row('Start record', '--'));
    // the unit's own check of its software, as it reports it (what each result means is not in the description)
    const unit = [];
    if (has('4048')) {
        unit.push(row('Software checks (1 to 5)', [3, 6, 9, 12, 15].map((i) => (g('4048', i) === null ? '-' : g('4048', i))).join(' ')));
        unit.push(row('Power class codings', count(g('4048', 16))));
    }
    if (g('4AEA') !== null) unit.push(g('4AEA') === 255 ? row('Restarts of the unit counted', UNCLEAR, 'dim') : row('Restarts of the unit counted', count(g('4AEA'))));
    if (g('4502') !== null) unit.push(row('Cylinders', count(g('4502'))));
    if (!unit.length) unit.push(row('Unit record', '--'));

    const ids = Array.isArray(x.ids) ? x.ids : [], silent = ids.filter((id) => !has(id));
    const quiet = [];
    if (ids.length) {
        quiet.push(row('Readings answered', (ids.length - silent.length) + ' of ' + ids.length));
        if (silent.length) quiet.push(row('Not answered on this car:', ''));
        const per = prot.length ? 6 : 10;          // (three panels on that page, or two)
        for (let i = 0; i < silent.length; i += per) quiet.push(row(silent.slice(i, i + per).join('  '), ''));
    } else quiet.push(row('Readings answered', '--'));

    const pages = [
        { name: 'Summary', panels: [{ title: 'This car', rows: car }, { title: 'Last days, and since last time', rows: last }] },
        { name: 'Engine', panels: [{ title: 'Temperatures', rows: oil }, { title: 'Combustion', rows: comb }, { title: 'Wear', rows: wear }] },
        { name: 'Use', panels: [{ title: 'Driving modes', rows: modes }, { title: 'Outside and gearbox oil', rows: outside }, { title: 'Fan and start-stop', rows: fan }] },
        { name: 'Service', panels: [{ title: 'Engine oil', rows: oilRows }, { title: 'Starts', rows: drive }, { title: 'Remote start', rows: remote }] },
        { name: 'Battery', panels: [{ title: 'Battery', rows: batt }, { title: 'Charging', rows: charge }, { title: 'Last days', rows: bdays }] },
        { name: 'More', panels: [{ title: 'Engine unit', rows: unit }].concat(prot.length ? [{ title: 'Component protection', rows: prot }] : [], [{ title: 'Readings', rows: quiet }]) },
    ];

    // "nothing stands out" only of a reading that has what is judged: not of one cut short, of a unit that answered
    // little, or while a figure on some page is marked
    const answered = Object.keys(vals).length;
    if (!notes.length) {
        const loud = (c) => c === 'warn' || c === 'crit';
        const marked = pages.filter((pg) => pg.panels.some((pn) => pn.rows.some((r) => (r.legend ? r.legend.some((it) => loud(it.f)) : !r.bar && loud(r.c))))).map((pg) => pg.name);
        const cylOut = g('4502') !== null && cyl.some((n) => n === null), noKnock = knockIds.every((id) => g(id) === null), gaps = [];
        if (noKnock || !anyCyl) gaps.push('this car gave no ' + (noKnock && !anyCyl ? 'super-knock or misfire' : noKnock ? 'super-knock' : 'misfire') + ' count');
        if ((!noKnock && knock === null) || (anyCyl && cylOut)) gaps.push('not every ' + (!noKnock && knock === null ? 'super-knock' : 'misfire') + ' counter answered');
        if (deepFull) gaps.push('the deep discharge count is not clear');
        if (irreg === 255) gaps.push('the irregular combustion count is not clear');
        if (plugUnclear) gaps.push('what is left of the spark plugs is not clear');
        if (!answered) notes.push({ t: 'Nothing read yet', c: 'dim' });
        else if (marked.length) notes.push({ t: 'Some figures are marked orange or red. See: ' + marked.join(', '), c: 'warn' });
        else if (x.part) notes.push({ t: 'Nothing stands out in the part that was read', c: 'dim' });
        else if (gaps.length) notes.push({ t: 'Nothing stands out, but ' + gaps.join(', and '), c: 'dim' });
        else notes.push({ t: 'Nothing stands out in what the engine unit has stored', c: 'go' });
    }
    // the worst first: the panel is not endless
    const ranked = notes.filter((n) => n.c === 'crit').concat(notes.filter((n) => n.c !== 'crit'));
    pages[0].panels.push({ title: 'Worth a look', rows: ranked.map((n) => ({ note: n.t, c: n.c })) });

    // the QR report: the same, as text (the VIN's last seven only: the report leaves the car)
    const lines = ['Car History' + (x.vin ? ', VIN ...' + String(x.vin).slice(-7) : '') + (isNum(x.at) && Math.abs(x.at) < 8.64e15 ? ', read ' + new Date(x.at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '')];
    pages.forEach((pg) => pg.panels.forEach((pn) => {
        lines.push('', '[' + pn.title + ']');
        pn.rows.forEach((r) => {
            if (r.bar) return;
            if (r.legend) { if (r.legend.length) lines.push(r.legend.map((it) => it.l + ' ' + it.v).join(', ')); return; }
            if (r.note) { lines.push('- ' + r.note); return; }
            if (r.l.indexOf('VIN') === 0) return;
            lines.push(r.v === '' ? r.l : r.l + ': ' + r.v);
        });
    }));
    return { pages, notes: ranked, lines, snap, answered };
}

module.exports = { build, day, days, span, memoryKm, legend, histo, HOURS_MAX };
