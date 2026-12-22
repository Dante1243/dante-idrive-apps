'use strict';
/**
 * Car History - what the engine unit keeps about the car's life, read once and laid out in tabs.
 *
 *   Summary  the odometer as the cluster and as the engine unit have it (and whether they agree), engine hours,
 *            a worked-out average speed, starts, the last five days' kilometres, and what stands out
 *   Engine   how hot the oil has run (share of its running time in five classes), super-knock and misfire
 *            counters, catalyst ageing, spark plugs, fuel in the oil
 *   Use      distance and consumption by driving mode, time idling, outside and gearbox oil temperature shares
 *   Service  the oil's kilometres, months and hours, the battery's health and changes, remote start's hours
 *   Battery  its health, capacity and cycles, the voltage and its temperature while charging, the last days' charge
 *   More     remote start's hours, the unit's own software checks, and which readings this car did not answer
 * Shares by band (oil, gearbox, outside, catalyst, fan, start-stop stops, the battery's) are one stacked bar and
 * under it each band on the same line: a dot in its colour, the band, its share.
 *   Raw      every identifier with the bytes the unit answered, and four blocks whose layout is not known yet
 *            (the usage map, gear changes, speed and gearbox temperature distributions): to photograph, so the
 *            next version can read them
 *
 * Each reading's counters are kept (the last 60), so the next one shows what changed since: kilometres, hours,
 * starts, and above all whether the super-knock and misfire counters moved.
 *
 * READ ONLY: everything goes through kit/readonly-diag.js, which lets nothing but ReadDataByIdentifier (22)
 * and OBD reads out of the head unit. The identifiers and how to decode them are in catalog.js (BMW's own
 * description of the DME8 / MG1 engine units: B38, B48, B58), what is made of them in history.js. Another petrol
 * engine unit answers few or none of them: the page says how many answered. A diesel's unit has its own list, so the
 * same numbers mean something else there: it is told by its SGBD index (22 F1 50) and not read.
 *
 * It reads when the app opens (ignition on), on "Read again", and keeps the last reading with its time, so
 * it can be looked at with the ignition off. A reading cut short (ignition off, Stop all) never takes the place of a
 * kept one, and Stop all holds it back until it ends. "Report as QR" shows it as text for a phone camera.
 */
const fs = require('fs');
const path = require('path');
const mgu = require('./kit/mgu');
const { withAlpha } = require('./kit/canvas');
const G = require('./kit/gauges');
const { decode, SIZE } = require('./kit/sgbd');
const { qrLogSheet } = require('./kit/qrlog');
const { ReadOnlyDiag } = require('./kit/readonly-diag');
const CATALOG = require('./catalog');
const History = require('./history');

const W = 1600, H = 520;
const DME = 0x12, KOMBI = 'de.bmw.infotainment.KombiIF';
const IDS = Object.keys(CATALOG);
const GIVE_UP = 5;                  // this many identifiers in a row without any reply: is the unit still there?
const NONE_YET = 20;                // and with none of the list answered after this many, though it is: enough
const SGBD_INDEX = 0xF150, VIN = 0xF190;
// diesel engine units by SGBD index (apps/live_data/builtin/sgbd_index.json, address 12: D70, D72, D73, D75, D83, D94)
const DIESEL = ['0F10A0', '0F1740', '0F18A0', '0F1920', '0F17B0', '0F17B4', '0F17B8', '0F17BC', '0F1EF0', '0F1F70', '0F1F80', '0F1F90', '0F1FA0',
    '0F1FE8', '0F1FF0', '0F1FF4', '0F1FF8', '0F2670', '0F2674', '0F2678', '0F267C', '0F2C80'];
const GO = '#2fd27a', HOT = '#ff8a3d';

/** s cut to fit w px at this size, with an ellipsis. */
function fit(cv, s, size, w, opt) {
    if (cv.textWidth(s, size, opt) <= w) return s;
    let n = s.length;
    while (n > 1 && cv.textWidth(s.slice(0, n) + '\u2026', size, opt) > w) n--;
    return s.slice(0, n) + '\u2026';
}

const isNum = (v) => typeof v === 'number' && isFinite(v);
// where every bit set is a figure: a share at 100 %, the hour counter at its end (history.js judges both), and single
// bytes of an odometer or of the fan's limits
// (59B3, 554B, 4AEA: counters of one byte, which may be full or not there: history.js says it is not clear)
const FULL = /^(4AF.|583D)$/, BYTES = /^(2540|4160|59B3|554B|4AEA)$/;
/**
 * A value the unit marks as "not there": every bit of an unsigned one set (a four cylinder's cylinders 5 and 6 came as
 * 65,535 misfires each), a signed one at either end of its range or, in two bytes or more, with every bit set.
 */
function notThere(id, f, b) {
    if (f.m || !b.length) return false;
    const n = b.length, ones = b.every((c) => c === 0xFF);
    if (f.t[0] === 'u') return ones && !FULL.test(id) && !(n === 1 && BYTES.test(id));
    if (f.t[0] !== 's') return false;
    return (ones && n > 1) || (b[0] === 0x7F && b.slice(1).every((c) => c === 0xFF)) || (b[0] === 0x80 && b.slice(1).every((c) => c === 0));
}
/** The values of every identifier that answered, in catalog.js's order: { id: [number|null, ...] }. */
function values(replies) {
    const out = {};
    IDS.forEach((id) => {
        const r = replies[id];
        if (!r || r[0] !== 0x62) return;
        const e = CATALOG[id], data = r.slice(3), blank = data.length > 1 && !FULL.test(id) && data.every((b) => b === 0xFF);
        try {
            out[id] = decode(e, r, {}).map((v, i) => {
                if (!v || !isNum(v.value) || blank) return null;
                const f = e.f[i];
                return notThere(id, f, data.slice(f.at, f.at + SIZE[f.t])) ? null : v.value;
            });
        } catch (err) { /* a reply that does not fit: left out */ }
    });
    return out;
}

const hex2 = (b) => (b < 16 ? '0' : '') + b.toString(16).toUpperCase();
/** What each identifier answered, for the Raw page: its data bytes as hex, 'refused NN', or null (no answer). */
function rawOf(replies) {
    const out = {};
    IDS.forEach((id) => { const r = replies[id]; out[id] = !r ? null : r[0] === 0x62 ? r.slice(3).map(hex2).join('') : r[0] === 0x7F ? 'refused ' + hex2(r[2] || 0) : null; });
    return out;
}
const LOG_MAX = 60, APART_MS = 3600000;      // readings kept; one counts as "last time" when it is an hour old
/** The reading to hold this one against: the newest kept one at least an hour older. */
function before(log, at) {
    const older = (log || []).filter((e) => e && isNum(e.at) && isNum(at) && e.at <= at - APART_MS);
    return older.length ? older.reduce((a, b) => (b.at >= a.at ? b : a)) : null;
}
const isTime = (v) => isNum(v) && v > 0 && v < 4102444800000;         // (up to the year 2100)
/**
 * A kept file made safe to use (an older version's, or one that is not what it should be), or null. Its values are
 * worked out again from the replies kept with them, so what this version knows goes for an old reading too.
 */
function clean(k) {
    if (!k || typeof k !== 'object') return null;
    const obj = (o) => (o && typeof o === 'object' ? o : {}), raw = k.raw && typeof k.raw === 'object' ? {} : null, vals = {};
    IDS.forEach((id) => {
        const v = obj(k.vals)[id], r = raw && k.raw[id];
        if (raw) raw[id] = typeof r === 'string' && /^(([0-9A-F]{2})*|refused [0-9A-F]{2})$/.test(r) ? r : null;
        if (Array.isArray(v)) vals[id] = v.map((n) => (isNum(n) ? n : null));
    });
    const replies = {};
    if (raw) IDS.forEach((id) => { if (raw[id] !== null && raw[id][0] !== 'r') replies[id] = [0x62, parseInt(id.slice(0, 2), 16), parseInt(id.slice(2), 16)].concat((raw[id].match(/../g) || []).map((h) => parseInt(h, 16))); });
    return { at: isTime(k.at) ? k.at : null, vin: typeof k.vin === 'string' && k.vin ? k.vin : null, clusterKm: isNum(k.clusterKm) ? k.clusterKm : null,
        vals: Object.keys(replies).length ? values(replies) : vals, raw, log: Array.isArray(k.log) ? k.log.filter((e) => e && isTime(e.at)) : [] };
}
/** Write a file whole or not at all: the ignition going off half way leaves the one before. */
function writeWhole(file, text) {
    fs.writeFileSync(file + '.tmp', text);
    fs.renameSync(file + '.tmp', file);
}
const BLOCKS = ['4080', '407B', '407C', '407A'];          // shown whole on the Raw page's last sheet
const RAW_ROWS = 12;

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const FILE = ctx.dataDir ? path.join(ctx.dataDir, 'history.json') : null;
        let page = 0, sheet = 0, busy = false, done = 0, state = 'Not read yet', clusterKm = null;
        let kept = null;             // { at, vin, clusterKm, vals, raw, log, part }: the last reading, and the counters of earlier ones
        let stopped = false;         // Stop all is on: nothing is asked
        let again = null;            // the identifiers asked a second time
        let hist = History.build({}, {});          // (which readings did not answer is said only of a reading that kept its replies)
        const kick = () => (loop && loop.kick ? loop.kick() : render());
        let loop = null;

        const use = (k) => { kept = k; hist = History.build(k.vals || {}, { vin: k.vin, clusterKm: k.clusterKm, at: k.at, prev: k.part ? null : before(k.log, k.at), ids: k.raw && !k.part ? IDS : null, part: k.part }); };
        try { const k = clean(JSON.parse(fs.readFileSync(FILE, 'utf8'))); if (k) { use(k); if (Object.keys(k.vals).length) state = 'Kept from the last reading'; } } catch (e) { /* none yet */ }
        if (ctx.onPanic) ctx.onPanic((on) => { stopped = !!on; });

        // the cluster's odometer, to hold against the engine unit's
        if (ctx.signals && ctx.signals.watch) {
            Promise.resolve(ctx.signals.watch(KOMBI, '1', { statusRangeTankStatus: (s) => {
                const km = s && Number(s.mileageKilometre);
                if (isFinite(km) && km > 0 && km < 2000000) clusterKm = km;
            } }, log)).catch(() => {});
        }

        let link = null;
        try { link = new ReadOnlyDiag(ctx.signals, log); await link.init(); } catch (e) { link = null; log.warn('no diagnostic link: ' + (e && e.message || e)); }

        async function readOnce() {
            if (busy) return;
            if (stopped) { state = 'Stop all is on: resume first'; return kick(); }
            if (!link || !link.available) { state = 'No diagnostic link: ignition on, then Read again'; return kick(); }
            busy = true; done = 0; state = 'Reading';
            kick();
            const replies = {};
            let vin = null, type = null;
            let sure = null, gone = false;       // sure: an identifier the unit has answered; gone: it no longer does
            // one request: its reply, or null (no answer, or turned away by the transport: the next one may get through)
            const ask = async (did) => {
                if (stopped) return null;
                if (link.silent(DME)) link.wake(DME);          // one slow block is not a unit asleep
                try { const r = await link.read(DME, did, 2000); if (r) sure = sure || did; return r || null; } catch (e) { log.warn('read: ' + (e && e.message || e)); return null; }
            };
            const askVin = async () => {
                const v = await ask(VIN);
                if (v && v[0] === 0x62) vin = v.slice(3).filter((c) => c >= 0x30 && c < 0x7B).map((c) => String.fromCharCode(c)).join('').slice(0, 17) || null;
            };
            // the unit's type, up to three times: a diesel's numbers must never be shown as a petrol engine's
            const askType = async () => {
                for (let i = 0; i < 3 && !type && !stopped; i++) {
                    if (i) await new Promise((r) => setTimeout(r, 300));
                    const t = await ask(SGBD_INDEX);
                    if (t && t[0] === 0x62 && t.length >= 6) type = t.slice(3, 6).map(hex2).join('');
                    gone = !t;
                    if (!sure) return;
                }
            };
            /** Ask these; false when the unit went quiet (ignition off) or Stop all came: the rest is not asked. */
            const pass = async (ids) => {
                let quiet = 0;
                for (const id of ids) {
                    const r = await ask(parseInt(id, 16));
                    if (stopped) return false;
                    if (r) replies[id] = r;
                    done++;
                    quiet = r ? 0 : quiet + 1;
                    // several in a row without a word: still there if it answers what it answered before
                    if (quiet >= GIVE_UP) {
                        gone = !sure || !(await ask(sure));
                        if (gone || (!Object.keys(replies).length && done >= NONE_YET)) return false;
                        quiet = 0;
                    }
                    kick();
                }
                return true;
            };
            link.wake(DME);
            await askVin();
            await askType();
            const diesel = () => {
                busy = false; kept = null; hist = History.build({}, {});
                state = 'A diesel: only petrol engines can be read';
                return kick();
            };
            if (DIESEL.indexOf(type) >= 0) return diesel();
            const whole = !type && sure ? false : await pass(IDS);
            // (a unit that woke up on the way)
            if (!type && Object.keys(replies).length) { await askType(); if (DIESEL.indexOf(type) >= 0) return diesel(); }
            // what did not answer, or was refused (busy, or a refusal meant for another app), once more: a bonus, the
            // reading is whole without it
            if (whole) { done = 0; again = IDS.filter((id) => !replies[id] || replies[id][0] !== 0x62); await pass(again); if (!vin) await askVin(); }
            again = null;
            busy = false;
            const vals = type ? values(replies) : {}, n = Object.keys(vals).length, off = stopped ? 'Stopped by Stop all' : null;
            // the reading on screen is another car's (the head unit was moved): it goes, and its counters stay marked as that car's
            const other = !!(kept && kept.vin && vin && kept.vin !== vin);
            const at = Date.now(), log0 = ((kept && kept.log) || []).map((e) => (other && !e.vin ? Object.assign({}, e, { vin: kept.vin }) : e));
            if (!n) {
                if (other) use({ at: null, vin, clusterKm, vals: {}, raw: null, log: log0, part: true });
                // (31: it does not know the identifier. Any other refusal is about now, not about the car)
                const none = whole && IDS.every((id) => replies[id] && replies[id][0] === 0x7F && replies[id][2] === 0x31);
                state = off || (!sure || gone ? 'No answer: ignition on, then Read again' : !type ? 'Engine type not given: Read again' : none ? 'This engine unit has none of these readings' : 'The engine unit gave no readings: Read again');
                return kick();
            }
            if (!whole) {
                // cut short: shown only where there is no whole reading to show, never kept or held against another
                if (!kept || kept.part || other || !Object.keys(kept.vals).length) use({ at, vin, clusterKm, vals, raw: rawOf(replies), log: log0, part: true });
                state = off || 'Cut short: ignition on, then Read again';
                return kick();
            }
            // this reading's counters go to the log (one within the hour takes the place of the last: Read again twice
            // is one reading), and it is held against the newest one an hour old or more of the same car
            const was = kept && kept.vin, same = (e) => { const v = e.vin || was; return !(v && vin && v !== vin); };
            const old = log0.filter((e) => same(e) && Math.abs(at - e.at) >= APART_MS);
            const snap = History.build(vals, {}).snap;
            // (by time: a head unit's clock can be wrong for a while)
            use({ at, vin, clusterKm, vals, raw: rawOf(replies), log: old.concat([Object.assign({ at, vin }, snap)]).sort((a, b) => a.at - b.at).slice(-LOG_MAX) });
            state = n + ' of ' + IDS.length + ' readings answered';
            log.info('car history: ' + state);
            if (FILE) try { writeWhole(FILE, JSON.stringify(kept)); } catch (e) { log.warn('keep: ' + e); }
            return kick();
        }
        const readAll = () => readOnce().catch((e) => { busy = false; again = null; state = 'The reading failed: Read again'; log.warn('read: ' + (e && e.message || e)); return kick(); });

        const two = (n) => (n < 10 ? '0' : '') + n;
        const when = () => { if (!kept || !kept.at) return ''; const d = new Date(kept.at); return History.day(kept.at) + ' ' + d.getHours() + ':' + two(d.getMinutes()); };
        const qrSheet = () => qrLogSheet({ title: 'Car History', plain: true, text: () => hist.lines.join('\n'), app: 'Car History', version: ctx.spec && ctx.spec.version,
            help: ['Point the phone camera at the code:', 'it reads as plain text, no app needed.', 'Several pages: one photo each.'] });
        const report = () => (ctx.sheet ? ctx.sheet(qrSheet()) : false);
        if (ctx.settingsRow) ctx.settingsRow({ label: 'Report as QR', value: 'The reading as text, for a phone camera', open: qrSheet });

        const tone = (t, c) => (c === 'dim' ? t.dim : c === 'go' ? GO : c === 'warn' ? t.warn : c === 'crit' ? t.crit : c === 'cold' ? t.cold : c === 'hot' ? HOT : t.text);
        // a band's colour: a '2' at its end is the paler one of the same (two bands side by side stay apart)
        const shade = (t, c) => (/2$/.test(c || '') ? withAlpha(tone(t, c.slice(0, -1)), 0.5) : tone(t, c));
        const LS = 17, LV = 18;            // a legend's band and its value
        const legW = (cv, it) => 17 + cv.textWidth(it.l, LS) + 7 + cv.textWidth(it.v, LV, { font: 'bold' });

        function drawPanel(cv, t, x, w, p, foot) {
            const box = G.panel(cv, t, x, G.TOP, w, G.BOTTOM - G.TOP, p.title);
            // a note too long for its line goes on to a second one
            const rows = [];
            p.rows.forEach((r) => {
                if (r.legend) {
                    // a bar's bands, one after the other; what does not fit goes on to the next line
                    let line = [], used = 0;
                    r.legend.forEach((it) => { const iw = legW(cv, it); if (line.length && used + iw > w - 48) { rows.push({ leg: line }); line = []; used = 0; } line.push(it); used += iw + 18; });
                    if (line.length) rows.push({ leg: line });
                    return;
                }
                if (!r.note) { rows.push(r); return; }
                const words = r.note.split(' '), lines = [''];
                words.forEach((wd) => { const cur = lines[lines.length - 1], next = cur ? cur + ' ' + wd : wd; if (cur && cv.textWidth(next, 20) > w - 76) lines.push(wd); else lines[lines.length - 1] = next; });
                lines.forEach((ln, k) => rows.push(k ? { more: ln, c: r.c } : { note: ln, c: r.c }));
            });
            const room = box.h - 62 - (foot || 0), rh = Math.max(24, Math.min(38, Math.floor(room / Math.max(1, rows.length))));
            // more lines than there is room for: said, never just left off
            const fits = Math.floor((room + 2) / rh);
            if (rows.length > fits) rows.splice(fits - 1, rows.length, { l: '\u2026 the rest is in Report as QR', v: '' });
            const ls = rh >= 34 ? 20 : 18, vs = rh >= 34 ? 22 : 20;
            rows.forEach((r, i) => {
                const y = G.TOP + 62 + i * rh;
                if (r.bar) {
                    // shares as one stacked bar
                    let bx = x + 24;
                    const bw = w - 48, sum = r.bar.reduce((a, s) => a + Math.max(0, s.p), 0) || 1;
                    cv.roundRect(bx, y + 4, bw, rh - 14, 5, withAlpha(t.text, 0.08));
                    r.bar.forEach((s) => { const sw = bw * Math.max(0, s.p) / sum; if (sw >= 1) cv.fillRect(bx, y + 4, sw, rh - 14, shade(t, s.c)); bx += sw; });
                    return;
                }
                if (r.leg) {
                    let lx = x + 24;
                    r.leg.forEach((it) => {
                        cv.circle(lx + 5, y + rh / 2 - 2, 5, shade(t, it.c));
                        cv.text(it.l, lx + 17, y + rh * 0.62, LS, t.dim);
                        const lw = cv.textWidth(it.l, LS);
                        cv.text(it.v, lx + 17 + lw + 7, y + rh * 0.62, LV, tone(t, it.f), { font: 'bold' });
                        lx += legW(cv, it) + 18;
                    });
                    return;
                }
                if (r.more) { cv.text(fit(cv, r.more, ls, w - 76), x + 48, y + rh * 0.62 - 6, ls, tone(t, r.c === 'go' ? 'go' : '')); return; }
                if (r.note) {
                    cv.circle(x + 32, y + rh / 2 - 2, 5, tone(t, r.c));
                    cv.text(fit(cv, r.note, ls, w - 76), x + 48, y + rh * 0.62, ls, tone(t, r.c === 'go' ? 'go' : ''));
                    return;
                }
                const vw = r.v ? cv.textWidth(r.v, vs, { font: 'bold' }) : 0;
                cv.text(fit(cv, r.l, ls, w - 48 - vw - 16), x + 24, y + rh * 0.62, ls, t.dim);
                if (r.v) cv.text(r.v, x + w - 24, y + rh * 0.62, vs, tone(t, r.c), { align: 'right', font: 'bold' });
            });
            return box;
        }

        /* ---------- the Raw page: what each identifier answered, to photograph ---------- */
        const sheets = () => Math.ceil(IDS.length / (RAW_ROWS * 3)) + 1;
        function drawRaw(cv, t) {
            const raw = (kept && kept.raw) || {}, gap = 17, w = (W - 48 - gap * 2) / 3, n = sheets();
            if (sheet >= n) sheet = 0;
            const title = (i) => 'Raw ' + (sheet + 1) + ' of ' + n + (i ? '' : ': what the unit answered');
            let box = null;
            if (sheet < n - 1) {
                for (let c = 0; c < 3; c++) {
                    const x = 24 + c * (w + gap);
                    box = G.panel(cv, t, x, G.TOP, w, G.BOTTOM - G.TOP, c ? null : title(0));
                    IDS.slice((sheet * 3 + c) * RAW_ROWS, (sheet * 3 + c + 1) * RAW_ROWS).forEach((id, i) => {
                        const y = G.TOP + 84 + i * 28, v = raw[id];
                        cv.text(id, x + 24, y, 18, t.text, { font: 'bold' });
                        cv.text(fit(cv, CATALOG[id].a, 15, 150), x + 78, y, 15, t.dim);
                        const shown = v == null ? 'no answer' : /^refused/.test(v) ? v : (v.match(/../g) || []).slice(0, 9).join(' ') + (v.length > 18 ? ' \u2026' + v.length / 2 : '');
                        cv.text(shown, x + w - 24, y, 15, v == null || /^refused/.test(v) ? t.warn : t.text, { align: 'right' });
                    });
                }
            } else {
                // the blocks whose layout the description does not give, whole: 16 bytes a line
                const cols = [[BLOCKS[0]], [BLOCKS[1]], [BLOCKS[2], BLOCKS[3]]];
                cols.forEach((ids, c) => {
                    const x = 24 + c * (w + gap);
                    box = G.panel(cv, t, x, G.TOP, w, G.BOTTOM - G.TOP, c ? null : title(1) + ': blocks');
                    let y = G.TOP + 84;
                    ids.forEach((id) => {
                        const v = raw[id];
                        cv.text(id + '  ' + CATALOG[id].a, x + 24, y, 16, t.dim, { font: 'bold' });
                        y += 22;
                        if (v == null || /^refused/.test(v)) { cv.text(v == null ? 'no answer' : v, x + 24, y, 15, t.warn); y += 26; return; }
                        const b = v.match(/../g) || [];
                        for (let i = 0; i < b.length; i += 16) { cv.text(b.slice(i, i + 16).join(' '), x + 24, y, 14, t.text); y += 19; }
                        y += 10;
                    });
                });
            }
            G.button(cv, t, 24 + 2 * (w + gap) + w - 24 - 200, box.y + box.h - 62, 200, 46, 'Next raw sheet', () => { sheet = (sheet + 1) % n; return render(); }, { key: 'raw' });
        }

        function render() {
            const t = ctx.theme();
            const cv = ctx.canvas(W, H).clear(t.bg);
            const names = hist.pages.map((p) => p.name).concat(['Raw']);
            if (page >= names.length) page = 0;
            if (page === names.length - 1) {
                drawRaw(cv, t);
                G.frame(cv, t, names, page, [busy && { text: 'Reading', color: t.warn }]);
                return ui.image('MAIN_GFX', cv);
            }
            const pg = hist.pages[page], n = pg.panels.length, gap = 17, w = (W - 48 - gap * (n - 1)) / n;
            pg.panels.forEach((p, i) => {
                const x = 24 + i * (w + gap), last = page === 0 && i === n - 1;
                const box = drawPanel(cv, t, x, w, p, last ? 132 : 0);
                if (last) {
                    // the reading's state, and the two things to do with it
                    const by = box.y + box.h - 70;
                    cv.text(fit(cv, busy ? (again ? 'Asking again ' + done + ' of ' + again.length : 'Reading ' + done + ' of ' + IDS.length) : state, 20, w - 48), x + 24, by - 40, 20, busy ? t.warn : t.dim);
                    if (kept && kept.at && !busy) cv.text('read ' + when(), x + 24, by - 14, 18, t.dim);
                    const bw = (w - 48 - 14) / 2;
                    G.button(cv, t, x + 24, by, bw, 50, 'Read again', () => { readAll(); return null; }, { key: 'read', busy });
                    G.button(cv, t, x + 24 + bw + 14, by, bw, 50, 'Report as QR', () => { report(); return null; }, { key: 'qr' });
                }
            });
            G.frame(cv, t, names, page, [busy && { text: 'Reading', color: t.warn }]);
            return ui.image('MAIN_GFX', cv);
        }

        const go = (i) => { const n = hist.pages.length + 1; page = ((i % n) + n) % n; return render(); };
        ui.onClick('BTN_PAGE', () => go(page + 1));
        ui.onClick('BTN_READ', () => { readAll(); return render(); });
        ui.onClick('BTN_QR', () => { report(); return render(); });
        if (ctx.onTab) ctx.onTab((i) => go(i));
        if (ctx.hideButton) ['BTN_READ', 'BTN_QR'].forEach((b) => ctx.hideButton(b));
        loop = ctx.loop('MAIN', 4, render);
        await render();
        // the first reading: once the page is up (a reading kept from before stays on screen until it is done)
        setTimeout(readAll, 1500);
    },
});

module.exports = { values, rawOf, before, clean, IDS };
