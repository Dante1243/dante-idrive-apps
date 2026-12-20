'use strict';
/* Checks of apps/car_history: history.js (values in, pages out), catalog.js against kit/sgbd.js, and main.js
 * against a faked engine unit: it only reads, keeps the last reading, and says what did not answer. */
const assert = require('assert');
const fs = require('fs'), os = require('os'), path = require('path'), Module = require('module');
const ROOT = path.join(__dirname, '..', '..'), KIT = path.join(ROOT, 'kit', 'runtime'), APP = path.join(ROOT, 'apps', 'car_history');
const History = require(path.join(APP, 'history.js'));
const CATALOG = require(path.join(APP, 'catalog.js'));
const { decode, SIZE } = require(path.join(KIT, 'sgbd.js'));
const { Recorder } = require(path.join(KIT, 'record'));
const themes = require(path.join(KIT, 'themes'));

/** A reply of the engine unit to 22 <id> holding these values (catalog.js's order), as it would send it. */
function reply(id, vals) {
    const e = CATALOG[id], len = e.f.reduce((n, f) => Math.max(n, f.at + (f.len || SIZE[f.t])), 0), data = new Array(len).fill(0);
    e.f.forEach((f, i) => {
        const n = SIZE[f.t];
        let raw = Math.round(((vals[i] || 0) - (f.o || 0)) / (f.k == null ? 1 : f.k));
        if (raw < 0) raw += Math.pow(2, 8 * n);
        for (let b = n - 1; b >= 0; b--) { data[f.at + b] = raw % 256; raw = Math.floor(raw / 256); }
    });
    return [0x62, parseInt(id.slice(0, 2), 16), parseInt(id.slice(2), 16)].concat(data);
}
/** A car that has been looked after, as a table of values (SAMPLE), then of replies. */
const SAMPLE = {
    '40A3': [84512, 84470 % 65536, 84470 % 65536, 84391 % 65536, 84350 % 65536, 84350 % 65536], '583D': [2112 * 60], '57A4': [9800], '57A3': [4100], '4883': [3], '4AB3': [0],
    '4048': [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 250],
    '4AF0': [31], '4AF1': [62], '4AF2': [6.5], '4AF3': [0.5], '4AF4': [0], '4AF5': [70], '4AF6': [29], '4AF7': [1], '4AF8': [0], '4AF9': [0],
    '4AFA': [1], '4AFB': [40], '4AFC': [38], '4AFD': [19], '4AFE': [2],
    '4B10': [0], '4B11': [0], '4B12': [0], '4B13': [0], '4B14': [0], '4B15': [0], '4B20': [0], '4B21': [0], '4B22': [0], '554B': [0],
    '4B23': [0], '4B24': [0], '4B25': [0], '4B30': [0], '58DB': [0], '5768': [0.12], '4163': [0.4, 22000, 38000], '55A4': [14], '589D': [0],
    '4404': [6200], '4412': [7], '404F': [8.4, 6200, 520], '411A': [55, 48, 420000, 0, 5000], '593A': [36], '581F': [0], '5450': [62],
    '40AA': [1, 61000, 0, 900, 0], '40B5': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 88, 100, 1], '59B3': [0], '4162': [5400, 0, 0, 0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0, 0],
    '4095': [8.6, 84000, 6.9, 9000, 8.4, 61000, 10.2, 14000, 0.9, 900000], '40F0': [100000, 4000000, 2500000, 300000, 2000], '558F': [2300], '550D': [29],
};
const replies = (s) => { const o = {}; Object.keys(s).forEach((id) => { o[id] = reply(id, s[id]); }); return o; };
const vals = (s) => { const o = {}; Object.keys(s).forEach((id) => { o[id] = decode(CATALOG[id], reply(id, s[id]), {}).map((v) => (v && typeof v.value === 'number' ? v.value : null)); }); return o; };
const find = (h, label) => { let r = null; h.pages.forEach((p) => p.panels.forEach((pn) => pn.rows.forEach((x) => { if (x.l === label) r = x; }))); return r; };
const near = (a, b, tol) => Math.abs(a - b) <= (tol || 0.01);

/* ---- main.js against a faked car ---- */
let app = null, link = null, kombi = null;
class FakeLink {
    constructor() { link = this; this.available = true; this.asked = []; this.other = []; this.replies = {}; }
    init() { return Promise.resolve(this); }
    wake() {} silent() { return false; }
    read(ecu, did) { this.asked.push(did.toString(16).toUpperCase()); const id = did.toString(16).toUpperCase(); return Promise.resolve(id === 'F190' ? [0x62, 0xF1, 0x90].concat('WBA5R12345K000001'.split('').map((c) => c.charCodeAt(0))) : this.replies[id] || null); }
}
const stubs = { './kit/mgu': { run(a) { app = a; } }, './kit/readonly-diag': { ReadOnlyDiag: FakeLink } };
const load = Module._load;
Module._load = function (req, parent, isMain) {
    if (stubs[req]) return stubs[req];
    if (req.startsWith('./kit/')) return load.call(this, path.join(KIT, req.slice(6)), parent, isMain);
    return load.call(this, req, parent, isMain);
};
const MAIN = path.join(APP, 'main.js');
let frame = null, texts = [], clicks = {}, tab = null, dir = null;
const realTimeout = setTimeout;
async function start(setup, keepDir) {
    delete require.cache[MAIN]; require(MAIN);
    clicks = {}; texts = [];
    if (!keepDir) dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carhist-'));
    let first = null;
    global.setTimeout = (fn, ms) => { if (ms === 1500) { first = fn; return 0; } return realTimeout(fn, ms); };     // the first reading: run by hand
    const run = app.start({
        ui: { image: async () => {}, onClick(id, fn) { clicks[id] = fn; }, onVisible() {} }, settings: { get: () => 'm_tricolour', onChange() {} }, log: { info() {}, warn(m) { if (process.env.SHOW) console.log('WARN', m); }, error() {} },
        signals: { watch(iface, inst, h) { kombi = h.statusRangeTankStatus; return Promise.resolve(); } }, dataDir: dir, spec: { version: '1.0.0' },
        onTab: (fn) => { tab = fn; }, hideButton() {}, theme: () => themes.theme('m_tricolour'), loop: (name, fps, fn) => { frame = fn; return {}; },
        canvas: (w, h) => { const cv = new Recorder(w, h), text = cv.text.bind(cv); texts = []; cv.own = true; cv.text = (s, x, y, size, c, o) => { texts.push(String(s)); return text(s, x, y, size, c, o); }; return cv; },
    });
    if (setup) setup();
    await run;
    global.setTimeout = realTimeout;
    return first;
}
const render = async () => { await frame(); return texts; };
const has = (t, s) => t.indexOf(s) >= 0;

const checks = [
    ['every identifier of the catalog decodes with the kit\'s decoder, and what was put in comes out', () => {
        const v = vals(SAMPLE);
        assert.strictEqual(v['40A3'][0], 84512);
        assert(near(v['583D'][0], 2112 * 60, 6) && near(v['4AF1'][0], 62) && near(v['5768'][0], 0.12, 0.001) && near(v['40B5'][11], 88));
        assert(near(v['4163'][1], 22000) && near(v['4095'][7], 14000, 0.01) && near(v['4162'][0], 5400, 5));
        Object.keys(CATALOG).forEach((id) => { assert(/^[0-9A-F]{4}$/.test(id), id); CATALOG[id].f.forEach((f) => assert(f.len || SIZE[f.t], id + ' ' + f.n)); });
    }],
    ['a car looked after: the figures, the worked-out average speed and days, and nothing stands out', () => {
        const h = History.build(vals(SAMPLE), { vin: 'WBA5R12345K000001', clusterKm: 84512, at: Date.UTC(2026, 11, 22, 3) });
        assert.deepStrictEqual(h.pages.map((p) => p.name), ['Summary', 'Engine', 'Use', 'Service']);
        assert.strictEqual(find(h, 'Odometer, engine unit').v, '84,512 km');
        assert.strictEqual(find(h, 'Engine running time').v, '2,112 h');
        assert.strictEqual(find(h, 'Average speed (worked out)').v, '40 km/h');
        assert.strictEqual(find(h, 'Since midnight').v, '42 km'); assert.strictEqual(find(h, 'Yesterday').v, '0 km'); assert.strictEqual(find(h, '2 days ago').v, '79 km');
        assert.strictEqual(find(h, 'Super-knock events').v, '0'); assert.strictEqual(find(h, 'Super-knock events').c, 'go');
        assert.strictEqual(find(h, 'Battery health, as the unit reckons').v, '88 %');
        assert.strictEqual(find(h, 'Remote start, total running').v, '1.5 h');
        assert.strictEqual(find(h, 'Odometer at the last low oil warning').v, 'never');
        assert.deepStrictEqual(h.notes, [{ t: 'Nothing stands out in what the engine unit keeps', c: 'go' }]);
        assert.strictEqual(find(h, 'Misfires counted, cylinder 5'), null, 'a four cylinder has four');
        assert.strictEqual(h.answered, Object.keys(SAMPLE).length);
    }],
    ['what stands out is said in plain words: odometers apart, knock, misfires, hot oil, short trips, battery, engine light', () => {
        const s = Object.assign({}, SAMPLE, { '4B14': [3], '4B24': [12], '4AF0': [64], '4AF1': [30], '4AF2': [3], '4AF3': [2], '4AF4': [1], '4AB3': [140], '59B3': [2] });
        s['40B5'] = SAMPLE['40B5'].slice(); s['40B5'][11] = 55;
        const h = History.build(vals(s), { clusterKm: 61000 });
        const said = h.notes.map((n) => n.t).join(' | ');
        ['disagree on the odometer by 23,512 km', '3 super-knock events', '12 misfires', 'Oil under 80°C for 64 %', 'Oil over 135°C for 3.0 %', 'Battery health 55 %', '2 deep discharges', '140 km driven with the engine light on']
            .forEach((x) => assert(said.indexOf(x) >= 0, x + ': ' + said));
        assert.strictEqual(h.notes[0].c, 'crit');
        assert.strictEqual(find(h, 'Odometer, engine unit').c, 'crit');
    }],
    ['nothing answered, or only some of it: dashes, never a made-up figure or note', () => {
        const none = History.build({}, {});
        assert.strictEqual(find(none, 'Odometer, engine unit').v, '--'); assert.strictEqual(find(none, 'Average speed (worked out)').v, '--');
        assert.strictEqual(find(none, 'Super-knock events').v, '--'); assert.strictEqual(none.answered, 0);
        assert.deepStrictEqual(none.notes.map((n) => n.c), ['go']);
        const part = History.build(vals({ '40A3': SAMPLE['40A3'], '4B10': [4] }), {});
        assert.strictEqual(find(part, 'Super-knock events').v, '--', 'eight of the nine counters missing: no sum');
        assert.strictEqual(find(part, 'Odometer, engine unit').c, '', 'no cluster figure to hold it against');
    }],
    ['the five day log is used only when it makes sense; the hour counter at its end is said to be over', () => {
        assert.deepStrictEqual(History.days(84512, [84470, 84470, 84391, 84350, 84350]), [42, 0, 79, 41, 0]);
        assert.deepStrictEqual(History.days(65600, [65500, 65400, 65300, 65200, 65100].map((k) => k % 65536)), [100, 100, 100, 100, 100], 'across 65536');
        assert.strictEqual(History.days(84512, [1, 2, 3, 4, 5]), null); assert.strictEqual(History.days(null, [1, 2, 3, 4, 5]), null);
        const h = History.build(vals(Object.assign({}, SAMPLE, { '583D': [History.HOURS_MAX * 60], '40A3': [84512, 7, 6, 5, 4, 3] })), {});
        assert.strictEqual(find(h, 'Engine running time').v, 'over 6,553 h'); assert.strictEqual(find(h, 'Average speed (worked out)').v, '--');
        assert(find(h, '1 day ago (as stored)'), 'shown as stored');
    }],
    ['the report is the same as text, without the full VIN', () => {
        const h = History.build(vals(SAMPLE), { vin: 'WBA5R12345K000001', clusterKm: 84512, at: Date.UTC(2026, 11, 22, 3) });
        const text = h.lines.join('\n');
        assert(/^Car History, VIN \.\.\.K000001, read 2026-12-22 03:00 UTC/.test(text), h.lines[0]);
        assert(text.indexOf('WBA5R12345K000001') < 0);
        assert(text.indexOf('Odometer, engine unit: 84,512 km') > 0 && text.indexOf('[Battery]') > 0 && text.indexOf('- Nothing stands out') > 0);
    }],
    ['the app: reads once it is up, only identifiers of its list, shows and keeps the reading', async () => {
        const first = await start();
        link.replies = replies(SAMPLE); kombi({ mileageKilometre: 84512 });
        let t = await render();
        assert(has(t, 'Not read yet') && has(t, 'Read again') && has(t, 'Report as QR'), t.join(' | '));
        await first();
        assert.deepStrictEqual(link.asked.slice().sort(), ['F190'].concat(Object.keys(CATALOG)).sort());
        t = await render();
        ['84,512 km', 'WBA5R12345K000001', '2,112 h', Object.keys(SAMPLE).length + ' of ' + Object.keys(CATALOG).length + ' readings answered', 'Nothing stands out in what the engine unit keeps'].forEach((x) => assert(has(t, x), x + ': ' + t.join(' | ')));
        for (let i = 1; i < 4; i++) { await tab(i); await render(); }
        await tab(1); assert(has(await render(), 'Super-knock events'));
        const kept = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
        assert(kept.vals['40A3'][0] === 84512 && kept.vin === 'WBA5R12345K000001');
        // opened again with the ignition off: the reading kept is shown, and a reading that fails leaves it there
        const again = await start(() => { link.available = false; }, true);
        await tab(0); t = await render();
        assert(has(t, '84,512 km') && has(t, 'Kept from the last reading'), t.join(' | '));
        await again();
        t = await render();
        assert(has(t, '84,512 km') && t.some((x) => /No diagnostic link/.test(x)), t.join(' | '));
        assert.deepStrictEqual(link.asked, []);
    }],
    ['the app: an engine unit that answers nothing is given up on after a few, and nothing is kept', async () => {
        const first = await start();
        await first();
        assert(link.asked.length <= 7, 'asked ' + link.asked.length);
        const t = await render();
        assert(t.some((x) => /did not answer/.test(x)), t.join(' | '));
        assert(!fs.existsSync(path.join(dir, 'history.json')));
        await clicks.BTN_PAGE(); assert(has(await render(), 'Super-knock events'));
    }],
];
(async () => {
    for (const [name, fn] of checks) { try { await fn(); } catch (e) { console.error('FAIL ' + name + ': ' + (e && e.stack || e)); process.exit(1); } }
    console.log('Car History checks passed (' + checks.length + ')');
    process.exit(0);
})();
