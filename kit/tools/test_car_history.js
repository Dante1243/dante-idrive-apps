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
let frame = null, texts = [], clicks = {}, tab = null, dir = null, M = null, lastCv = null;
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
        onTab: (fn) => { tab = fn; }, hideButton() {}, theme: () => themes.theme('m_tricolour'), loop: (name, fps, fn) => { frame = fn; return {}; },
        canvas: (w, h) => { const cv = new Recorder(w, h), text = cv.text.bind(cv); texts = []; cv.own = true; lastCv = cv; cv.text = (s, x, y, size, c, o) => { texts.push(String(s)); return text(s, x, y, size, c, o); }; return cv; },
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
        assert.deepStrictEqual(h.pages.map((p) => p.name), ['Summary', 'Engine', 'Use', 'Service', 'Battery', 'More']);
        assert.strictEqual(find(h, 'Odometer, engine unit').v, '84,512 km');
        assert.strictEqual(find(h, 'Engine running time').v, '2,112 h');
        assert.strictEqual(find(h, 'Average speed (worked out)').v, '40 km/h');
        assert.strictEqual(find(h, 'Engine starts').v, '9,800'); assert.strictEqual(find(h, '... by auto start-stop').v, '4,100');
        assert.strictEqual(find(h, 'Since midnight').v, '42 km'); assert.strictEqual(find(h, 'Yesterday').v, '0 km'); assert.strictEqual(find(h, '2 days ago').v, '79 km');
        assert.strictEqual(find(h, 'Super-knock events').v, '0'); assert.strictEqual(find(h, 'Super-knock events').c, 'go');
        assert.strictEqual(find(h, 'Battery health, as the unit reckons').v, '88 %');
        assert.strictEqual(find(h, 'Remote start, total running').v, '1.5 h');
        assert.strictEqual(find(h, 'Odometer at the last low oil warning').v, 'never');
        assert.strictEqual(find(h, 'Fuel burnt on record').v, '520 l');
        assert.deepStrictEqual(h.notes, [{ t: 'Nothing stands out in what the engine unit keeps', c: 'go' }]);
        assert.strictEqual(find(h, 'Misfires counted, cylinder 5'), null, 'a four cylinder has four');
        assert.strictEqual(find(h, 'Particulate filter soot'), null, 'no filter, no rows');
        assert.strictEqual(h.answered, Object.keys(SAMPLE).length);
        assert.deepStrictEqual(h.snap, { km: 84512, hours: 2112, starts: 9800, knock: 0, misf: 0 });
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
        assert.strictEqual(find(h, 'Capacity when full, as reckoned').v, '74 Ah'); assert.strictEqual(find(h, 'Full charge cycles').v, '312');
        assert.strictEqual(find(h, 'Voltage while charging').v, '16 h'); assert.strictEqual(find(h, 'Battery temperature while charging').v, '111 h');
        assert.deepStrictEqual(said(leg(h, 'Battery', 'Charging', 0)), ['<12 V 0.0 %', '12-13 V 0.5 %', '13-14 V 10 %', '14-15 V 89 %', '>15 V 0.2 %']);
        assert.strictEqual(find(h, 'Alternator at high load for').v, '1.5 h');
        assert.strictEqual(find(h, 'Today').v, '-2 / +3 Ah'); assert.strictEqual(find(h, '5 days back').v, '-1 / +1 Ah');
        assert.strictEqual(find(h, 'Charge needed to start, last 6 days').v, '52 52 53 53 54 54 %');
        assert.strictEqual(find(h, 'Charge lost while parked, stops counted').v, '415');
        assert.strictEqual(find(h, 'Highest engine temperature on record').v, '112\u00B0C'); assert.strictEqual(find(h, 'Highest intake air temperature on record').v, '71\u00B0C');
        assert.strictEqual(find(h, 'Time in protection').v, '17 min'); assert.strictEqual(find(h, 'Phases counted').v, '55');
        assert.strictEqual(find(h, '... by length class 1 / 2 / 3').v, '40 / 12 / 3'); assert.strictEqual(find(h, 'Counted over').v, '61,000 km');
        assert.strictEqual(find(h, 'Distance left, by fuel used').v, '9,000 km'); assert.strictEqual(find(h, 'Valve lift position faults').v, '0');
        assert.strictEqual(panel(h, 'Engine', 'Wear').rows.filter((r) => r.l === 'Time in protection').length, 1, 'under Wear, on a car that has it');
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
        assert.strictEqual(find(h, 'Engine starts, start-stop included').v, '34,838'); assert.strictEqual(find(h, '... by auto start-stop'), null);
        assert.strictEqual(find(h, 'Fuel burnt on record').v, '7,515 l'); assert.strictEqual(find(h, '... that is (worked out)').v, '8.4 l/100 km');
        assert.strictEqual(find(h, 'Ethanol in the fuel now').v, '29 %');
        assert.strictEqual(find(h, 'Driven since the oil level was set (worked out)').v, '512 km');
        assert.strictEqual(find(h, 'Driven on this oil'), null); assert.strictEqual(find(h, 'Months on this oil'), null); assert.strictEqual(find(h, 'Fuel in the oil'), null);
        assert.strictEqual(find(h, 'Spark plugs: wear so far, as distance').v, '41,000 km'); assert.strictEqual(find(h, 'Spark plugs: driven on this set'), null);
        assert.strictEqual(find(h, 'Spark plugs: left, as projected').v, '12,000 km');
        assert.strictEqual(find(h, 'Particulate filter soot'), null);
        assert.strictEqual(find(h, 'Odometer, the unit\'s own memory').v, '84,512 km');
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
        const h = History.build(vals(s), {});
        assert.strictEqual(find(h, 'Sport').v, '212 km  35 %  9.4 l/100');
        assert.strictEqual(find(h, 'In no mode of these (worked out)').v, '386 km  65 %');
        assert(find(h, 'Counted over the last 598 km, not the car\'s life'));
        assert.strictEqual(panel(h, 'Use', 'Driving modes').rows[0].bar.length, 4, 'the rest has its part of the bar');
        assert(!h.notes.some((n) => /Sport mode/.test(n.t)), '35 % is not most of it');
        assert.strictEqual(find(h, 'Start-stop stops, by how long').v, '', 'shares of 100 are not a count');
        assert.strictEqual(said(leg(h, 'Use', 'Fan and start-stop', 1))[0], '<1 s 25 %');
        assert.strictEqual(find(h, 'Radiator fan, time by drive band').v, '2,639 h');
        assert.strictEqual(find(h, 'Its band thresholds, drive %').v, '10 20 30 40 50 60 70 80');
        assert.deepStrictEqual(said(leg(h, 'Use', 'Fan and start-stop', 0)).slice(0, 2), ['5 11 %', '6 79 %']);
        assert(!h.lines.some((l) => /43,683|Top speed/.test(l)));
        assert.deepStrictEqual(h.pages.filter((p) => p.name === 'More')[0].panels.map((pn) => pn.title), ['Engine unit', 'Readings']);
    }],
    ['since the reading before: what was driven, and above all whether the knock counter moved', () => {
        const s = Object.assign({}, SAMPLE, { '4B14': [5] });
        const h = History.build(vals(s), { prev: { at: Date.UTC(2026, 11, 1, 2), km: 84000, hours: 2100, starts: 9700, knock: 3, misf: 0 } });
        assert(find(h, 'Since the reading of 1.12.'));
        assert.strictEqual(find(h, '... driven').v, '512 km'); assert.strictEqual(find(h, '... engine running').v, '12 h'); assert.strictEqual(find(h, '... starts').v, '100');
        assert.strictEqual(find(h, '... super-knock events').v, '+2'); assert.strictEqual(find(h, '... super-knock events').c, 'crit');
        assert.strictEqual(find(h, '... misfires').v, '0');
        assert(h.notes.some((n) => n.t === '2 more super-knock events since 1.12.' && n.c === 'crit'));
        const same = History.build(vals(s), { prev: { at: 1, km: 84000, hours: 2100, starts: 9700, knock: 5, misf: 0 } });
        assert.strictEqual(find(same, '... super-knock events').c, 'go');
        assert(!History.build(vals(s), {}).pages[0].panels[1].rows.some((r) => r.l && /Since the reading/.test(r.l)), 'no earlier reading: nothing said');
    }],
    ['nothing answered, or only some of it: dashes or no row, never a made-up figure or note', () => {
        const none = History.build({}, {});
        assert.strictEqual(find(none, 'Odometer, engine unit').v, '--'); assert.strictEqual(find(none, 'Average speed (worked out)').v, '--');
        assert.strictEqual(find(none, 'Super-knock events'), null); assert.strictEqual(find(none, 'Combustion counters').v, '--'); assert.strictEqual(none.answered, 0);
        assert.deepStrictEqual(none.notes.map((n) => n.c), ['go']);
        none.pages.forEach((p) => p.panels.forEach((pn) => assert(pn.rows.length, pn.title + ' is empty')));
        const part = History.build(vals({ '40A3': SAMPLE['40A3'], '4B10': [4] }), {});
        assert.strictEqual(find(part, 'Super-knock events'), null, 'eight of the nine counters missing: no sum');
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
        assert(find(h, '1 day ago (as stored)'), 'shown as stored');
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
        assert.deepStrictEqual(link.asked.slice().sort(), ['F190'].concat(Object.keys(CATALOG)).sort());
        t = await render();
        ['84,512 km', 'WBA5R12345K000001', '2,112 h', (Object.keys(SAMPLE).length + 2) + ' of ' + Object.keys(CATALOG).length + ' readings answered', 'Nothing stands out in what the engine unit keeps'].forEach((x) => assert(has(t, x), x + ': ' + t.join(' | ')));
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
        assert(t.some((x) => /did not answer/.test(x)), t.join(' | '));
        assert(!fs.existsSync(path.join(dir, 'history.json')));
        await clicks.BTN_PAGE(); assert(has(await render(), 'Combustion counters'));
    }],
];
(async () => {
    for (const [name, fn] of checks) { try { await fn(); } catch (e) { console.error('FAIL ' + name + ': ' + (e && e.stack || e)); process.exit(1); } }
    console.log('Car History checks passed (' + checks.length + ')');
    process.exit(0);
})();
