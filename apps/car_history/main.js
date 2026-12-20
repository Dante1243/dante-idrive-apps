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
const { decode } = require('./kit/sgbd');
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
        try { out[id] = decode(CATALOG[id], r, {}).map((v) => (v && typeof v.value === 'number' && isFinite(v.value) ? v.value : null)); } catch (e) { /* a reply that does not fit: left out */ }
    });
    return out;
}

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const FILE = ctx.dataDir ? path.join(ctx.dataDir, 'history.json') : null;
        let page = 0, busy = false, done = 0, state = 'Not read yet', clusterKm = null;
        let kept = null;             // { at, vin, clusterKm, vals }: the last reading
        let hist = History.build({}, {});
        const kick = () => (loop && loop.kick ? loop.kick() : render());
        let loop = null;

        const use = (k) => { kept = k; hist = History.build(k.vals || {}, { vin: k.vin, clusterKm: k.clusterKm, at: k.at }); };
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
            use({ at: Date.now(), vin, clusterKm, vals });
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

        function drawPanel(cv, t, x, w, p, foot) {
            const box = G.panel(cv, t, x, G.TOP, w, G.BOTTOM - G.TOP, p.title);
            // a note too long for its line goes on to a second one
            const rows = [];
            p.rows.forEach((r) => {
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
                    r.bar.forEach((s) => { const sw = bw * Math.max(0, s.p) / sum; if (sw >= 1) cv.fillRect(bx, y + 4, sw, rh - 14, tone(t, s.c)); bx += sw; });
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

        function render() {
            const t = ctx.theme();
            const cv = ctx.canvas(W, H).clear(t.bg);
            const names = hist.pages.map((p) => p.name);
            if (page >= names.length) page = 0;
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

        const go = (i) => { const n = hist.pages.length; page = ((i % n) + n) % n; return render(); };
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

module.exports = { values, IDS };
