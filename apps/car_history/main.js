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
 * description of the DME8 / MG1 engine units: B38, B48, B58), what is made of them in history.js. Another
 * engine unit answers few or none of them: the page says how many answered.
 *
 * It reads when the app opens (ignition on), on "Read again", and keeps the last reading with its time, so
 * it can be looked at with the ignition off. "Report as QR" shows it as text for a phone camera.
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
const GIVE_UP = 5;                  // this many identifiers in a row without any reply: the unit is not there
const GO = '#2fd27a', HOT = '#ff8a3d';

/** s cut to fit w px at this size, with an ellipsis. */
function fit(cv, s, size, w, opt) {
    if (cv.textWidth(s, size, opt) <= w) return s;
    let n = s.length;
    while (n > 1 && cv.textWidth(s.slice(0, n) + '\u2026', size, opt) > w) n--;
    return s.slice(0, n) + '\u2026';
}

/** The values of every identifier that answered, in catalog.js's order: { id: [number|null, ...] }. */
function values(replies) {
    const out = {};
    IDS.forEach((id) => {
        const r = replies[id];
        if (!r || r[0] !== 0x62) return;
        const e = CATALOG[id], data = r.slice(3);
        try {
            out[id] = decode(e, r, {}).map((v, i) => {
                if (!v || typeof v.value !== 'number' || !isFinite(v.value)) return null;
                // every bit set in an unsigned value of two bytes or more: the unit's "not there" (a four cylinder's
                // cylinders 5 and 6 came as 65,535 misfires each)
                const f = e.f[i], n = SIZE[f.t];
                if ((f.t === 'u16' || f.t === 'u32') && !f.m) { let all = true; for (let b = 0; b < n; b++) if (data[f.at + b] !== 0xFF) all = false; if (all) return null; }
                return v.value;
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
    const older = (log || []).filter((e) => e && typeof e.at === 'number' && e.at <= at - APART_MS);
    return older.length ? older[older.length - 1] : null;
}
const BLOCKS = ['4080', '407B', '407C', '407A'];          // shown whole on the Raw page's last sheet
const RAW_ROWS = 12;

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const FILE = ctx.dataDir ? path.join(ctx.dataDir, 'history.json') : null;
        let page = 0, sheet = 0, busy = false, done = 0, state = 'Not read yet', clusterKm = null;
        let kept = null;             // { at, vin, clusterKm, vals, raw, log }: the last reading, and the counters of earlier ones
        let hist = History.build({}, {});          // (which readings did not answer is said only of a reading that kept its replies)
        const kick = () => (loop && loop.kick ? loop.kick() : render());
        let loop = null;

        const use = (k) => { kept = k; hist = History.build(k.vals || {}, { vin: k.vin, clusterKm: k.clusterKm, at: k.at, prev: before(k.log, k.at), ids: k.raw ? IDS : null }); };
        try { const k = JSON.parse(fs.readFileSync(FILE, 'utf8')); if (k && k.vals && typeof k.vals === 'object') { use(k); state = 'Kept from the last reading'; } } catch (e) { /* none yet */ }

        // the cluster's odometer, to hold against the engine unit's
        if (ctx.signals && ctx.signals.watch) {
            Promise.resolve(ctx.signals.watch(KOMBI, '1', { statusRangeTankStatus: (s) => {
                const km = s && Number(s.mileageKilometre);
                if (isFinite(km) && km > 0 && km < 2000000) clusterKm = km;
            } }, log)).catch(() => {});
        }

        let link = null;
        try { link = new ReadOnlyDiag(ctx.signals, log); await link.init(); } catch (e) { link = null; log.warn('no diagnostic link: ' + (e && e.message || e)); }

        async function readAll() {
            if (busy) return;
            if (!link || !link.available) { state = 'No diagnostic link: ignition on, then Read again'; return kick(); }
            busy = true; done = 0; state = 'Reading';
            kick();
            const replies = {};
            let vin = null, quiet = 0;
            try {
                link.wake(DME);
                const v = await link.read(DME, 0xF190, 2000);
                if (v && v[0] === 0x62) vin = v.slice(3).filter((c) => c >= 0x30 && c < 0x7B).map((c) => String.fromCharCode(c)).join('').slice(0, 17) || null;
                for (const id of IDS) {
                    const r = await link.read(DME, parseInt(id, 16), 2000);
                    replies[id] = r || null;
                    quiet = r ? 0 : quiet + 1;
                    done++;
                    if (quiet >= GIVE_UP && !Object.keys(replies).some((k) => replies[k])) break;      // nobody there
                    if (link.silent(DME)) link.wake(DME);      // one slow block is not a unit asleep
                    kick();
                }
            } catch (e) { log.warn('read: ' + (e && e.message || e)); }
            busy = false;
            const vals = values(replies), n = Object.keys(vals).length;
            if (!n) { state = 'The engine unit did not answer: ignition on, then Read again'; return kick(); }
            // this reading's counters go to the log (one within the hour takes the place of the last: Read again twice
            // is one reading), and it is held against the newest one an hour old or more
            const at = Date.now(), old = ((kept && kept.log) || []).filter((e) => e && typeof e.at === 'number' && e.at < at);
            if (old.length && at - old[old.length - 1].at < APART_MS) old.pop();
            const snap = History.build(vals, {}).snap;
            use({ at, vin, clusterKm, vals, raw: rawOf(replies), log: old.concat([Object.assign({ at }, snap)]).slice(-LOG_MAX) });
            state = n + ' of ' + IDS.length + ' readings answered';
            log.info('car history: ' + state);
            if (FILE) try { fs.writeFileSync(FILE, JSON.stringify(kept)); } catch (e) { log.warn('keep: ' + e); }
            return kick();
        }

        const two = (n) => (n < 10 ? '0' : '') + n;
        const when = () => { if (!kept || !kept.at) return ''; const d = new Date(kept.at); return d.getDate() + '.' + two(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + d.getHours() + ':' + two(d.getMinutes()); };
        const report = () => (ctx.sheet ? ctx.sheet(qrLogSheet({ title: 'Car History', plain: true, text: () => hist.lines.join('\n'), app: 'Car History', version: ctx.spec && ctx.spec.version,
            help: ['Point the phone camera at the code:', 'it reads as plain text, no app needed.', 'Several pages: one photo each.'] })) : false);
        if (ctx.settingsRow) ctx.settingsRow({ label: 'Report as QR', value: 'The reading as text, for a phone camera', open: () => qrLogSheet({ title: 'Car History', plain: true, text: () => hist.lines.join('\n'), app: 'Car History', version: ctx.spec && ctx.spec.version }) });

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
            const ls = rh >= 34 ? 20 : 18, vs = rh >= 34 ? 22 : 20;
            rows.forEach((r, i) => {
                const y = G.TOP + 62 + i * rh;
                if (y + rh > G.TOP + 62 + room + 2) return;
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
                    cv.text(fit(cv, busy ? 'Reading ' + done + ' of ' + IDS.length : state, 20, w - 48), x + 24, by - 40, 20, busy ? t.warn : t.dim);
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
        setTimeout(() => readAll().catch((e) => log.warn('read: ' + (e && e.message || e))), 1500);
    },
});

module.exports = { values, rawOf, before, IDS };
