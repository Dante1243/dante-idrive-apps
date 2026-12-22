'use strict';
/* apps/cooling (this fork): the Cooling tab's readings, the app's one link, its background (the Intercooler held and
 * In Sport followed with or without the screen) and its screen, against a stubbed head unit and a made-up engine
 * unit behind the kit's real diagnostic transport (kit/runtime/diag.js). No SDK or vehicle needed:
 *   node kit/tools/test_cooling_app.js
 * The Intercooler's own checks (test_intercool.js) are run against this app's copy of it at the end. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..'), KIT = path.join(ROOT, 'kit', 'runtime'), APP = path.join(ROOT, 'apps', 'cooling');
const SPEC = JSON.parse(fs.readFileSync(path.join(APP, 'app.json'), 'utf8'));
const load = Module._load;
let impl = null;
Module._load = function (req, parent, isMain) {                 // the app's ./kit/* is kit/runtime/* in the repo
    if (req === './kit/mgu') return { run(a) { impl = a; } };
    if (req.startsWith('./kit/')) return load.call(this, path.join(KIT, req.slice(6)), parent, isMain);
    return load.call(this, req, parent, isMain);
};
const { Readings, LIST, decode, FAST_MS, SLOW_MS, GAP_MS, BENCH_MS, FRESH_MS } = require(path.join(APP, 'readings.js'));
const { Link } = require(path.join(APP, 'link.js'));
const { Recorder } = require(path.join(KIT, 'record'));
const themes = require(path.join(KIT, 'themes'));
require(path.join(APP, 'main.js'));
const { fuelKw } = require(path.join(APP, 'main.js'));

// the steady clock (process.hrtime), moved by hand; timers the app sets are kept and run by hand
let mono = 50000;
process.hrtime = () => [Math.floor(mono / 1000), Math.round((mono % 1000) * 1e6)];
const realInterval = global.setInterval;
let intervals = [];
const hx = (a) => a.map((x) => (x < 16 ? '0' : '') + x.toString(16).toUpperCase()).join('');
const turns = (n) => new Promise((ok) => { const go = () => (n-- > 0 ? setImmediate(go) : ok()); go(); });

/**
 * A head unit with a car behind it: signals.watch keeps each interface's handlers (car.say(field, value) is the car
 * sending one), and the diagnostic transport (TASU) answers from car.has (identifier -> data bytes; anything else
 * is refused, 7F 22 31) and takes every 2F command (car.sent), or stays silent while car.dead.
 */
function headUnit(set) {
    const car = { out: 0, most: 0, has: {}, sent: [], reads: [], handlers: {}, dead: false, opened: 0, panic: null, changed: [], logs: [] };
    let respond = null;
    const frame = (uds) => ({ udsResponse: Buffer.from([0, 0, 0, 0, 0, 0, 0x12, 0, 0].concat(uds)) });
    car.signals = {
        watch(iface, inst, handlers) { Object.assign(car.handlers, handlers); return Promise.resolve({ available: !car.none, shutdown() {} }); },
        proxy() { car.opened++; return car.noService ? Promise.reject(new Error('no TASU yet')) : Promise.resolve({}); },
        on(p, name, fn) { respond = fn; return Promise.resolve(); },
        onAvailable(p, fn) { car.avail = fn; fn(true); return Promise.resolve(); },
        call(p, method, q) {
            const data = Array.from(q.udsData), sid = q.serviceID;
            if (sid === 0x22) car.reads.push(hx(data)); else car.sent.push(hx([sid].concat(data)));
            car.out++; car.most = Math.max(car.most, car.out);
            if (!car.dead) {
                setImmediate(() => {
                    car.out--;
                    if (sid === 0x22) { const d = car.has[hx(data)]; respond(frame(d ? [0x62].concat(data, d) : [0x7F, 0x22, 0x31])); }
                    else respond(frame((car.refuse || []).indexOf(hx(data.slice(0, 2))) >= 0 ? [0x7F, sid, 0x22] : [sid + 0x40].concat(data.slice(0, 3))));
                });
            }
            return Promise.resolve('NO_ERROR');
        },
    };
    car.say = (field, value) => car.handlers[field](value);
    car.rpm = (n) => car.say('statusEngineSpeed2', { actualValueRPMEngineCrankshaft: n * 4 });
    car.set = Object.assign({}, set);
    SPEC.settings.forEach((s) => { if (!(s.key in car.set)) car.set[s.key] = s.default; });
    car.settings = { get: (k) => car.set[k], set: (k, v) => { car.set[k] = v; car.changed.forEach((fn) => fn(k, v)); }, onChange: (fn) => car.changed.push(fn) };
    car.log = { info: (s) => car.logs.push(String(s)), warn: (s) => car.logs.push('WARN ' + s), error: (...a) => car.logs.push('ERROR ' + a.join(' ')) };
    car.bg = { settings: car.settings, signals: car.signals, log: car.log, spec: SPEC, onPanic: (fn) => { car.panic = fn; } };
    /** every timer the app set, once (the Intercooler's tick, the trend), then what they started */
    car.tick = async (ms) => { mono += ms || 0; intervals.forEach((fn) => fn()); await turns(40); };
    return car;
}
/** The app's background started on a head unit (as the head unit starts it by itself: no screen). */
async function boot(set, has) {
    intervals = [];
    global.setInterval = (fn) => { intervals.push(fn); return { unref() {} }; };
    const car = headUnit(set);
    Object.assign(car.has, has || {});
    try { car.st = await impl.background(car.bg); } finally { global.setInterval = realInterval; }
    await turns(60);
    return car;
}
/** ... and its screen opened on it. */
async function open(car) {
    const kept = intervals;
    global.setInterval = (fn) => { kept.push(fn); return { unref() {} }; };
    car.frames = 0; car.clicks = {};
    const ctx = {
        background: car.st, settings: car.settings, signals: car.signals, log: car.log, spec: SPEC,
        ui: { image: async (n, cv) => { car.frames++; car.cv = cv; }, isVisible: () => true, onVisible() {}, onClick: (b, fn) => { car.clicks[b] = fn; } },
        theme: () => themes.theme('m_tricolour'), onTab: (fn) => { car.tab = fn; }, hideButton() {}, onLayout() {},
        loop: (name, fps, fn) => { car.frame = fn; return { kick() {}, stop() {} }; },
        canvas: (w, h) => {
            if (!car.rec) { car.rec = new Recorder(w, h, { textScale: 1 }); const text = car.rec.text.bind(car.rec); car.rec.text = (s, ...a) => { car.texts.push(String(s)); return text(s, ...a); }; }
            car.rec.reset(); car.rec.own = true; car.rec.extra = 0; car.texts = [];
            return car.rec;
        },
    };
    try { await impl.start(ctx); } finally { global.setInterval = realInterval; }
    await turns(40);
    car.press = async (key) => { const t = car.rec.targets.find((x) => x.key === key); assert(t, 'no button ' + key + ' among ' + car.rec.targets.map((x) => x.key)); await t.run(); await turns(60); };
    /** frames for ms, 16 ms apart, with the link's answers in between: how many were drawn */
    car.run = async (ms) => { const f0 = car.frames; for (let i = 0; i < ms / 16; i++) { mono += 16; await car.frame(); await turns(3); } return car.frames - f0; };
    return car;
}
const G20 = { '58D3': [0x00, 0x50], '4AD2': [0x00], '4AD3': [0x00], 5890: [0xA8], 5594: [0x0F, 0xA0], '595A': [0x13, 0x88], 6510: [0x7D], 6511: [0x96], '40E6': [0, 0, 10, 0, 0, 125], '40E7': [0, 0, 12, 0, 0, 150],
    '560A': [0x00, 0x8C], '560F': [0x00, 0x5A], '59DB': [0x00, 0x78], '555B': [0x00], '580F': [0x70], '59D4': [0x34, 0x00], 4521: [0x00, 0x4C], 4201: [0x64, 0xE0],
    // the Intercooler's own reads: the flaps and the pump, no fan read (as this G20 330i)
    '630C': [0x00, 0x00], 6306: [0x00, 0x00] };
const MAX = ['2F610C030064', '2F6106031DC3'];

const checks = [
    ['readings: each figure decoded as the DME8FF_R description gives it, one that is too short or not believable is none', () => {
        const f = (k) => [].concat.apply([], LIST.map((r) => r.f)).filter((x) => x.k === k)[0];
        assert.strictEqual(decode(f('flap'), [0x00, 0x50]), 40);
        assert.strictEqual(decode(f('radOut'), [0xA8]), 78);
        assert.strictEqual(decode(f('fan'), [0x0F, 0xA0]), 40);
        assert.strictEqual(decode(f('fan'), [0xFF, 0x9C]), -1, 'signed');
        assert.strictEqual(Math.round(decode(f('charge'), [0x34, 0x00]) * 10) / 10, 38.9);
        assert.strictEqual(decode(f('pumpSpd'), [0, 0, 10, 0, 0, 125]), 50); assert.strictEqual(decode(f('pumpAmp'), [0, 0, 10, 0, 0, 125]), 2);
        assert.strictEqual(decode(f('pumpSpd'), [0, 0, 10]), null, 'too short');
        assert.strictEqual(decode(f('radOut'), [0xFF]), null, 'not believable');
        const ids = LIST.map((r) => r.did);
        assert.strictEqual(ids.length, ids.filter((d, i) => ids.indexOf(d) === i).length, 'one read an identifier');
    }],
    ['readings: one request at a time, what moves comes round faster, only what the page shows is asked', async () => {
        const asked = [], link = { available: true, readDid: (d) => { asked.push(hx(d)); return new Promise((ok) => setImmediate(() => ok(G20[hx(d)] ? { ok: true, data: G20[hx(d)] } : { ok: false, nrc: 0x31 }))); } };
        let now = 1000;
        const r = new Readings(link, { now: () => now });
        assert.strictEqual(r.tick(now), null, 'nothing wanted: nothing asked');
        r.want('all');
        const p = r.tick(now); assert(p && asked.length === 1);
        assert.strictEqual(r.tick(now), p, 'one out: no second'); assert.strictEqual(asked.length, 1);
        await p;
        assert.strictEqual(r.tick(now), null, 'a breath between two'); now += GAP_MS;
        for (let i = 0; i < 200; i++) { const q = r.tick(now); if (q) await q; now += GAP_MS; }
        assert.deepStrictEqual(asked.slice().sort().filter((d, i, a) => a.indexOf(d) === i).length, LIST.length, 'every identifier asked');
        const v = r.values(now);
        assert.strictEqual(v.flap, 40); assert.strictEqual(v.pumpLin, 50); assert.strictEqual(v.icSpd, 60); assert.strictEqual(v.pump, null, 'refused: not known');
        assert.strictEqual(r.values(now), v, 'the same object until something changes');
        // a quiet stretch: the fast ones come round more often than the slow ones
        asked.length = 0;
        for (let t = 0; t < SLOW_MS * 2; t += GAP_MS) { const q = r.tick(now); if (q) await q; now += GAP_MS; }
        const n = (d) => asked.filter((x) => x === d).length;
        assert(n('58D3') >= 3 * n('4AD2') && n('4AD2') >= 1, 'flap ' + n('58D3') + ' against its status ' + n('4AD2'));
        // the Intercooler tab: only its own
        asked.length = 0; r.want(['flap', 'icPump', 'icSpd', 'icAmp', 'fan', 'charge']);
        for (let t = 0; t < FAST_MS * 2; t += GAP_MS) { const q = r.tick(now); if (q) await q; now += GAP_MS; }
        assert.deepStrictEqual(asked.slice().sort().filter((d, i, a) => a.indexOf(d) === i), ['40E7', '5594', '58D3', '59D4'], '6506 is refused twice and left');
        r.want(null); asked.length = 0; now += SLOW_MS; assert.strictEqual(r.tick(now), null);
    }],
    ['readings: refused twice is "this car has not got it" (once may be another app\'s); no answer keeps its turn; a figure runs out', async () => {
        let mode = 'ok', now = 1000; const asked = [];
        const link = { available: true, readDid: (d) => { asked.push(hx(d)); return Promise.resolve(mode === 'dead' ? { ok: false, nrc: null } : mode === 'no' ? { ok: false, nrc: 0x31 } : { ok: true, data: [0x00, 0x50] }); } };
        const r = new Readings(link, { now: () => now });
        r.want(['flap']);
        await r.tick(now); assert.strictEqual(r.values(now).flap, 40);
        const ver = r.ver;
        mode = 'no'; now += FAST_MS; await r.tick(now);
        mode = 'ok'; now += FAST_MS; await r.tick(now);
        assert.strictEqual(asked.length, 3, 'one refusal: asked again at its next turn');
        mode = 'no'; now += FAST_MS; await r.tick(now); now += FAST_MS; await r.tick(now);
        asked.length = 0; now += FAST_MS * 4; assert.strictEqual(r.tick(now), null, 'two in a row: left alone');
        now += BENCH_MS; mode = 'ok'; await r.tick(now); assert.strictEqual(asked.length, 1, 'and asked again much later');
        mode = 'dead'; asked.length = 0;
        for (let i = 0; i < 3; i++) { now += FAST_MS; await r.tick(now); }
        assert.strictEqual(asked.length, 3, 'no answer: its turn again');
        assert.strictEqual(r.values(now).flap, 40, 'still fresh');
        now += FRESH_MS; assert.strictEqual(r.values(now).flap, null, 'run out'); assert(r.ver > ver);
        link.available = false; now += FAST_MS * 8; asked.length = 0; assert.strictEqual(r.tick(now), null, 'no link: nothing asked');
    }],
    ['the link: opened only when asked to, one request out at a time, a transport that throws is "no answer" to a read', async () => {
        const car = headUnit({});
        const link = new Link(car.signals, car.log);
        assert.strictEqual((await link.readDid([0x58, 0xD3])).ok, false); assert.strictEqual(car.opened, 0, 'not opened by a read');
        const a = link.open(), b = link.open(); assert.strictEqual(a, b); await a;
        assert.strictEqual(car.opened, 1); assert(link.available);
        Object.assign(car.has, G20);
        const call = car.signals.call;
        const res = await Promise.all([link.readDid([0x58, 0xD3]), link.readDid([0x65, 0x04]), link.sendToDme(0x2F, [0x61, 0x0C, 0x03, 0x00, 0x64]), link.readDid([0x55, 0x94])]);
        assert.strictEqual(car.most, 1, 'never two out together');
        assert.deepStrictEqual(res.map((r) => r.ok), [true, false, true, true]); assert.strictEqual(res[1].nrc, 0x31);
        assert.deepStrictEqual(res[0].data, [0x00, 0x50]);
        car.signals.call = () => Promise.resolve('APP_REQUEST_REFUSED');
        const r = await link.readDid([0x58, 0xD3]); assert.strictEqual(r.ok, false); assert.strictEqual(r.nrc, null);
        let threw = false; try { await link.sendToDme(0x2F, [0x61, 0x0C, 0x00]); } catch (e) { threw = true; }
        assert(threw, 'a command the transport refused is not "sent"');
        car.signals.call = call; assert((await link.readDid([0x58, 0xD3])).ok, 'and the next one goes');
    }],
    ['with the Intercooler\'s setting Off (as it ships) the background opens no link and asks the car nothing, whatever the car does', async () => {
        const car = await boot({}, G20);
        car.rpm(900); car.say('statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 1 });
        for (let i = 0; i < 8; i++) await car.tick(2000);
        assert.deepStrictEqual([car.opened, car.reads, car.sent], [0, [], []]);
        assert.strictEqual(car.st.v.rpm, 900);
    }],
    ['with it On the background holds Max and follows In Sport with no screen at all: Sport goes to Max, another mode hands back, the engine stopping too', async () => {
        const car = await boot({ intercool: 'on', intercoolSport: 'on' }, G20);
        assert.strictEqual(car.opened, 1, 'the link opened for it');
        assert(car.reads.indexOf('630C') >= 0, 'looked for this car\'s parts');
        car.rpm(900); car.say('statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 4 });       // Comfort
        await car.tick(3000); assert.deepStrictEqual(car.sent, []);
        car.say('statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 1 });                     // Sport
        await car.tick(2000); car.rpm(905);
        assert.deepStrictEqual(car.sent.filter((s) => MAX.indexOf(s) >= 0), MAX, 'Max: ' + car.sent);
        assert(car.st.intercool.active); assert(/fan:6118|flaps:610C/.test(car.set.intercoolPlan), 'what the car took is saved: ' + car.set.intercoolPlan);
        // held every 15 s
        car.sent.length = 0;
        for (let i = 0; i < 16; i++) { car.rpm(900 + i); await car.tick(1000); }
        assert(car.sent.indexOf('2F610C030064') >= 0, 'held: ' + car.sent);
        // Comfort again: handed back
        car.sent.length = 0; car.say('statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 4 });
        car.rpm(910); await car.tick(2000);
        assert(car.sent.indexOf('2F610C00') >= 0 && car.sent.indexOf('2F610600') >= 0, 'handed back: ' + car.sent); assert(!car.st.intercool.active);
        // Sport, then the engine stops (the car goes quiet)
        car.say('statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 2 }); car.rpm(900); await car.tick(2000); car.rpm(901);
        assert(car.st.intercool.active); car.sent.length = 0;
        car.rpm(0); await car.tick(3000); await car.tick(3000);
        assert(car.sent.indexOf('2F610C00') >= 0, 'handed back when the engine stops: ' + car.sent);
        // Stop all, from any app
        car.rpm(900); await car.tick(11000); car.rpm(901); await car.tick(500); assert(car.st.intercool.active, 'in Sport again');
        car.sent.length = 0; car.panic(true); await turns(40);
        assert(car.sent.indexOf('2F610C00') >= 0); car.sent.length = 0;
        for (let i = 0; i < 6; i++) { car.rpm(900 + i); await car.tick(5000); }
        assert.deepStrictEqual(car.sent.filter((s) => /03....$/.test(s)), [], 'nothing while Stop all is on');
    }],
    ['a standing engine is never held at Max: the last engine speed before the stop does not count as running while other signals go on, nor does "no speed"', async () => {
        for (const how of ['silent', 'invalid']) {
            const car = await boot({ intercool: 'on', intercoolSport: 'on' }, G20);
            car.rpm(800); car.say('statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 1 });
            await car.tick(2000); car.rpm(801); await car.tick(500);
            assert(car.st.intercool.active, 'Max in Sport'); car.sent.length = 0;
            if (how === 'invalid') car.say('statusEngineSpeed2', { actualValueRPMEngineCrankshaft: 65535 });
            for (let i = 0; i < 60; i++) { car.say('statusEngineTemperature', { temperatureEngineDrive: 140 + (i % 3) }); car.say('ExteriorTemperature', { temperatureExterior: 120 + (i % 2) }); await car.tick(1000); }
            assert(!car.st.intercool.active, how + ': given up');
            assert(car.sent.indexOf('2F610C00') >= 0 && car.sent.indexOf('2F610600') >= 0, how + ': handed back: ' + car.sent);
            assert.deepStrictEqual(car.sent.filter((s) => /^2F....03/.test(s)), [], how + ': and not one more command to hold it');
        }
    }],
    ['demo data "Always": no command goes to the car, by hand or in Sport', async () => {
        const car = await open(await boot({ intercool: 'on', intercoolSport: 'on', demo: 'on' }, G20));
        car.rpm(900); car.say('statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 1 });
        for (let i = 0; i < 6; i++) { car.rpm(900 + i); await car.tick(2500); }
        await car.clicks.BTN_MAX(); await turns(40);
        assert.deepStrictEqual(car.sent, []);
    }],
    ['one background a process: asked for twice (safe mode\'s "Try normal start again") it is the same one, and OEM on the screen lets go for good', async () => {
        const car = await boot({ intercool: 'on', demo: 'off' }, G20), timers = intervals.length;
        assert.strictEqual(await impl.background(car.bg), car.st); assert.strictEqual(intervals.length, timers, 'no second timer');
        const st = car.st; car.st = null; await open(car); car.st = st;          // the kit hands the screen none
        car.rpm(900); await car.clicks.BTN_MAX(); await turns(40); assert(st.intercool.active, 'the screen works on the same one');
        await car.clicks.BTN_OEM(); await turns(40); car.sent.length = 0;
        for (let i = 0; i < 20; i++) { car.rpm(900 + i); await car.tick(1000); }
        assert.deepStrictEqual(car.sent, [], 'OEM stays OEM');
    }],
    ['the setting switched on with no screen opens the link and looks for the parts; the link coming back looks again; a link that could not be opened is tried again', async () => {
        const car = await boot({}, G20); assert.strictEqual(car.opened, 0);
        car.settings.set('intercool', 'on'); await turns(80);
        assert.strictEqual(car.opened, 1); assert(car.reads.indexOf('630C') >= 0, 'looked: ' + car.reads);
        car.reads.length = 0; car.avail(false); await turns(20); assert.deepStrictEqual(car.reads, []);
        car.avail(true); await turns(80); assert(car.reads.length > 0, 'the link is back: looked again');
        // the service is not there at the start, and comes up later: no screen needed
        intervals = []; global.setInterval = (fn) => { intervals.push(fn); return { unref() {} }; };
        const late = headUnit({ intercool: 'on' }); Object.assign(late.has, G20); late.noService = true;
        try { late.st = await impl.background(late.bg); } finally { global.setInterval = realInterval; }
        await turns(60); assert.strictEqual(late.opened, 1); assert(!late.st.link.available);
        for (let i = 0; i < 20; i++) await late.tick(1000);
        assert.strictEqual(late.opened, 1, 'not hammered');
        late.noService = false;
        for (let i = 0; i < 60; i++) await late.tick(1000);
        assert.strictEqual(late.opened, 2); assert(late.st.link.available); assert(late.reads.indexOf('630C') >= 0, 'and looked for the parts');
        // one that never comes: a few times only, then at a wish of the driver's
        const never = headUnit({ intercool: 'on' }); never.noService = true; const l = new Link(never.signals, never.log);
        await l.open(); for (let i = 0; i < 100; i++) { await l.again(i * 30000); }
        assert.strictEqual(never.opened, 6); await l.open(); assert.strictEqual(never.opened, 7);
    }],
    ['the background never throws: no signals, a watch that fails, a link that cannot open, a dead engine unit', async () => {
        intervals = [];
        global.setInterval = (fn) => { intervals.push(fn); return { unref() {} }; };
        try {
            const log = { info() {}, warn() {}, error() {} };
            const a = await impl.background({ settings: { get: () => 'on', set() {} }, signals: null, log });
            assert(a.intercool && a.readings);
            const b = await impl.background({ settings: { get: () => 'on', set() {}, onChange() {} }, log,
                signals: { watch: () => Promise.reject(new Error('no such interface')), proxy: () => Promise.reject(new Error('no TASU')), on() {}, onAvailable() {} } });
            await turns(40); intervals.forEach((fn) => fn()); await turns(40);
            assert.strictEqual(b.link.available, false);
            await b.intercool.press('MAX'); assert(/running|link/.test(b.intercool.note));
        } finally { global.setInterval = realInterval; }
        const car = await boot({ intercool: 'on', intercoolSport: 'on' }, G20);
        car.dead = true; car.rpm(900); car.say('statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 1 });
        for (let i = 0; i < 4; i++) { car.rpm(900 + i); await car.tick(2500); }
        assert(!car.logs.some((l) => /^ERROR|TypeError|ReferenceError/.test(l)), car.logs.filter((l) => /ERROR|Error/.test(l)).join('; '));
    }],
    ['the screen: both tabs draw; the Cooling tab reads the car only while it shows, with the readings in their places', async () => {
        const car = await open(await boot({ demo: 'off' }, G20));
        assert.strictEqual(car.opened, 1, 'the screen opens the link');
        car.rpm(2100); car.say('statusEngineTemperature', { temperatureEngineDrive: 144 }); car.say('ExteriorTemperature', { temperatureExterior: 124 });
        car.say('statusActualValueTorque2', { actualValueTorqueCrankshaft: 2287 });
        await car.run(4000);
        const t = car.texts;
        ['44 % open', 'in 96\u00B0C', 'out 78\u00B0C', 'Fan 40 %', 'Turbo pump', 'Intercooler pump', '50 %', '60 %', 'Heat management valve', '61 %', '22\u00B0C', 'Radiator takes out', '18\u00B0C']
            .forEach((s) => assert(t.indexOf(s) >= 0, s + ' not among: ' + t.join(' | ')));
        assert(t.some((s) => / kW$/.test(s) && s !== '-- kW'), 'the heat estimate from the unit\'s fuel flow');
        assert.deepStrictEqual(car.sent, [], 'the Cooling tab only reads');
        // the Intercooler tab: only its few read-backs are asked, and its buttons are there
        car.reads.length = 0; await car.tab(1); await car.run(12000); car.rpm(2100); await car.run(100);
        // (6506 was refused twice on the Cooling tab: left alone)
        assert.deepStrictEqual(car.reads.slice().sort().filter((d, i, a) => a.indexOf(d) === i), ['40E7', '5594', '560F', '580F', '58D3', '59D4'], 'its own read-backs, and none of the Cooling tab\'s');
        ['Flaps', 'Intercooler pump', 'Fan', 'OEM', '44 % open', '60 %', '2.4 A', '40 %', '39\u00B0C', '36\u00B0C', '40\u00B0C', '22\u00B0C', '+17\u00B0C', '2100 rpm'].forEach((s) => assert(car.texts.indexOf(s) >= 0, s + ' not among: ' + car.texts.join(' | ')));
        // Fahrenheit
        car.settings.set('tempUnit', 'f'); await car.tab(0); await car.run(200);
        assert(car.texts.indexOf('in 205\u00B0F') >= 0, car.texts.join(' | '));
    }],
    ['the screen is drawn only when there is something new: a page that stands still costs no frames, one with the fan turning gets every frame', async () => {
        // engine off, nothing running: stands still
        const still = Object.assign({}, G20, { 5594: [0x00, 0x00], 6510: [0x00], 6511: [0x00], '40E6': [0, 0, 0, 0, 0, 0], '40E7': [0, 0, 0, 0, 0, 0], '58D3': [0x00, 0x00] });
        const car = await open(await boot({ demo: 'off' }, still));
        car.rpm(0); car.say('statusEngineTemperature', { temperatureEngineDrive: 130 });
        await car.run(16000);                                    // every reading in
        const idle = await car.run(8000);
        assert(idle <= 8000 / 400 + 3, 'a still page: ' + idle + ' frames in 8 s (500 of them asked for)');
        // a figure changes: drawn
        const f0 = car.frames; car.say('statusEngineTemperature', { temperatureEngineDrive: 131 }); mono += 16; await car.frame();
        assert.strictEqual(car.frames, f0 + 1, 'a changed figure is drawn at once');
        assert(car.texts.indexOf('in 83\u00B0C') >= 0);
        // the fan runs: every frame (it turns)
        car.has['5594'] = [0x0F, 0xA0]; await car.run(6000);
        const moving = await car.run(1600);
        assert.strictEqual(moving, 100, 'the fan turning: every frame, ' + moving + ' of 100');
        // the Intercooler tab the same: every frame while its fan or pump turns, else it stands
        await car.tab(1); await car.run(6000);
        assert.strictEqual(await car.run(1600), 100, 'the Intercooler tab, its fan turning');
        car.has['5594'] = [0x00, 0x00]; await car.run(6000);
        const idle2 = await car.run(4000); assert(idle2 <= 4000 / 400 + 3, 'the Intercooler tab: ' + idle2 + ' frames in 4 s');
    }],
    ['the charge air\'s trend: shaded where Max was held, broken where the app was shut in between, its scale round the figures', () => {
        const UI = require(path.join(APP, 'ui.js')), G = require(path.join(KIT, 'gauges')), t = themes.theme('m_tricolour');
        const lines = [], texts = [], rects = [], cv = new Recorder(1600, 520, { textScale: 1 }); cv.own = true; cv.extra = 0;
        const pl = cv.polyline.bind(cv), tx = cv.text.bind(cv), fr = cv.fillRect.bind(cv);
        cv.polyline = (p, ...a) => { lines.push(p); return pl(p, ...a); }; cv.text = (s, ...a) => { texts.push(String(s)); return tx(s, ...a); };
        cv.fillRect = (x, y, w, h, c) => { rects.push([x, y, w, h]); return fr(x, y, w, h, c); };
        const rows = []; for (let i = 0; i < 60; i++) if (i < 20 || i >= 30) rows.push([i * 5000, i < 40 ? 48 : 38, i >= 40]);
        UI.draw(cv, G, t, { pages: ['Cooling', 'Intercooler'], page: 'Intercooler', intercool: { parts: [], back: {}, hist: { ver: 77, rows }, m: 0 } }, {});
        assert.deepStrictEqual(lines.map((l) => l.length), [20, 30], 'two stretches, no line across the gap');
        lines.forEach((l) => l.forEach((p) => assert(p[0] >= 539.9 && p[0] <= 880.1 && p[1] > 300 && p[1] < 500, 'inside the graph: ' + p)));
        assert(texts.indexOf('60\u00B0C') >= 0 && texts.indexOf('30\u00B0C') >= 0, texts.join(' | '));
        const held = rects.filter((r) => r[3] > 100); assert.strictEqual(held.length, 1, 'one shaded stretch');
        assert(Math.abs(held[0][0] + held[0][2] - 880) < 0.01 && held[0][2] > 90 && held[0][2] < 120, 'the last 95 s of 5 min: ' + held[0]);
    }],
    ['the Intercooler from the screen: Off shows why, On: Max, OEM and In Sport as in Engine Config, the read-backs beside them', async () => {
        const car = await open(await boot({ demo: 'off' }, G20));
        await car.tab(1); await car.run(500);
        assert(car.texts.some((s) => /Switch on "Intercooler control"/.test(s)));
        assert.deepStrictEqual(car.rec.targets.map((x) => x.key), ['ic1'], 'only OEM can be pressed with the setting Off');
        car.settings.set('intercool', 'on'); await turns(80); await car.run(500);
        assert.deepStrictEqual(car.rec.targets.map((x) => x.key), ['ic0', 'ic1', 'ic2']);
        await car.press('ic0'); await car.run(200);
        assert(car.texts.indexOf('Needs the engine running') >= 0, car.texts.join(' | '));
        car.rpm(880); await car.press('ic0'); car.rpm(881); await car.run(300);
        assert.deepStrictEqual(car.sent.filter((s) => MAX.indexOf(s) >= 0), MAX);
        assert(car.texts.indexOf('Max cooling') >= 0 && car.texts.indexOf('Accepted') >= 0, car.texts.join(' | '));
        car.sent.length = 0; await car.press('ic1'); await car.run(200);
        assert(car.sent.indexOf('2F610C00') >= 0 && car.texts.indexOf('Left to the car') >= 0, car.texts.join(' | '));
        // a pressed button is lit for a moment: every frame drawn meanwhile
        await car.run(1000); await car.press('ic1'); assert.strictEqual(await car.run(160), 10, 'lit');
        // In Sport, in Comfort: waits; the bar's buttons (where the HMI draws the screen) do the same
        car.say('statusFESVehicleDynamicSwitchHMI', { actualValueModeDrivingExperience: 'COMFORT_PLUS' });
        await car.clicks.BTN_SPORT(); await turns(40); await car.run(200);
        assert.strictEqual(car.set.intercoolSport, 'on');
        ['Comfort Plus', 'On, left to the car'].forEach((s) => assert(car.texts.indexOf(s) >= 0, s + ' not among: ' + car.texts.join(' | ')));
        // Stop all: Max and In Sport do nothing, OEM does
        car.panic(true); await turns(20); car.sent.length = 0;
        assert.strictEqual(car.clicks.BTN_MAX(), null); await car.clicks.BTN_OEM(); await turns(20);
        assert.deepStrictEqual(car.sent.filter((s) => /03....$/.test(s)), []);
    }],
    ['the heat going into coolant and oil: from the unit\'s fuel flow where it gives one, else worked out from the work done', () => {
        assert.strictEqual(Math.round(fuelKw({ fuel: 7.6 }, {})), 90);
        assert.strictEqual(fuelKw({}, { rpm: 0, torque: 0 }), null);
        const est = fuelKw({}, { rpm: 2500, torque: 150 });
        assert(est > 100 && est < 140, 'about 39 kW at the crank from about 120 kW of fuel: ' + est);
    }],
    ['the Intercooler\'s own checks pass against this app\'s copy of it', () => {
        const r = require('child_process').spawnSync(process.execPath, [path.join(__dirname, 'test_intercool.js')], { env: Object.assign({}, process.env, { INTERCOOL_APP: 'cooling' }), encoding: 'utf8' });
        assert.strictEqual(r.status, 0, (r.stdout || '') + (r.stderr || ''));
        assert(/Intercooler checks passed/.test(r.stdout), r.stdout);
    }],
];
(async () => {
    for (const [name, fn] of checks) { try { await fn(); } catch (e) { console.error('FAIL ' + name + ': ' + (e && e.stack || e)); process.exit(1); } }
    console.log('Cooling app checks passed (' + checks.length + ')');
    process.exit(0);
})();
