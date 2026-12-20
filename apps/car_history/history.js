'use strict';
/*
 * history.js - what the engine unit keeps about the car's life, turned into pages. No car in here: values in,
 * pages out.
 *
 *   const h = build(vals, { vin, clusterKm, at });
 *     vals       { '40A3': [number|null, ...], ... }: each identifier's values in catalog.js's order; an
 *                identifier the unit did not answer is left out
 *     vin        the unit's VIN, clusterKm the instrument cluster's odometer (both optional), at when it was read
 *   h.pages      [{ name, panels: [{ title, rows: [{ l, v, c } | { bar: [{ p, c }] }] }] }]
 *                c: '' | 'dim' | 'go' | 'warn' | 'crit'; bar: shares in %, drawn as one stacked bar
 *   h.notes      [{ t, c }]: what stands out, in plain words (also the Summary page's last panel)
 *   h.lines      the same as plain text, for the QR report
 *   h.answered   how many of the identifiers answered
 *
 * These are the unit's own counters as BMW's description of it names them. They start again with a replaced
 * unit, some with a reflash, and a counter the description gives no reset rule for is shown as it is, not
 * judged. Where a figure is worked out here (average speed, km a day), it says so.
 */
const isNum = (v) => typeof v === 'number' && isFinite(v);
const sep = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const km = (n) => (isNum(n) ? sep(n) + ' km' : '--');
const pct = (n, d) => (isNum(n) ? n.toFixed(d == null ? (n > 0 && n < 10 ? 1 : 0) : d) + ' %' : '--');
const count = (n) => (isNum(n) ? sep(n) : '--');
const HOURS_MAX = 6553;          // 583D is 16 bit in steps of 6 min: it can say no more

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
 * of the odometer on that day; used only when that gives days that make sense (never backwards, never 3000 km).
 */
function days(cur, shorts) {
    if (!isNum(cur) || shorts.some((s) => !isNum(s))) return null;
    const full = shorts.map((s) => { let f = cur - (cur % 65536) + s; if (f > cur) f -= 65536; return f; });
    const at = [cur].concat(full), out = [];
    for (let i = 0; i < 5; i++) { const d = at[i] - at[i + 1]; if (d < 0 || d > 3000) return null; out.push(d); }
    return out;
}

function build(vals, x) {
    x = x || {};
    const g = (id, i) => { const a = vals[id], v = a ? a[i || 0] : null; return isNum(v) ? v : null; };
    const has = (id) => Array.isArray(vals[id]);
    const row = (l, v, c) => ({ l, v, c: v === '--' ? 'dim' : c || '' });
    const notes = [];
    const note = (t, c) => notes.push({ t, c: c || 'warn' });

    /* ---- the car ---- */
    const dmeKm = g('40A3', 0), clusterKm = isNum(x.clusterKm) ? x.clusterKm : null;
    const hRaw = g('583D'), hours = hRaw === null ? null : hRaw / 60, hoursFull = hours !== null && hours >= HOURS_MAX;
    const starts = g('57A4'), autoStarts = g('57A3');
    const speed = isNum(dmeKm) && isNum(hours) && hours > 1 && !hoursFull ? dmeKm / hours : null;
    const diff = isNum(dmeKm) && isNum(clusterKm) ? Math.abs(dmeKm - clusterKm) : null;
    const car = [
        row('VIN (engine unit)', x.vin || '--'),
        row('Odometer, instrument cluster', km(clusterKm)),
        row('Odometer, engine unit', km(dmeKm), diff !== null && diff >= 100 ? 'crit' : ''),
        row('Engine running time', hours === null ? '--' : (hoursFull ? 'over ' : '') + sep(hours) + ' h'),
        row('Average speed (worked out)', speed === null ? '--' : Math.round(speed) + ' km/h'),
        row('Engine starts', count(starts)),
        row('... by auto start-stop', count(autoStarts)),
        row('Starts that failed or stalled', count(g('4883')), g('4883') > 0 ? 'warn' : ''),
        row('Driven with the engine light on', g('4AB3') === null ? '--' : km(g('4AB3')), g('4AB3') >= 1 ? 'warn' : ''),
        row('Ethanol in the fuel now', pct(g('550D'), 0)),
    ];
    if (diff !== null && diff >= 100) note('The cluster and the engine unit disagree on the odometer by ' + km(diff), 'crit');
    if (speed !== null && speed < 20) note('Average speed ' + Math.round(speed) + ' km/h: mostly town driving or idling');
    if (g('4AB3') >= 1) note(km(g('4AB3')) + ' driven with the engine light on');

    const d5 = days(dmeKm, [1, 2, 3, 4, 5].map((i) => g('40A3', i)));
    const last = [];
    if (d5) ['Since midnight', 'Yesterday', '2 days ago', '3 days ago', '4 days ago'].forEach((l, i) => last.push(row(l, km(d5[i]))));
    else if (has('40A3')) [1, 2, 3, 4, 5].forEach((i) => last.push(row(i + (i === 1 ? ' day' : ' days') + ' ago (as stored)', count(g('40A3', i)))));
    else last.push(row('Odometer log', '--'));
    // the unit's own check of its software, as it reports it (what each result means is not in the description)
    if (has('4048')) {
        last.push(row('Software checks (1 to 5)', [3, 6, 9, 12, 15].map((i) => (g('4048', i) === null ? '-' : g('4048', i))).join(' ')));
        last.push(row('Power class codings', count(g('4048', 16))));
    }

    /* ---- engine ---- */
    const share = (ids) => ids.map((id) => g(id));
    const oilT = share(['4AF0', '4AF1', '4AF2', '4AF3', '4AF4']);
    const bar = (v, cs) => (v.some((p) => p === null) ? null : { bar: v.map((p, i) => ({ p, c: cs[i] })) });
    const HEAT = ['cold', 'go', 'warn', 'hot', 'crit'];
    const oil = [];
    if (bar(oilT, HEAT)) oil.push(bar(oilT, HEAT));
    ['Under 80°C', '80 to 110°C', '110 to 135°C', '135 to 150°C', 'Over 150°C'].forEach((l, i) => oil.push(row(l, pct(oilT[i]), i >= 3 && oilT[i] >= 0.5 ? (i === 4 ? 'crit' : 'warn') : '')));
    if (isNum(oilT[0]) && oilT[0] > 50) note('Oil under 80°C for ' + pct(oilT[0], 0) + ' of its running time: mostly short trips');
    if (isNum(oilT[3]) && isNum(oilT[4]) && oilT[3] + oilT[4] >= 1) note('Oil over 135°C for ' + pct(oilT[3] + oilT[4]) + ' of its running time', oilT[4] >= 0.5 ? 'crit' : 'warn');
    const catT = [0, 1, 2, 3, 4].map((i) => g('40F0', i)), catSum = catT.every(isNum) ? catT.reduce((a, b) => a + b, 0) : null;
    if (catSum > 0) { oil.push(row('Catalyst, time by temperature class', '')); oil.push({ bar: catT.map((s, i) => ({ p: s * 100 / catSum, c: HEAT[i] })) }); }

    const knockIds = ['4B10', '4B11', '4B12', '4B13', '4B14', '4B15', '4B20', '4B21', '4B22'];
    const knock = knockIds.every((id) => g(id) !== null) ? knockIds.reduce((a, id) => a + g(id), 0) : null;
    const cyl = ['4B23', '4B24', '4B25', '4B30', '4B31', '4B32'].map((id) => g(id));
    const misf = cyl.filter(isNum).reduce((a, b) => a + b, 0);
    const comb = [
        row('Super-knock events', count(knock), knock > 0 ? 'warn' : knock === 0 ? 'go' : ''),
        row('Irregular combustion events', count(g('554B')), g('554B') > 0 ? 'warn' : ''),
    ];
    cyl.forEach((n, i) => { if (n !== null) comb.push(row('Misfires counted, cylinder ' + (i + 1), count(n), n > 0 ? 'warn' : '')); });
    comb.push(row('Misfires that count for emissions', count(g('58DB')), g('58DB') > 0 ? 'warn' : ''));
    comb.push(row('Valve lift control faults', count(g('589D')), g('589D') > 0 ? 'warn' : ''));
    if (knock > 0) note(sep(knock) + ' super-knock events on record');
    if (misf > 0) note(sep(misf) + ' misfires in the cylinders\' counters');

    const cat = g('5768'), plugLeft = g('4163', 1), plugKm = g('4163', 2);
    const wear = [
        row('Catalyst ageing (0 new, 100 aged)', cat === null ? '--' : pct(cat * 100, 0), cat >= 0.5 ? 'warn' : ''),
        row('Spark plugs: driven on this set', km(plugKm)),
        row('Spark plugs: left, as the unit reckons', km(plugLeft), plugLeft !== null && plugLeft < 5000 ? 'warn' : ''),
        row('Spark plug burn-clean runs', count(g('55A4'))),
        row('Fuel pump running time', g('558F') === null ? '--' : sep(g('558F')) + ' h'),
        row('Fuel in the oil', g('593A') === null ? '--' : g('593A').toFixed(g('593A') < 10 ? 1 : 0) + ' g'),
    ];
    if (has('5444')) wear.push(row('Particulate filter soot', g('5444') === null ? '--' : g('5444').toFixed(1) + ' g'));
    if (has('4119')) wear.push(row('Filter regenerations (by itself / forced)', count(g('4119', 0)) + ' / ' + count(g('4119', 2))));
    if (cat >= 0.5) note('The catalyst is reckoned ' + pct(cat * 100, 0) + ' aged');
    if (plugLeft !== null && plugLeft < 5000) note('Spark plugs: ' + km(Math.max(0, plugLeft)) + ' left by the unit\'s reckoning');

    /* ---- use ---- */
    const dist = { all: g('4095', 1), eco: g('4095', 3), comfort: g('4095', 5), sport: g('4095', 7) };
    const sumD = [dist.eco, dist.comfort, dist.sport].every(isNum) ? dist.eco + dist.comfort + dist.sport : null;
    const l100 = (i) => (g('4095', i) === null ? '--' : g('4095', i).toFixed(1) + ' l/100 km');
    const modes = [];
    if (sumD > 0) modes.push({ bar: [{ p: dist.eco * 100 / sumD, c: 'go' }, { p: dist.comfort * 100 / sumD, c: 'cold' }, { p: dist.sport * 100 / sumD, c: 'crit' }] });
    const modeRow = (l, d, i) => row(l, d === null ? '--' : km(d) + (sumD > 0 ? '  ' + pct(d * 100 / sumD, 0) : '') + '  ' + (g('4095', i) === null ? '' : g('4095', i).toFixed(1) + ' l'));
    modes.push(modeRow('Eco Pro', dist.eco, 2), modeRow('Comfort', dist.comfort, 4), modeRow('Sport', dist.sport, 6));
    modes.push(row('Average over all of it', l100(0)));
    modes.push(row('Time idling', span(g('4095', 9))));
    modes.push(row('Fuel while idling', g('4095', 8) === null ? '--' : g('4095', 8).toFixed(2) + ' l/h'));
    if (sumD > 0 && dist.sport / sumD > 0.5) note('Sport mode for ' + pct(dist.sport * 100 / sumD, 0) + ' of the distance on record');
    const COOL = ['cold', 'go', 'go', 'warn', 'crit'];
    const outT = share(['4AFA', '4AFB', '4AFC', '4AFD', '4AFE']), gbT = share(['4AF5', '4AF6', '4AF7', '4AF8', '4AF9']);
    const outside = [];
    if (bar(outT, COOL)) outside.push(bar(outT, COOL));
    ['Under 3°C', '3 to 19°C', '20 to 29°C', '30 to 39°C', 'Over 39°C'].forEach((l, i) => outside.push(row(l, pct(outT[i]))));
    const gearbox = [];
    if (bar(gbT, HEAT)) gearbox.push(bar(gbT, HEAT));
    ['Under 80°C', '80 to 109°C', '110 to 124°C', '125 to 129°C', 'Over 129°C'].forEach((l, i) => gearbox.push(row(l, pct(gbT[i]), i >= 3 && gbT[i] >= 0.5 ? (i === 4 ? 'crit' : 'warn') : '')));
    if (isNum(gbT[3]) && isNum(gbT[4]) && gbT[3] + gbT[4] >= 1) note('Gearbox oil over 125°C for ' + pct(gbT[3] + gbT[4]) + ' of its running time');

    /* ---- service ---- */
    const oilS = g('411A', 2);
    const oilRows = [
        row('Driven on this oil', km(g('4404'))),
        row('Months on this oil', count(g('4412'))),
        row('Engine hours on this oil', oilS === null ? '--' : sep(oilS / 3600) + ' h'),
        row('Left by fuel used / by hours', pct(g('411A', 1), 0) + ' / ' + pct(g('411A', 0), 0)),
        row('Fuel burnt on this oil', g('404F', 2) === null ? '--' : sep(g('404F', 2)) + ' l'),
        row('Oil level after the last change', g('5450') === null ? '--' : g('5450').toFixed(0) + ' mm'),
        row('Odometer at the last low oil warning', g('581F') ? km(g('581F')) : g('581F') === 0 ? 'never' : '--'),
    ];
    const soh = g('40B5', 11), deep = g('59B3'), changes = g('40AA', 0);
    const batt = [
        row('Battery health, as the unit reckons', pct(soh, 0), soh !== null && soh < 70 ? 'warn' : ''),
        row('Deep discharges', count(deep), deep > 0 ? 'warn' : ''),
        row('Batteries registered', count(changes)),
        row('Odometer when the last one went in', changes > 0 ? km(g('40AA', 1)) : changes === 0 ? 'the first one' : '--'),
        row('... and the one before', changes > 1 ? km(g('40AA', 2)) : '--'),
    ];
    if (soh !== null && soh < 70) note('Battery health ' + pct(soh, 0) + ' by the unit\'s reckoning');
    if (deep > 0) note(sep(deep) + (deep === 1 ? ' deep discharge' : ' deep discharges') + ' of the battery on record');
    const remote = [
        row('Remote start, total running', span(g('4162', 0))),
        row('... with the alternator at its limit', span(g('4162', 1))),
        row('Battery charged while running', g('4162', 6) === null ? '--' : sep(g('4162', 6)) + ' Ah'),
    ];

    if (!notes.length) notes.push({ t: 'Nothing stands out in what the engine unit keeps', c: 'go' });
    const pages = [
        { name: 'Summary', panels: [{ title: 'This car', rows: car }, { title: 'Last days and software', rows: last }, { title: 'Worth a look', rows: notes.map((n) => ({ note: n.t, c: n.c })) }] },
        { name: 'Engine', panels: [{ title: 'Oil temperature, share of running time', rows: oil }, { title: 'Combustion', rows: comb }, { title: 'Wear', rows: wear }] },
        { name: 'Use', panels: [{ title: 'Driving modes', rows: modes }, { title: 'Outside temperature, share', rows: outside }, { title: 'Gearbox oil temperature, share', rows: gearbox }] },
        { name: 'Service', panels: [{ title: 'Engine oil', rows: oilRows }, { title: 'Battery', rows: batt }, { title: 'Remote start', rows: remote }] },
    ];

    // the QR report: the same, as text (the VIN's last seven only: the report leaves the car)
    const lines = ['Car History' + (x.vin ? ', VIN ...' + String(x.vin).slice(-7) : '') + (x.at ? ', read ' + new Date(x.at).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : '')];
    pages.forEach((p) => p.panels.forEach((pn) => {
        lines.push('', '[' + pn.title + ']');
        pn.rows.forEach((r) => {
            if (r.bar) return;
            if (r.note) { lines.push('- ' + r.note); return; }
            if (r.l.indexOf('VIN') === 0) return;
            lines.push(r.l + ': ' + r.v);
        });
    }));
    return { pages, notes, lines, answered: Object.keys(vals).length };
}

module.exports = { build, days, span, HOURS_MAX };
