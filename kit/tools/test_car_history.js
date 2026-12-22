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
    '40A3': [84512, 84470 % 65536, 84470 % 65536, 84391 % 65536, 84350 % 65536, 84350 % 65536], '583D': [2112 * 60], '57A4': [9800], '57A3': [4100], '4883': [0], '4AB3': [0],
    '4048': [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 250],
    '4AF0': [31], '4AF1': [62], '4AF2': [6.7], '4AF3': [0.3], '4AF4': [0], '4AF5': [70], '4AF6': [29], '4AF7': [1], '4AF8': [0], '4AF9': [0],
    '4AFA': [1], '4AFB': [40], '4AFC': [38], '4AFD': [19], '4AFE': [2],
    '4B10': [0], '4B11': [0], '4B12': [0], '4B13': [0], '4B14': [0], '4B15': [0], '4B20': [0], '4B21': [0], '4B22': [0], '554B': [0],
    '4B23': [0], '4B24': [0], '4B25': [0], '4B30': [0], '58DB': [0], '5768': [0.12], '4163': [0.4, 22000, 38000], '55A4': [14], '589D': [0],
    '4404': [6200], '4412': [7], '404F': [8.4, 6200, 520], '411A': [55, 48, 420000, 0, 5000], '593A': [36], '581F': [0], '5450': [62],
    '40AA': [1, 61000, 0, 900, 0], '40B5': [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 88, 100, 1], '59B3': [0], '4162': [5400, 0, 0, 0, 0, 0, 12, 0, 0, 0, 0, 0, 0, 0, 0],
    '4095': [8.6, 84000, 6.9, 9000, 8.4, 61000, 10.2, 14000, 0.9, 900000], '40F0': [100000, 4000000, 2500000, 300000, 2000], '558F': [2300], '550D': [29],
    // peaks, the battery's histories, start-stop stops, component protection
    '5516': [112], '5519': [71], '40A2': [0, 120, 4000, 2500, 30], '40C1': [0, 0, 20, 300, 6000, 52000, 100, 0, 0], '40BD': [10, 200, 400, 300, 250, 500, 800, 240],
    '40A5': [52, 52, 53, 53, 54, 54], '40A6': [300, -2, 3, -1, 4, 0, 0, -3, 5, -2, 2, -1, 1], '40B0': [0, 40, 300, 60, 10, 4, 1, 0], '5988': [312], '59A4': [74], '40DA': [3600, 1800],
    'E83E': [600, 300, 80, 20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 40, 12, 3, 30, 20, 5, 0, 0, 0, 0, 0, 0, 61000], '417B': [0, 0, 0], '558E': [84000], '4411': [9000],
};
const replies = (s) => { const o = {}; Object.keys(s).forEach((id) => { o[id] = reply(id, s[id]); }); return o; };
const vals = (s) => { const o = {}; Object.keys(s).forEach((id) => { o[id] = decode(CATALOG[id], reply(id, s[id]), {}).map((v) => (v && typeof v.value === 'number' ? v.value : null)); }); return o; };
const find = (h, label) => { let r = null; h.pages.forEach((p) => p.panels.forEach((pn) => pn.rows.forEach((x) => { if (x.l === label) r = x; }))); return r; };
const near = (a, b, tol) => Math.abs(a - b) <= (tol || 0.01);
/** The n-th legend row of a panel, as 'band share' strings. */
const panel = (h, page, title) => h.pages.filter((p) => p.name === page)[0].panels.filter((pn) => pn.title === title)[0];
const leg = (h, page, title, n) => panel(h, page, title).rows.filter((r) => r.legend)[n].legend;
const said = (l) => l.map((it) => it.l + ' ' + it.v);

/* ---- main.js against a faked car ---- */
let app = null, link = null, kombi = null;
class FakeLink {
    constructor() { link = this; this.available = true; this.asked = []; this.other = []; this.replies = {}; }
    init() { return Promise.resolve(this); }
    wake() { this.miss = 0; this.woken = (this.woken || 0) + 1; }
    silent() { return !!this.sleepy && this.miss >= 5; }          // (as the kit's: five misses in a row, then nothing is sent until wake)
    read(ecu, did) { const odd = this.hook ? this.hook(did.toString(16).toUpperCase(), this.asked.length) : undefined; if (odd !== undefined) { this.asked.push(did.toString(16).toUpperCase()); return odd instanceof Error ? Promise.reject(odd) : Promise.resolve(odd); } this.asked.push(did.toString(16).toUpperCase()); const id = did.toString(16).toUpperCase(); return Promise.resolve(id === 'F190' ? [0x62, 0xF1, 0x90].concat('WBA5R12345K000001'.split('').map((c) => c.charCodeAt(0)))  : this.replies[id] || (id === 'F150' && Object.keys(this.replies).length ? [0x62, 0xF1, 0x50, 0x0F, 0x24, 0x22] : null)); }
}
const stubs = { './kit/mgu': { run(a) { app = a; } }, './kit/readonly-diag': { ReadOnlyDiag: FakeLink } };
const load = Module._load;
Module._load = function (req, parent, isMain) {
    if (stubs[req]) return stubs[req];
    if (req.startsWith('./kit/')) return load.call(this, path.join(KIT, req.slice(6)), parent, isMain);
    return load.call(this, req, parent, isMain);
};
const MAIN = path.join(APP, 'main.js');
let frame = null, texts = [], clicks = {}, tab = null, dir = null, M = null, lastCv = null, stopAll = null, settingsRow = null;
/** Press a button the app drew on its page (its key). */
const M_click = async (key) => { const t = lastCv.targets.filter((x) => x.key === key)[0]; assert(t, 'no button ' + key); await t.run(); };
const realTimeout = setTimeout;
async function start(setup, keepDir) {
    delete require.cache[MAIN]; M = require(MAIN);
    clicks = {}; texts = [];
    if (!keepDir) dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carhist-'));
    let first = null;
    global.setTimeout = (fn, ms) => { if (ms === 1500) { first = fn; return 0; } return realTimeout(fn, ms); };     // the first reading: run by hand
    const run = app.start({
        ui: { image: async () => {}, onClick(id, fn) { clicks[id] = fn; }, onVisible() {} }, settings: { get: () => 'm_tricolour', onChange() {} }, log: { info() {}, warn(m) { if (process.env.SHOW) console.log('WARN', m); }, error() {} },
        signals: { watch(iface, inst, h) { kombi = h.statusRangeTankStatus; return Promise.resolve(); } }, dataDir: dir, spec: { version: '1.0.0' },
        onTab: (fn) => { tab = fn; }, onPanic: (fn) => { stopAll = fn; }, settingsRow: (r) => { settingsRow = r; }, hideButton() {}, theme: () => themes.theme('m_tricolour'), loop: (name, fps, fn) => { frame = fn; return {}; },
        canvas: (w, h) => { const cv = new Recorder(w, h), text = cv.text.bind(cv); texts = []; cv.own = true; lastCv = cv; cv.text = (s, x, y, size, c, o) => { texts.push(String(s)); return text(s, x, y, size, c, o); }; return cv; },
    });
    if (setup) setup();
    await run;
    global.setTimeout = realTimeout;
    return first;
}
const render = async () => { await frame(); return texts; };
const has = (t, s) => t.indexOf(s) >= 0;
const pause = (ms) => new Promise((r) => realTimeout(r, ms));
const keptFile = () => JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
/** The pages of SAMPLE with these replies in place of its own ({ id: data bytes }, null: not answered), decoded by the app. */
const FF = (n) => new Array(n).fill(0xFF);
const withBytes = (bytes, over, x) => {
    const r = replies(Object.assign({}, SAMPLE, over));
    Object.keys(bytes).forEach((id) => { if (bytes[id]) r[id] = [0x62, parseInt(id.slice(0, 2), 16), parseInt(id.slice(2), 16)].concat(bytes[id]); else delete r[id]; });
    return History.build(M.values(r), x || {});
};
const label = (h, re) => { let r = null; h.pages.forEach((p) => p.panels.forEach((pn) => pn.rows.forEach((x) => { if (x.l && re.test(x.l)) r = x; }))); return r; };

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
        assert.deepStrictEqual(h.pages.map((p) => p.name), ['Summary', 'Engine', 'Use', 'Service', 'Battery', 'More']);
        assert.strictEqual(find(h, 'Odometer, engine unit').v, '84,512 km');
        assert.strictEqual(find(h, 'Engine running time').v, '2,112 h');
        assert.strictEqual(find(h, 'Average speed (worked out)').v, '40 km/h');
        assert.strictEqual(find(h, 'Starts on this starter motor').v, '9,800'); assert.strictEqual(find(h, '... by auto start-stop').v, '4,100');
        assert.strictEqual(find(h, 'In the last day').v, '42 km'); assert.strictEqual(find(h, '1 to 2 days ago').v, '0 km'); assert.strictEqual(find(h, '2 to 3 days ago').v, '79 km');
        assert.strictEqual(find(h, 'Super-knock events').v, '0'); assert.strictEqual(find(h, 'Super-knock events').c, 'go');
        assert.strictEqual(find(h, 'Battery health (car\'s estimate)').v, '88 %');
        assert.strictEqual(find(h, 'Remote start, total running').v, '1.5 h');
        assert.strictEqual(find(h, 'Odometer at the last low oil warning').v, 'none stored');
        assert.strictEqual(find(h, 'Fuel burnt on record').v, '520 l');
        assert.deepStrictEqual(h.notes, [{ t: 'Nothing stands out in what the engine unit has stored', c: 'go' }]);
        assert.strictEqual(find(h, 'Misfires counted, cylinder 5'), null, 'a four cylinder has four');
        assert.strictEqual(find(h, 'Particulate filter soot'), null, 'no filter, no rows');
        assert.strictEqual(h.answered, Object.keys(SAMPLE).length);
        assert.deepStrictEqual(h.snap, { km: 84512, hours: 2112, starts: 9800, knock: 0, misf: 0, cyl: [0, 0, 0, 0, null, null] });
    }],
    ['shares by band are one bar and, under it, each band on a line: a dot in its colour, the band, its share', () => {
        const h = History.build(vals(Object.assign({}, SAMPLE, { '4AF3': [2], '4AF2': [5] })), {});
        const oil = leg(h, 'Engine', 'Temperatures', 0), rows = panel(h, 'Engine', 'Temperatures').rows;
        assert.deepStrictEqual(said(oil), ['<80\u00B0C 31 %', '80-110\u00B0C 62 %', '110-135\u00B0C 5.0 %', '135-150\u00B0C 2.0 %', '>150\u00B0C 0 %']);
        assert.deepStrictEqual(oil.map((it) => it.c), ['cold', 'go', 'warn', 'hot', 'crit']);
        assert.deepStrictEqual(oil.map((it) => it.f), ['', '', '', 'warn', '']);
        assert(rows[1].bar && rows[2].legend === oil && rows[0].l === 'Engine oil, share of running time', 'title, bar, bands');
        assert(!find(h, 'Under 80\u00B0C') && !find(h, '80 to 110\u00B0C'), 'no row a band any more');
        assert.deepStrictEqual(said(leg(h, 'Use', 'Outside and gearbox oil', 0)), ['<3\u00B0C 1.0 %', '3-19\u00B0C 40 %', '20-29\u00B0C 38 %', '30-39\u00B0C 19 %', '>39\u00B0C 2.0 %']);
        assert.strictEqual(said(leg(h, 'Use', 'Outside and gearbox oil', 1))[0], '<80\u00B0C 70 %');
        // counted by band: shares of the whole, a band of nought left out
        assert.deepStrictEqual(said(leg(h, 'Battery', 'Last days', 0)), ['gained 9.6 %', '0-5 Ah 72 %', '5-10 14 %', '10-15 2.4 %', '15-25 1.0 %', '25-50 0.2 %']);
        assert.deepStrictEqual(said(leg(h, 'Use', 'Fan and start-stop', 0)).length, 8);
        assert.strictEqual(find(h, 'Start-stop stops, by how long').v, '2,700');
        assert.deepStrictEqual(History.histo(['a', 'b'], [0, 0], ['go', 'go']), null); assert.deepStrictEqual(History.histo(['a', 'b'], [1, null], ['go', 'go']), null);
        const text = h.lines.join('\n');
        assert(text.indexOf('<80\u00B0C 31 %, 80-110\u00B0C 62 %, 110-135\u00B0C 5.0 %') > 0, 'the report has the bands on one line too');
    }],
    ['the battery\'s page, the peaks and component protection: what the unit logs, with nothing made of a reading that is not there', () => {
        const h = History.build(vals(SAMPLE), {});
        assert.strictEqual(find(h, 'Capacity when full (car\'s estimate)').v, '74 Ah'); assert.strictEqual(find(h, 'Full charge cycles').v, '312');
        assert.strictEqual(find(h, 'Voltage while charging').v, '16 h'); assert.strictEqual(find(h, 'Battery temperature while charging').v, '111 h');
        assert.deepStrictEqual(said(leg(h, 'Battery', 'Charging', 0)), ['<12 V 0.0 %', '12-13 V 0.5 %', '13-14 V 10 %', '14-15 V 89 %', '>15 V 0.2 %']);
        assert.strictEqual(find(h, 'Alternator at high load for').v, '1.5 h');
        assert.strictEqual(find(h, 'Today').v, '-2 / +3 Ah'); assert.strictEqual(find(h, '5 days back').v, '-1 / +1 Ah');
        assert.strictEqual(find(h, 'Charge needed to start, last 6 days').v, '52 52 53 53 54 54 %');
        assert.strictEqual(find(h, 'Times parked, by charge lost').v, '415');
        assert.strictEqual(find(h, 'Highest engine temperature on record').v, '112\u00B0C'); assert.strictEqual(find(h, 'Highest intake air temperature on record').v, '71\u00B0C');
        assert.strictEqual(find(h, 'Time in protection').v, '17 min'); assert.strictEqual(find(h, 'Times it stepped in').v, '55');
        assert.strictEqual(find(h, '... by length class 1 / 2 / 3').v, '40 / 12 / 3'); assert.strictEqual(find(h, 'Counted over').v, '61,000 km');
        assert.strictEqual(find(h, 'Distance left, by fuel used').v, '9,000 km'); assert.strictEqual(find(h, 'Valve lift position faults').v, '0');
        assert.strictEqual(panel(h, 'More', 'Component protection').rows.filter((r) => r.l === 'Time in protection').length, 1, 'a panel of its own, on a car that has it');
        const none = History.build({}, {});
        assert(!find(none, 'Time in protection') && !find(none, 'Extra fuel to keep hot parts safe'), 'no empty panel for a record the car does not have');
        ['Charging record', 'Battery days', 'Temperature record', 'Readings answered'].forEach((l) => assert.strictEqual(find(none, l).v, '--', l));
        // which readings a car left unanswered
        const part = History.build(vals({ '40A3': SAMPLE['40A3'] }), { ids: ['40A3', '4B10', '583D'] });
        assert.strictEqual(find(part, 'Readings answered').v, '1 of 3'); assert(find(part, 'Not answered on this car:') && find(part, '4B10  583D'));
        // an engine that has never set its peak says nothing; a spark plug projection of nought is none
        const odd = History.build(vals(Object.assign({}, SAMPLE, { '5516': [-273.14], '5519': [-273.14], '5489': [0], '4411': [0] })), {});
        assert(!find(odd, 'Highest engine temperature on record') && !find(odd, 'Distance left, by fuel used'));
    }],
    ['what stands out is said in plain words: odometers apart, knock and where, misfires, hot oil, short trips, battery, engine light', () => {
        const s = Object.assign({}, SAMPLE, { '4B14': [3], '4B10': [1], '4B24': [12], '4AF0': [64], '4AF1': [30], '4AF2': [3], '4AF3': [2], '4AF4': [1], '4AB3': [140], '59B3': [2] });
        s['40B5'] = SAMPLE['40B5'].slice(); s['40B5'][11] = 55;
        const h = History.build(vals(s), { clusterKm: 61000 });
        const said = h.notes.map((n) => n.t).join(' | ');
        ['disagree on the odometer by 23,512 km', '4 super-knock events', '12 misfires', 'Oil under 80°C for 64 %', 'Oil over 135°C for 3.0 %', 'Battery health 55 %', '2 deep discharges', '140 km driven with the engine light on']
            .forEach((x) => assert(said.indexOf(x) >= 0, x + ': ' + said));
        assert.strictEqual(h.notes[0].c, 'crit');
        assert.strictEqual(find(h, 'Odometer, engine unit').c, 'crit');
        assert.strictEqual(find(h, '... rev band 1, by load band 1 / 2 / 3').v, '1 / 0 / 0');
        assert.strictEqual(find(h, '... rev band 2, by load band 1 / 2 / 3').v, '0 / 3 / 0');
    }],
    ['what a first car showed: cylinders that are not there, one start counter twice, a recent stretch, the whole life\'s fuel', () => {
        // (as a G20 330i answered on 2026-12-22)
        const s = Object.assign({}, SAMPLE, { '4502': [4], '57A4': [34838], '57A3': [34838], '404F': [8.4, 89700, 7515], '4095': [8.4, 212, 65.535, 0, 65.535, 0, 9.4, 212, 1.28, 15120], '4B31': [65535], '4B32': [65535],
            '5451': [84000], '5939': [0.29], '5489': [12000], '5444': [0], '4119': [0, 0, 0, 0, 0, 0], '5488': [41000], '2540': [0x01, 0x4A, 0x20] });
        delete s['4404']; delete s['4412']; delete s['4163']; delete s['550D']; delete s['593A'];
        const h = History.build(vals(s), { clusterKm: 84512 });
        assert.strictEqual(find(h, 'Starts on this starter, start-stop included').v, '34,838'); assert.strictEqual(find(h, '... by auto start-stop'), null);
        assert.strictEqual(find(h, 'Fuel burnt on record').v, '7,515 l'); assert.strictEqual(find(h, '... average (worked out)').v, '8.4 l/100 km');
        assert.strictEqual(find(h, 'Ethanol in the fuel (car\'s estimate)').v, '29 %');
        assert.strictEqual(find(h, 'Since the oil level was set (worked out)').v, '512 km');
        assert.strictEqual(find(h, 'Driven on this oil'), null); assert.strictEqual(find(h, 'Months on this oil'), null); assert.strictEqual(find(h, 'Fuel in the oil'), null);
        assert.strictEqual(find(h, 'Spark plugs: wear so far, as km driven').v, '41,000 km'); assert.strictEqual(find(h, 'Spark plugs: driven on this set'), null);
        assert.strictEqual(find(h, 'Spark plugs: left (car\'s estimate)').v, '12,000 km');
        assert.strictEqual(find(h, 'Particulate filter soot'), null);
        assert.strictEqual(find(h, 'Odometer, engine unit\'s own memory').v, '84,512 km');
        assert(find(h, 'Sport').v.indexOf('212 km') === 0 && find(h, 'Eco Pro').v === '0 km  0 %', find(h, 'Eco Pro').v);
        assert(find(h, 'Since its last reset, not the car\'s life'));
        assert.strictEqual(find(h, 'Sport').v, '212 km  100 %  9.4 l/100'); assert.strictEqual(find(h, 'Distance counted').v, '212 km'); assert.strictEqual(find(h, '... over').v, '89,700 km');
        assert(!h.notes.some((n) => /Sport mode/.test(n.t)), '212 km is no life');
        assert(!h.notes.some((n) => /misfires/.test(n.t)));
        assert.strictEqual(find(h, 'Cylinders').v, '4');
    }],
    ['what a second reading of that car showed: modes as shares of all the distance counted, start-stop stops kept as shares, no top speed figure', () => {
        const s = Object.assign({}, SAMPLE, { '4095': [8.4, 598, 65.535, 0, 65.535, 0, 9.4, 212, 1.28, 15120], '40BD': [25, 13, 10, 10, 10, 10, 15, 7] });
        s['4160'] = [0, 0, 0, 0, 291, 2090, 251, 3, 1, 0, 3, 0, 0, 0, 0, 0, 0, 10, 20, 30, 40, 50, 60, 70, 80];
        s['4048'] = SAMPLE['4048'].slice(); s['4048'][17] = 43683;
        delete s['E83E'];          // (that car keeps no record of it)
        const h = History.build(vals(s), {});
        assert.strictEqual(find(h, 'Sport').v, '212 km  35 %  9.4 l/100');
        assert.strictEqual(find(h, 'Other modes (worked out)').v, '386 km  65 %');
        assert(find(h, 'Counted over the last 598 km, not the car\'s life'));
        assert.strictEqual(panel(h, 'Use', 'Driving modes').rows[0].bar.length, 4, 'the rest has its part of the bar');
        assert(!h.notes.some((n) => /Sport mode/.test(n.t)), '35 % is not most of it');
        assert.strictEqual(find(h, 'Start-stop stops, by how long').v, '', 'shares of 100 are not a count');
        assert.strictEqual(said(leg(h, 'Use', 'Fan and start-stop', 1))[0], '<1 s 25 %');
        assert.strictEqual(find(h, 'Radiator fan, time by drive band').v, '2,639 h');
        assert.strictEqual(find(h, 'Where each band ends, drive %').v, '10 20 30 40 50 60 70 80');
        assert.deepStrictEqual(said(leg(h, 'Use', 'Fan and start-stop', 0)).slice(0, 2), ['5 11 %', '6 79 %']);
        assert(!h.lines.some((l) => /43,683|Top speed/.test(l)));
        assert.deepStrictEqual(h.pages.filter((p) => p.name === 'More')[0].panels.map((pn) => pn.title), ['Engine unit', 'Readings']);
    }],
    ['since the reading before: what was driven, and above all whether the knock counter moved', () => {
        const s = Object.assign({}, SAMPLE, { '4B14': [5] });
        const h = History.build(vals(s), { prev: { at: Date.UTC(2026, 11, 1, 2), km: 84000, hours: 2100, starts: 9700, knock: 3, misf: 0 } });
        assert(find(h, 'Since the reading of 1 Dec 2026'));
        assert.strictEqual(find(h, '... driven').v, '512 km'); assert.strictEqual(find(h, '... engine running').v, '12 h'); assert.strictEqual(find(h, '... starts').v, '100');
        assert.strictEqual(find(h, '... super-knock events').v, '+2'); assert.strictEqual(find(h, '... super-knock events').c, 'crit');
        assert.strictEqual(find(h, '... misfires').v, '0');
        assert(h.notes.some((n) => n.t === '2 more super-knock events since 1 Dec 2026' && n.c === 'crit'));
        const same = History.build(vals(s), { prev: { at: 1, km: 84000, hours: 2100, starts: 9700, knock: 5, misf: 0 } });
        assert.strictEqual(find(same, '... super-knock events').c, 'go');
        assert(!History.build(vals(s), {}).pages[0].panels[1].rows.some((r) => r.l && /Since the reading/.test(r.l)), 'no earlier reading: nothing said');
    }],
    ['nothing answered, or only some of it: dashes or no row, never a made-up figure or note', () => {
        const none = History.build({}, {});
        assert.strictEqual(find(none, 'Odometer, engine unit').v, '--'); assert.strictEqual(find(none, 'Average speed (worked out)').v, '--');
        assert.strictEqual(find(none, 'Super-knock events'), null); assert.strictEqual(find(none, 'Combustion counters').v, '--'); assert.strictEqual(none.answered, 0);
        assert.deepStrictEqual(none.notes, [{ t: 'Nothing read yet', c: 'dim' }]);
        none.pages.forEach((p) => p.panels.forEach((pn) => assert(pn.rows.length, pn.title + ' is empty')));
        const part = History.build(vals({ '40A3': SAMPLE['40A3'], '4B10': [4] }), {});
        assert.strictEqual(find(part, 'Super-knock events').v, 'at least 4', 'eight of the nine counters missing: no sum, but the four are said');
        assert.strictEqual(find(part, 'Odometer, engine unit').c, '', 'no cluster figure to hold it against');
    }],
    ['the five day log and the odometer in memory are used only when they make sense; the hour counter at its end is said to be over', () => {
        assert.deepStrictEqual(History.days(84512, [84470, 84470, 84391, 84350, 84350]), [42, 0, 79, 41, 0]);
        assert.deepStrictEqual(History.days(65600, [65500, 65400, 65300, 65200, 65100].map((k) => k % 65536)), [100, 100, 100, 100, 100], 'across 65536');
        assert.strictEqual(History.days(84512, [1, 2, 3, 4, 5]), null); assert.strictEqual(History.days(null, [1, 2, 3, 4, 5]), null);
        assert.strictEqual(History.memoryKm([0x01, 0x4A, 0x20], 84512), 84512); assert.strictEqual(History.memoryKm([0x20, 0x4A, 0x01], 84512), 84512);
        assert.strictEqual(History.memoryKm([0x00, 0x21, 0x03], 84512), 84510, 'in steps of 10 km');
        assert.strictEqual(History.memoryKm([0x12, 0x34, 0x56], 84512), null); assert.strictEqual(History.memoryKm([1, 2, 3], null), null);
        const h = History.build(vals(Object.assign({}, SAMPLE, { '583D': [History.HOURS_MAX * 60], '40A3': [84512, 7, 6, 5, 4, 3] })), {});
        assert.strictEqual(find(h, 'Engine running time').v, 'over 6,553 h'); assert.strictEqual(find(h, 'Average speed (worked out)').v, '--');
        assert(!h.lines.some((l) => /\(as stored\)/.test(l)), 'the low 16 bits of an odometer are no figure to show');
        assert.strictEqual(find(h, 'Odometer log').v, '--');
        assert.strictEqual(History.days(1200, [0, 0, 0, 0, 0]), null, 'days not logged yet are not 1,200 km driven');
        assert.strictEqual(h.snap.hours, null);
    }],
    ['the report is the same as text, without the full VIN', () => {
        const h = History.build(vals(SAMPLE), { vin: 'WBA5R12345K000001', clusterKm: 84512, at: Date.UTC(2026, 11, 22, 3) });
        const text = h.lines.join('\n');
        assert(/^Car History, VIN \.\.\.K000001, read 2026-12-22 03:00 UTC/.test(text), h.lines[0]);
        assert(text.indexOf('WBA5R12345K000001') < 0);
        assert(text.indexOf('Odometer, engine unit: 84,512 km') > 0 && text.indexOf('[Battery]') > 0 && text.indexOf('- Nothing stands out') > 0);
    }],
    ['the app: reads once it is up, only identifiers of its list, shows and keeps the reading with its bytes', async () => {
        const first = await start();
        link.replies = replies(SAMPLE); kombi({ mileageKilometre: 84512 });
        // a four cylinder: cylinders 5 and 6 come with every bit set
        link.replies['4B31'] = [0x62, 0x4B, 0x31, 0xFF, 0xFF]; link.replies['4B32'] = [0x62, 0x4B, 0x32, 0xFF, 0xFF]; link.replies['5747'] = [0x7F, 0x22, 0x31];
        let t = await render();
        assert(has(t, 'Not read yet') && has(t, 'Read again') && has(t, 'Report as QR'), t.join(' | '));
        await first();
        assert.deepStrictEqual(link.asked.filter((id, i, a) => a.indexOf(id) === i).sort(), ['F150', 'F190'].concat(Object.keys(CATALOG)).sort());
        t = await render();
        ['84,512 km', 'WBA5R12345K000001', '2,112 h', (Object.keys(SAMPLE).length + 2) + ' of ' + Object.keys(CATALOG).length + ' readings answered', 'Nothing stands out in what the engine unit has stored'].forEach((x) => assert(has(t, x), x + ': ' + t.join(' | ')));
        for (let i = 1; i < 7; i++) { await tab(i); await render(); }
        await tab(1); t = await render();
        assert(has(t, 'Super-knock events') && !has(t, 'Misfires counted, cylinder 5') && !has(t, '65,535'), t.join(' | '));
        assert(t.indexOf('<80\u00B0C') >= 0 && t.indexOf('80-110\u00B0C') >= 0 && t.indexOf('62 %') >= 0, 'the bands, each with its share: ' + t.join(' | '));
        await tab(5); t = await render();
        assert(has(t, 'Readings answered') && has(t, 'Not answered on this car:'), t.join(' | '));
        const kept = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
        assert(kept.vals['40A3'][0] === 84512 && kept.vin === 'WBA5R12345K000001');
        assert.deepStrictEqual(kept.vals['4B31'], [null]);
        assert(kept.raw['4B31'] === 'FFFF' && kept.raw['4080'] === null && kept.log.length === 1 && kept.log[0].km === 84512);
        // the Raw page: each identifier with its bytes, sheet after sheet, then the blocks
        await tab(6); t = await render();
        assert(has(t, '2540') && t.some((x) => /^no answer$/.test(x)) && has(t, 'Next raw sheet'), t.join(' | '));
        const seen = {};
        for (let i = 0; i < 4; i++) { t = await render(); t.forEach((x) => { seen[x] = 1; }); await M_click('raw'); }
        assert(Object.keys(CATALOG).every((id) => seen[id]), 'every identifier is on a raw sheet');
        Object.keys(CATALOG).forEach((id) => assert(seen[id] || t.length, id));
        assert(Object.keys(seen).some((x) => /^4080 {2}NMDSFNP$/.test(x)), 'the blocks have a sheet of their own');
        // opened again with the ignition off: the reading kept is shown, and a reading that fails leaves it there
        const again = await start(() => { link.available = false; }, true);
        await tab(0); t = await render();
        assert(has(t, '84,512 km') && has(t, 'Kept from the last reading'), t.join(' | '));
        await again();
        t = await render();
        assert(has(t, '84,512 km') && t.some((x) => /No diagnostic link/.test(x)), t.join(' | '));
        assert.deepStrictEqual(link.asked, []);
    }],
    ['the app: a later reading is held against the one before, and two within the hour count as one', async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carhist-'));
        const old = { at: Date.now() - 5 * 86400000, km: 84000, hours: 2100, starts: 9700, knock: 0, misf: 0 };
        fs.writeFileSync(path.join(dir, 'history.json'), JSON.stringify({ at: old.at, vin: null, clusterKm: null, vals: { '40A3': [84000, 0, 0, 0, 0, 0] }, log: [old] }));
        const first = await start(null, true);
        link.replies = replies(Object.assign({}, SAMPLE, { '4B20': [2] }));
        await first();
        let t = await render();
        assert(has(t, '... super-knock events') && has(t, '+2') && has(t, '512 km'), t.join(' | '));
        assert(t.some((x) => /^2 more super-knock events since/.test(x)), t.join(' | '));
        await clicks.BTN_READ(); await new Promise((r) => realTimeout(r, 50));
        const kept = JSON.parse(fs.readFileSync(path.join(dir, 'history.json'), 'utf8'));
        assert.strictEqual(kept.log.length, 2, 'the earlier one, and this one once');
        assert.strictEqual(M.before(kept.log, kept.at).km, 84000);
        assert.strictEqual(M.before([{ at: 1000 }], 2000), null, 'a reading minutes old is not "last time"');
    }],
    ['the app: an engine unit that answers nothing is given up on after a few, and nothing is kept', async () => {
        const first = await start();
        await first();
        assert(link.asked.length <= 7, 'asked ' + link.asked.length);
        const t = await render();
        assert(has(t, 'No answer: ignition on, then Read again'), t.join(' | '));
        assert(!fs.existsSync(path.join(dir, 'history.json')));
        await clicks.BTN_PAGE(); assert(has(await render(), 'Combustion counters'));
    }],
    ['a placeholder is never a figure: single bytes, signed values, records never started', async () => {
        await start();
        let h = withBytes({ '550D': [255], '59A4': [255], '40AA': FF(9), '40B5': FF(22), '40A5': FF(6), '40A6': FF(14), '4411': FF(2), '581F': FF(2) });
        assert(!h.lines.some((l) => /255|-1\b|655,350|100 %.*Ethanol|Ethanol/.test(l)), h.lines.filter((l) => /255|-1\b|655,350|Ethanol/.test(l)).join(' | '));
        assert.deepStrictEqual(h.notes.map((n) => n.c), ['go'], JSON.stringify(h.notes));
        [[0xFF, 0xFF], [0x7F, 0xFF], [0x80, 0x00]].forEach((b) => {
            h = withBytes({ '4163': null, '5489': b, '4411': b });
            assert(!label(h, /^Spark plugs: left/) && !label(h, /^Distance left/) && h.notes[0].c === 'go', b + ': ' + JSON.stringify(h.notes));
        });
        h = withBytes({}, { '4163': [0, 0, 0], '5450': [0], '411A': [0, 0, 0, 0, 0], '4AF0': [0], '4AF1': [0], '4AF2': [0], '4AF3': [0], '4AF4': [0], '550D': [0] });
        assert(!label(h, /^Spark plugs/) && !label(h, /^Oil level after/) && !label(h, /^Engine hours on this oil|^Oil life left|^Left by|^Engine oil, share|^Ethanol/), h.lines.join('\n'));
        assert.strictEqual(h.notes[0].c, 'go', JSON.stringify(h.notes));
        // a one byte counter with every bit set may be full or not there: not clear, and no clean bill
        [['59B3', 'Deep discharges'], ['554B', 'Irregular combustion events'], ['4AEA', 'Restarts of the unit counted']].forEach(([id, l]) => {
            h = withBytes({ [id]: [255] }); assert(find(h, l).v === 'not clear (reads 255)' && find(h, l).c === 'dim', id);
            assert(id === '4AEA' ? h.notes[0].c === 'go' : h.notes[0].c === 'dim' && /is not clear$/.test(h.notes[0].t), id + JSON.stringify(h.notes));
            assert(/^\D*254/.test(find(withBytes({ [id]: [254] }), l).v), id);
        });
        // plugs with kilometres on them and no figure for what is left: neither due nor passed over
        [[{ '4163': [0, 0, 0, 0, 0xFF, 0xFF, 0, 0, 0xEE, 0x48] }, {}], [{ '4163': null, '5489': [0, 0] }, { '5488': [61000] }], [{ '4163': null, '5489': [0xFF, 0xFF] }, { '5488': [61000] }]].forEach(([b, o]) => {
            h = withBytes(b, o); assert(find(h, 'Spark plugs: left (car\'s estimate)').v === '--' && h.notes.length === 1 && h.notes[0].c === 'dim' && /spark plugs is not clear/.test(h.notes[0].t), JSON.stringify(h.notes));
        });
        assert(find(withBytes({ '4163': null }, { '5488': [61000], '5489': [-200] }), 'Spark plugs: left (car\'s estimate)').v === 'due');
        h = withBytes({}, { '40A5': [-1, 52, 130, 53, 54, 54], '5939': [1.5], '550D': [0] });
        assert(find(h, 'Charge needed to start, last 6 days').v === '- 52 - 53 54 54 %' && !label(h, /^Ethanol/));
        assert(!label(withBytes({ '40A6': FF(14) }), /^Charge balance/));
        // plugs that are used up are due, not "-300 km left"
        h = withBytes({}, { '4163': [1, -300, 61000] });
        assert.strictEqual(label(h, /^Spark plugs: left/).v, 'due'); assert(h.notes.some((n) => n.t === 'Spark plugs are due (car\'s estimate)'));
        // the battery's figure without any quality is no alarm
        const s = SAMPLE['40B5'].slice(); s[11] = 40; s[12] = 0;
        h = withBytes({}, { '40B5': s });
        assert(label(h, /^Battery health/).v === '40 %' && label(h, /^Battery health/).c === '' && !h.notes.some((n) => /Battery/.test(n.t)));
        // an odometer byte and a fan limit may have every bit set
        h = withBytes({ '2540': [0x01, 0x49, 0xFF] }, { '40A3': [84479, 84470 % 65536, 84470 % 65536, 84391 % 65536, 84350 % 65536, 84350 % 65536] });
        assert.strictEqual(label(h, /own memory$/).v, '84,479 km');
    }],
    ['every bit set where it is a figure: one band at 100 %, the hour counter at its end (only with the kilometres for it)', async () => {
        await start();
        let h = withBytes({ '4AFC': FF(2) }, { '4AFA': [0], '4AFB': [0], '4AFD': [0], '4AFE': [0] });
        assert.deepStrictEqual(said(leg(h, 'Use', 'Outside and gearbox oil', 0))[2], '20-29\u00B0C 100 %');
        h = withBytes({ '4AFA': FF(2), '4AFB': FF(2), '4AFC': FF(2), '4AFD': FF(2), '4AFE': FF(2) });
        assert.strictEqual(find(h, 'Outside temperature shares').v, '--');
        h = withBytes({ '583D': FF(2) }, { '40A3': [250000, 0, 0, 0, 0, 0] });
        assert.strictEqual(find(h, 'Engine running time').v, 'over 6,553 h'); assert.strictEqual(h.snap.hours, null);
        h = withBytes({ '583D': FF(2) });
        assert.strictEqual(find(h, 'Engine running time').v, '--', '84,512 km are not 6,553 h');
    }],
    ['the odometers: no alarm over one the unit never had, or a few hundred km; an average speed no car has is not shown', () => {
        let h = History.build(vals(Object.assign({}, SAMPLE, { '40A3': [0, 0, 0, 0, 0, 0] })), { clusterKm: 84512 });
        assert.strictEqual(h.notes[0].c, 'go', JSON.stringify(h.notes)); assert.strictEqual(find(h, 'Odometer, engine unit').v, '--');
        h = History.build(vals(SAMPLE), { clusterKm: 84512 + 260 });
        assert(!h.notes.some((n) => /odometer/.test(n.t)) && find(h, 'Odometer, engine unit').c === 'warn', 'a day out of step: marked, no alarm');
        h = History.build(vals(SAMPLE), { clusterKm: 84512 - 1500 });
        assert(h.notes[0].c === 'crit' && /odometer by 1,500 km/.test(h.notes[0].t));
        h = History.build(vals(Object.assign({}, SAMPLE, { '583D': [500 * 60] })), {});
        assert.strictEqual(find(h, 'Average speed (worked out)').v, '--', 'a replaced unit: 169 km/h is nonsense');
    }],
    ['claims only as far as the data goes: spark counts of a six cylinder, fuel without its distance, modes over the whole life, a clean bill', () => {
        const six = { '4502': [6], '572A': [1], '572B': [0], '572C': [0], '572D': [0] };
        assert(find(History.build(vals(Object.assign({}, SAMPLE, six)), {}), 'Spark duration faults, cylinders 1 to 4'));
        assert(find(History.build(vals(Object.assign({}, SAMPLE, six, { '4502': [4] })), {}), 'Spark duration faults, all cylinders'));
        let h = History.build(vals(Object.assign({}, SAMPLE, { '404F': [0, 0, 520] })), {});
        assert(find(h, 'Fuel burnt on record') && !h.lines.some((l) => /l\/100 km/.test(l) && /worked out/.test(l)), 'no consumption over a distance not given');
        h = History.build(vals(SAMPLE), {});
        assert(find(h, 'Counted over 84,000 km') && !label(h, /^Counted over the last/), '84,000 of 84,512 km is the car\'s life');
        h = History.build({ '4502': [4] }, {});
        assert(h.notes.length === 1 && h.notes[0].c === 'dim' && /no super-knock or misfire count/.test(h.notes[0].t), JSON.stringify(h.notes));
        assert.strictEqual(History.build(vals(SAMPLE), { part: true }).notes[0].c, 'dim');
        const less = (over, ids) => { const s = Object.assign({}, SAMPLE, over); ids.forEach((id) => { delete s[id]; }); return s; }, CYL = ['4B23', '4B24', '4B25', '4B30'];
        h = History.build(vals(less({}, CYL)), {}); assert(/gave no misfire count/.test(h.notes[0].t) && h.notes[0].c === 'dim');
        h = History.build(vals(less({ '4502': [4] }, ['4B24'])), {}); assert(/not every misfire counter answered/.test(h.notes[0].t) && h.notes[0].c === 'dim');
        h = History.build(vals(less({}, ['4B22'])), {}); assert(/not every super-knock counter answered/.test(h.notes[0].t) && h.notes[0].c === 'dim' && h.snap.knock === null);
        // no odometer to hold the modes' distance against: no word on the car's life; the cluster's will do
        h = History.build(vals(less({}, ['40A3'])), {}); assert(find(h, 'Counted over 84,000 km'));
        h = History.build(vals(less({}, ['40A3'])), { clusterKm: 184512 }); assert(find(h, 'Counted over the last 84,000 km, not the car\'s life'));
        // three cylinders: three counters, three spark counts
        h = History.build(vals(Object.assign({}, SAMPLE, { '4502': [3], '4B30': [9], '572A': [0], '572B': [0], '572C': [0], '572D': [7] })), {});
        assert(find(h, 'Misfires counted, cylinder 3') && !find(h, 'Misfires counted, cylinder 4') && find(h, 'Spark duration faults, all cylinders').v === '0' && h.notes[0].c === 'go', JSON.stringify(h.notes));
        h = History.build(Object.assign(vals(SAMPLE), { '4B31': [65535] }), {}); assert(!find(h, 'Misfires counted, cylinder 5') && h.notes[0].c === 'go');
        assert.doesNotThrow(() => History.build(vals(SAMPLE), { at: 'x' }));
    }],
    ['events that were counted are said even when another counter did not answer', () => {
        const s = Object.assign({}, SAMPLE, { '4B14': [5], '572A': [0], '572B': [50] }); delete s['4B22'];
        const h = History.build(vals(s), {});
        assert(find(h, 'Super-knock events').v === 'at least 5' && find(h, 'Super-knock events').c === 'warn' && h.snap.knock === null);
        assert(h.notes.some((n) => n.t === 'At least 5 super-knock events on record (not every counter answered)'), JSON.stringify(h.notes));
        assert.strictEqual(find(h, 'Spark duration faults, all cylinders') || find(h, 'Spark duration faults, cylinders 1 to 4').v, 'at least 50');
        const cut = History.build(vals({ '4B10': [3], '4B11': [2], '4B12': [4] }), { part: true });
        assert(/^At least 9 super-knock/.test(cut.notes[0].t), JSON.stringify(cut.notes));
    }],
    ['no green note over orange figures: each kind, and the page it is on; an oil due is a note of its own', () => {
        [['417B', [500, 20, 0], 'Engine'], ['589D', [900], 'Engine'], ['58DB', [5000], 'Engine'], ['554B', [40], 'Engine'], ['5954', [77], 'Engine'], ['5516', [135], 'Engine'], ['4A04', [2], 'Service'], ['4883', [3], 'Summary']].forEach(([id, v, pg]) => {
            const h = History.build(vals(Object.assign({}, SAMPLE, { [id]: v })), {});
            assert.deepStrictEqual(h.notes, [{ t: 'Some figures are marked orange or red. See: ' + pg, c: 'warn' }], id + JSON.stringify(h.notes));
        });
        const two = History.build(vals(Object.assign({}, SAMPLE, { '589D': [9], '4A04': [2] })), {});
        assert(/See: Engine, Service$/.test(two.notes[0].t));
        assert.strictEqual(History.build(vals(Object.assign({}, SAMPLE, { '4411': [-20] })), {}).notes[0].t, 'Engine oil is due, by fuel used (car\'s estimate)');
        assert.strictEqual(History.build(vals(Object.assign({}, SAMPLE, { '4411': [800] })), {}).notes[0].t, 'Engine oil: about 800 km left, by fuel used (car\'s estimate)');
    }],
    ['since the reading before: a counter that went back is said to be lower; a cylinder that did not answer once is no new misfire', () => {
        const h = History.build(vals(SAMPLE), { prev: { at: Date.UTC(2025, 11, 1, 2), km: 90000, hours: 2200, starts: 9999, knock: 7, misf: 3 } });
        ['driven', 'engine running', 'starts', 'super-knock events', 'misfires'].forEach((l) => { const r = find(h, '... ' + l); assert(r.v === 'lower than last time' && r.c === '', l + ' ' + r.v); });
        assert(find(h, 'Since the reading of 1 Dec 2025'), 'the year is said');
        const s = Object.assign({}, SAMPLE, { '4502': [4], '4B24': [12] }), lost = Object.assign({}, s); delete lost['4B24'];
        const first = Object.assign({ at: 1e12 }, History.build(vals(lost), {}).snap);
        assert.strictEqual(find(History.build(vals(s), { prev: first }), '... misfires').v, '0');
        const more = Object.assign({}, s, { '4B25': [2] });
        assert.strictEqual(find(History.build(vals(more), { prev: Object.assign({ at: 1e12 }, History.build(vals(s), {}).snap) }), '... misfires').v, '+2');
    }],
    ['nothing is left off without a word: wear, component protection and the readings not answered fit; the worst note is first', async () => {
        const first = await start();
        const s = Object.assign({}, SAMPLE, { '4163': [0.9, 1200, 58000], '417B': [12, 34, 56], '5444': [3.4], '4119': [123, 1, 23, 1, 0, 0], '59D1': [7200], '5768': [0.62], '4AF0': [52], '4AF1': [30], '4AF2': [12], '4AF3': [4], '4AF4': [2],
            '4AF5': [60], '4AF6': [20], '4AF7': [15], '4AF8': [3], '4AF9': [2], '4AB3': [140], '4B14': [5], '4B23': [9], '59B3': [12], '583D': [6000 * 60], '4095': [10.6, 98400, 16.9, 9000, 18.4, 21000, 20.2, 64000, 1.9, 900000] });
        link.replies = replies(s); kombi({ mileageKilometre: 61000 });
        await first();
        let t = await render();
        assert(t.some((x) => /^The cluster and the engine unit disagree/.test(x)) && has(t, '\u2026 the rest is in Report as QR'), t.join(' | '));
        await tab(1); t = await render();
        assert(has(t, 'Highest clutch speed stored') && !t.some((x) => /the rest is in/.test(x)), t.join(' | '));
        await tab(5); t = await render();
        assert(has(t, 'Speed class 1') && has(t, 'Counted over') && has(t, '61,000 km'), t.join(' | '));
        const silent = M.IDS.filter((id) => !s[id]);
        assert(silent.every((id) => t.some((x) => x.split('  ').indexOf(id) >= 0)), t.join(' | '));
        const h = History.build(vals(Object.assign({}, s, { '4AF4': [0] })), { prev: { at: 1e12, knock: 1 } });
        assert(/more super-knock/.test(h.notes[0].t) && h.pages[0].panels[2].rows[0].note === h.notes[0].t);
    }],
    ['the app: the ignition going off part way leaves the kept reading, and stops asking', async () => {
        const first = await start();
        link.replies = replies(SAMPLE);
        await first();
        const before = JSON.stringify(keptFile());
        link.asked = []; link.hook = (id, n) => (n >= 12 ? null : undefined);
        await clicks.BTN_READ(); await pause(50);
        assert(link.asked.length <= 20, 'asked ' + link.asked.length);
        assert.strictEqual(JSON.stringify(keptFile()), before);
        let t = await render();
        assert(has(t, '84,512 km') && has(t, 'Cut short: ignition on, then Read again'), t.join(' | '));
        // (on the second round, for what did not answer: the reading was whole by then)
        link.asked = []; link.hook = (id, n) => (n >= 110 ? null : undefined);
        await clicks.BTN_READ(); await pause(50);
        assert(link.asked.length <= 116 && has(await render(), '71 of 101 readings answered') && JSON.stringify(keptFile()) !== before, 'asked ' + link.asked.length);
        // with no reading kept, the part that came is shown, without a clean bill, and not kept
        const again = await start(() => { link.replies = replies(SAMPLE); link.hook = (id, n) => (n >= 60 ? null : undefined); });
        await again(); t = await render();
        assert(has(t, '84,512 km') && has(t, 'Nothing stands out in the part that was read') && !fs.existsSync(path.join(dir, 'history.json')), t.join(' | '));
    }],
    ['the app: one request turned away, busy once or slow once is asked again, and the rest still read', async () => {
        const first = await start(), once = {};
        link.replies = replies(SAMPLE);
        link.hook = (id) => { if (once[id]) return undefined; once[id] = 1; return id === '583D' ? new Error('transport refused: BUSY') : id === '4B14' ? [0x7F, 0x22, 0x21] : id === '4B24' ? null : undefined; };
        await first();
        const k = keptFile();
        assert.strictEqual(Object.keys(k.vals).length, Object.keys(SAMPLE).length);
        assert(k.log[0].knock === 0 && k.log[0].hours === 2112);
    }],
    ['the app: Stop all stops the reading at once and holds the next one until it ends', async () => {
        const first = await start();
        assert(stopAll, 'the app listens for Stop all');
        link.replies = replies(SAMPLE);
        link.hook = (id, n) => { if (n === 20) stopAll(true, 'x'); return undefined; };
        await first();
        assert.strictEqual(link.asked.length, 21, 'nothing more is asked');
        assert(has(await render(), 'Stopped by Stop all') && !fs.existsSync(path.join(dir, 'history.json')));
        link.hook = null;
        await clicks.BTN_READ(); await pause(20);
        assert.strictEqual(link.asked.length, 21); assert(has(await render(), 'Stop all is on: resume first'));
        stopAll(false, 'x'); await clicks.BTN_READ(); await pause(50);
        assert.strictEqual(keptFile().vals['40A3'][0], 84512);
    }],
    ['the app: a diesel\'s engine unit is not read as a petrol one', async () => {
        const first = await start();
        link.replies = Object.assign(replies(SAMPLE), { F150: [0x62, 0xF1, 0x50, 0x0F, 0x2C, 0x80] });
        await first();
        assert.deepStrictEqual(link.asked, ['F190', 'F150']);
        const t = await render();
        assert(has(t, 'A diesel: only petrol engines can be read') && !has(t, '84,512 km') && !fs.existsSync(path.join(dir, 'history.json')), t.join(' | '));
        // (the list is BMW's: every diesel type at address 12, and no petrol one)
        const index = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'live_data', 'builtin', 'sgbd_index.json'), 'utf8')), src = fs.readFileSync(MAIN, 'utf8');
        Object.keys(index).filter((k) => /^12 /.test(k)).forEach((k) => assert.strictEqual(src.indexOf('\'' + k.slice(3) + '\'') >= 0, /^D\d\d/.test(index[k]), k + ' ' + index[k]));
    }],
    ['the app: the unit\'s type is asked again when it does not come; without it nothing is read as a petrol engine\'s', async () => {
        const D94 = [0x62, 0xF1, 0x50, 0x0F, 0x2C, 0x80];
        for (const odd of [null, [0x7F, 0x22, 0x21], new Error('transport refused: BUSY')]) {
            const first = await start(); let n = 0;
            link.replies = Object.assign(replies(SAMPLE), { F150: D94 }); link.hook = (id) => (id === 'F150' && !n++ ? odd : undefined);
            await first();
            const t = await render();
            assert(has(t, 'A diesel: only petrol engines can be read') && !has(t, '84,512 km') && link.asked.length === 3, t.join(' | '));
        }
        // never given: said, and nothing shown or kept
        let first = await start();
        link.replies = Object.assign(replies(SAMPLE), { F150: [0x7F, 0x22, 0x31] });
        await first(); let t = await render();
        assert(has(t, 'Engine type not given: Read again') && !has(t, '84,512 km') && !fs.existsSync(path.join(dir, 'history.json')) && link.asked.length === 4, t.join(' | '));
        // asleep for the first two requests: the type is asked once it is awake
        first = await start();
        link.replies = Object.assign(replies(SAMPLE), { F150: D94 }); link.hook = (id, i) => (i < 2 ? null : undefined);
        await first(); t = await render();
        assert(has(t, 'A diesel: only petrol engines can be read') && !has(t, '84,512 km'), t.join(' | '));
        first = await start();
        link.replies = replies(SAMPLE); link.hook = (id, i) => (i < 2 ? null : id === 'F150' ? [0x7F, 0x22, 0x22] : undefined);
        await first(); t = await render();
        assert(has(t, 'Engine type not given: Read again') && !has(t, '84,512 km') && !fs.existsSync(path.join(dir, 'history.json')), t.join(' | '));
    }],
    ['the app: what it says when nothing could be read is what happened', async () => {
        const run = async (hook) => { const first = await start(); link.replies = replies(SAMPLE); link.hook = hook; await first(); return render(); }, own = (id) => id === 'F190' || id === 'F150';
        assert(has(await run((id) => (own(id) ? undefined : [0x7F, 0x22, 0x31])), 'This engine unit has none of these readings'));
        for (const code of [0x21, 0x22]) assert(has(await run((id) => (own(id) ? undefined : [0x7F, 0x22, code])), 'The engine unit gave no readings: Read again'));
        assert(has(await run((id) => (own(id) ? undefined : null)), 'The engine unit gave no readings: Read again'));
        assert(link.asked.length <= 30, 'and not asked for all of it: ' + link.asked.length);
        // the first few slow, the rest there: read
        assert(has(await run((id) => (['2540', '4048', '4080', '4095', '4119'].indexOf(id) >= 0 ? null : undefined)), '84,512 km'));
        assert(has(await run((id, n) => (n > 0 ? null : undefined)), 'No answer: ignition on, then Read again'));
    }],
    ['the app: a second press while it reads starts nothing; a unit slow for a while is woken, not given up on; a failed reading can be tried again', async () => {
        const first = await start();
        link.replies = replies(SAMPLE); link.hook = (id) => (id === 'F190' ? new Promise((r) => realTimeout(() => r(null), 30)) : undefined);
        const one = first(); await clicks.BTN_READ(); await clicks.BTN_READ(); await one; await pause(30);
        assert.strictEqual(link.asked.filter((id) => id === '40A3').length, 1, 'read once');
        assert.strictEqual(link.asked.filter((id) => id === 'F190').length, 2, 'the VIN asked once more');
        const f2 = await start();
        link.replies = replies(SAMPLE); link.sleepy = true; link.miss = 0;
        const slow = {}, read = link.read.bind(link);
        link.read = async (e, d) => { const id = d.toString(16).toUpperCase(); if (link.miss >= 5) return null; if (/^4A/.test(id) && !slow[id]) { slow[id] = 1; link.miss++; return null; } const r = await read(e, d); link.miss = r ? 0 : link.miss + 1; return r; };
        await f2();
        assert.strictEqual(Object.keys(keptFile().vals).length, Object.keys(SAMPLE).length, 'a run of slow ones loses nothing');
        const f3 = await start();
        link.replies = replies(SAMPLE); const wake = link.wake; link.wake = () => { throw new Error('odd'); };
        await f3(); assert(has(await render(), 'The reading failed: Read again'));
        link.wake = wake; await clicks.BTN_READ(); await pause(50);
        assert.strictEqual(keptFile().vals['40A3'][0], 84512);
    }],
    ['the app: a kept file of another car, another clock, an older version or no sense', async () => {
        const at = Date.now() - 5 * 86400000, old = { at, km: 20000, hours: 500, starts: 900, knock: 0, misf: 0 };
        const open = async (k) => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carhist-')); fs.writeFileSync(path.join(dir, 'history.json'), typeof k === 'string' ? k : JSON.stringify(k)); const first = await start(null, true); link.replies = replies(SAMPLE); return first; };
        // the head unit moved from another car: nothing is held against that one
        await (await open({ at, vin: 'WBA0000000THER001', vals: { '40A3': [20000, 0, 0, 0, 0, 0] }, log: [old] }))();
        assert(!(await render()).some((x) => /^Since the reading/.test(x)) && keptFile().log.length === 1);
        // and cut short, that car's reading does not stay on screen under this one's state; its counters stay marked as its own
        await (await open({ at, vin: 'WBA0000000THER001', vals: { '40A3': [20000, 0, 0, 0, 0, 0] }, log: [old] })); link.hook = (id, n) => (n >= 40 ? null : undefined);
        await clicks.BTN_READ(); await pause(50); let u = await render();
        assert(!has(u, 'WBA0000000THER001') && !has(u, '20,000 km') && has(u, 'WBA5R12345K000001') && keptFile().vin === 'WBA0000000THER001', u.join(' | '));
        link.hook = null; await clicks.BTN_READ(); await pause(50); u = await render();
        assert(!u.some((x) => /^Since the reading/.test(x)) && keptFile().log.length === 1 && keptFile().log[0].vin === 'WBA5R12345K000001', u.join(' | '));
        await (await open({ at, vin: 'WBA0000000THER001', vals: { '40A3': [20000, 0, 0, 0, 0, 0] }, log: [old] })); link.hook = (id) => (id === 'F190' || id === 'F150' ? undefined : [0x7F, 0x22, 0x22]);
        await clicks.BTN_READ(); await pause(50); u = await render();
        assert(!has(u, 'WBA0000000THER001') && !has(u, '20,000 km') && has(u, 'Nothing read yet'), u.join(' | '));
        // an entry says which car it is of, whatever the file says; sixty are kept, oldest first
        await (await open({ at, vin: null, vals: { '40A3': [84000, 0, 0, 0, 0, 0] }, log: [Object.assign({ vin: 'WBA0000000THER001' }, old), Object.assign({}, old, { at: at - 9e8, km: 83000 })] }))();
        assert(keptFile().log.length === 2 && keptFile().log[0].km === 83000, JSON.stringify(keptFile().log));
        await (await open({ at, vals: {}, log: Array.from({ length: 70 }, (x, i) => Object.assign({}, old, { at: at - i * 8e6, km: 84000 - i })) }))();
        const kl = keptFile().log; assert(kl.length === 60 && kl.every((e, i) => !i || e.at > kl[i - 1].at) && kl[59].km === 84512 && kl[58].km === 84000);
        // a clock that was ahead for a while: its entry stays, and the newest one before now is "last time"
        await (await open({ at, vals: { '40A3': [84000, 0, 0, 0, 0, 0] }, log: [Object.assign({}, old, { km: 84000 }), Object.assign({}, old, { at: Date.now() + 9e9 })] }))();
        assert.strictEqual(keptFile().log.length, 3); assert(has(await render(), '512 km'));
        assert.strictEqual(M.before([{ at: 5e12, km: 1 }, { at: 1e12, km: 2 }, { at: 9e11, km: 3 }], 2e12).km, 2);
        // an older version's figures are worked out again from the replies kept with them
        await open({ at, vin: null, clusterKm: null, vals: { '40A3': [84512, 0, 0, 0, 0, 0], '59B3': [255] }, raw: { '40A3': '00014A20000000000000000000000000', '59B3': 'FF', '4080': null }, log: [] });
        let t = await render();
        assert(has(t, 'Kept from the last reading') && has(t, '84,512 km') && !t.some((x) => /deep discharges/.test(x)), t.join(' | '));
        // no sense at all: every page draws, and the next reading is kept
        for (const bad of ['{"at":1', '[]', '7', { at: 'x', vals: { '40A3': [1] }, log: { a: 1 } }, { at: 1e12, vals: { '40A3': 'zz' }, raw: { '40A3': 5, '2540': {} }, vin: 5, log: [1, null, { at: 1e20 }] }, { at: 1e99, vals: [], raw: [], log: 'x' }]) {
            const first = await open(bad);
            for (let i = 0; i < 7; i++) { await tab(i); await render(); }
            await M_click('raw');
            await first(); await tab(0); t = await render();
            assert(t.some((x) => /readings answered$/.test(x)) && keptFile().vals['40A3'][0] === 84512, JSON.stringify(bad) + t.join(' | '));
        }
        assert.deepStrictEqual(fs.readdirSync(dir), ['history.json'], 'written whole, nothing left over');
        // the ignition going off while it writes: the file from before is still whole
        const write = fs.writeFileSync, whole = JSON.stringify(keptFile());
        fs.writeFileSync = (p, d) => { write(p, String(d).slice(0, 40)); throw new Error('off'); };
        try { await clicks.BTN_READ(); await pause(50); } finally { fs.writeFileSync = write; }
        assert.strictEqual(JSON.stringify(keptFile()), whole);
    }],
    ['the settings\' Report as QR says how to scan it, not where to post a log', () => {
        const cv = new Recorder(1600, 520), seen = [], text = cv.text.bind(cv);
        cv.text = (s, x, y, size, c, o) => { seen.push(String(s)); return text(s, x, y, size, c, o); };
        settingsRow.open().draw(cv, themes.theme('m_tricolour'));
        assert(has(seen, 'Point the phone camera at the code:') && !seen.some((x) => /GitHub/.test(x)), seen.join(' | '));
    }],
    ['read only: what the app asks passes the kit\'s read-only gate, and nothing in it goes round that', () => {
        const { check } = require(path.join(KIT, 'readonly-diag.js'));
        Object.keys(CATALOG).concat(['F190', 'F150']).forEach((id) => assert.doesNotThrow(() => check(0x12, 0x22, [parseInt(id.slice(0, 2), 16), parseInt(id.slice(2), 16)], false)));
        const src = fs.readFileSync(MAIN, 'utf8');
        assert(!/kit\/diag'|\.physical\(|sendTasuRequest|signals\.(call|set|proxy)/.test(src));
    }],
];
(async () => {
    for (const [name, fn] of checks) { try { await fn(); } catch (e) { console.error('FAIL ' + name + ': ' + (e && e.stack || e)); process.exit(1); } }
    console.log('Car History checks passed (' + checks.length + ')');
    process.exit(0);
})();
