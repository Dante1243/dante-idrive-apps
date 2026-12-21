'use strict';

// E85 Blend running from the head unit's start (app.json "autostart"): the fills the car sees by itself
// with the screen closed (watch.js), and what the app does with them (main.js), against a faked car:
// the cluster's gauge and odometer sent by hand, the engine unit's tank level said by hand, the clock
// and the app's timers moved by hand. No SDK or vehicle needed:
//   node kit/tools/test_e85_app.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..'), KIT = path.join(ROOT, 'kit', 'runtime'), APP = path.join(ROOT, 'apps', 'e85');
const MAIN = path.join(APP, 'main.js');
const SPEC = JSON.parse(fs.readFileSync(path.join(APP, 'app.json'), 'utf8'));
const { Recorder } = require(path.join(KIT, 'record'));
const themes = require(path.join(KIT, 'themes'));
const { mix, topUp } = require(path.join(APP, 'blend.js'));
const { FillWatch, SETTLE_MS, AHEAD_KM, MAX_SEEN } = require(path.join(APP, 'watch.js'));

const near = (got, want, tol, what) => assert(Math.abs(got - want) <= tol, what + ': got ' + got + ', want ' + want);
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };
const HOUR = 3600000;

/* ---------- the clock and the timers, moved by hand ---------- */
let wall = Date.UTC(2026, 11, 20, 8);
Date.now = () => wall;
let timers = [];
global.setInterval = (fn, ms) => { const t = { fn, ms, next: wall + ms, unref() {} }; timers.push(t); return t; };
global.clearInterval = (t) => { timers = timers.filter((x) => x !== t); };

/* ---------- the car ---------- */
let app = null, kombi = null, dme = null, asks = 0, visible = false;
// the engine unit's whole-tank level (tank.js asks 583B): dme = litres, or null with the ignition off
class FakeLink { init() { return Promise.resolve(); } }
class FakeReader { value() { asks++; return Promise.resolve(dme); } }
const stubs = { './kit/mgu': { run(a) { app = a; } }, './kit/readonly-diag': { ReadOnlyDiag: FakeLink }, './kit/dids': { DidReader: FakeReader } };
const load = Module._load;
Module._load = function (req, parent, isMain) {
    if (stubs[req]) return stubs[req];
    if (req.startsWith('./kit/')) return load.call(this, path.join(KIT, req.slice(6)), parent, isMain);
    return load.call(this, req, parent, isMain);
};
const signals = { watch: (iface, inst, h) => { if (iface === 'de.bmw.infotainment.KombiIF') kombi = h.statusRangeTankStatus; return Promise.resolve({ shutdown: () => Promise.resolve() }); } };
/** The cluster sends its level and the odometer (it does so when either changes). */
const gauge = (litres, km) => kombi({ fluidLevelFuelTank: litres, mileageKilometre: km });

/* ---------- the app ---------- */
let bg = null, S = null, dir = null, frame = null, tab = null, texts = [], last = null, warned = [];
const quiet = { info() {}, warn(m) { warned.push(String(m)); }, error(m) { warned.push(String(m)); } };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'e85-'));
/**
 * The head unit starts the app (a new process: the timers of the one before are gone): its background, and with
 * opts.screen its screens too. opts.dir: the data folder of an earlier start (what was saved is read back).
 */
async function boot(opts) {
    opts = opts || {};
    timers = []; kombi = null; frame = null; tab = null; asks = 0; visible = false; dme = null; warned = [];
    dir = opts.dir || tmp();
    if (opts.file) fs.writeFileSync(path.join(dir, 'e85.json'), JSON.stringify(opts.file));
    delete require.cache[MAIN];
    require(MAIN);
    S = {};
    SPEC.settings.forEach((s) => { S[s.key] = s.default; });
    Object.assign(S, { demo: 'auto' }, opts.settings || {});
    const settings = { get: (k) => S[k], set: (k, v) => { S[k] = v; }, onChange() {} };
    bg = opts.safe ? null : await app.background({ log: quiet, settings, signals, spec: SPEC, dataDir: dir });
    if (!opts.screen) return bg;
    await app.start({
        ui: { image: async () => {}, isVisible: (n) => n === 'MAIN' && visible, onVisible() {}, onClick() {} },
        signals, settings, onTab: (fn) => { tab = fn; }, hideButton() {}, spec: SPEC, log: quiet, dataDir: dir, background: bg,
        theme: () => themes.theme('m_tricolour'), loop: (name, fps, fn) => { frame = fn; },
        canvas: (w, h) => {
            const cv = new Recorder(w, h), text = cv.text.bind(cv);
            cv.own = true; last = cv; texts = [];
            cv.text = (s, ...a) => { texts.push(String(s)); return text(s, ...a); };
            return cv;
        },
    });
    await flush();
    return bg;
}
/** s seconds pass: the app's timers run (the screen's frame too while it shows). */
async function run(s) {
    for (let end = wall + s * 1000; wall < end;) {
        wall += 500;
        timers.slice().forEach((t) => { while (t.next <= wall) { t.next += t.ms; t.fn(); } });
        await flush();
    }
    if (frame && visible) await frame();
}
const draw = async () => { await frame(); return texts; };
const page = async (i) => { await tab(i); return draw(); };
const has = (t, s) => t.some((x) => x.indexOf(s) >= 0);
// (the frame's badges, as it writes them)
const TO_LOG = 'Fill to log', DEMO = 'Demo';
/** A button on the page pressed (a confirm button: twice). */
async function press(key, twice) {
    await draw();
    const t = last.targets.find((x) => x.key === key);
    assert(t, 'no button ' + key + ' to press (have: ' + last.targets.map((x) => x.key).join(' ') + ')');
    await t.run();
    if (twice) return press(key);
    return draw();
}
const can = async (key) => { await draw(); return last.targets.some((x) => x.key === key); };
const saved = () => JSON.parse(fs.readFileSync(path.join(dir, 'e85.json'), 'utf8'));
/** A tank with setup done, as the file of an earlier start. */
const FILE = (e, extra) => Object.assign({ book: { e, known: true, log: [] }, setup: true }, extra || {});
/** The pump's litres set on the Refuels page (from the figure shown). */
async function litres(want) {
    await draw();
    const cur = () => { const i = texts.findIndex((x) => /LITRES/.test(x)); return parseFloat(texts[i + 1]) || 0; };
    for (let n = 0; n < 60 && Math.abs(cur() - want) > 0.05; n++) {
        const d = want - cur(), k = d >= 10 ? 'l5' : d >= 1 ? 'l4' : d > 0 ? 'l3' : d <= -10 ? 'l0' : d <= -1 ? 'l1' : 'l2';
        await press(k);
    }
    near(cur(), want, 0.05, 'the litres set');
}
/** What the Blend page says to top up with, from v litres at content e (the settings as they are). */
function plan(v, e) {
    const u = topUp(v, e, Math.min(S.target, S.eSafe) / 100, S.e85Pct / 100, S.petrolPct / 100, S.tankL);
    return u.kind === 'add' ? 'Add ' + u.litres.toFixed(1) + ' l of ' + u.fuel : u.kind === 'on' ? 'On target' : u.kind;
}
const levels = (w) => w.seen.map((e) => [Math.round(e.v0 * 10) / 10, e.v1]);

/* ---------- watch.js on its own ---------- */
const T0 = Date.UTC(2026, 11, 20, 8);
/** A watch fed by hand: w.at(litres, km) a reading, w.wait(s) seconds of ticks. */
function watch(savedState) {
    const w = new FillWatch(savedState, quiet);
    let t = T0;
    w.at = (v, km) => { w.feed(v, km, t); return w; };
    w.wait = (s) => { for (let i = 0; i < s; i++) { t += 1000; w.tick(t); } return w; };
    w.t = () => t;
    return w;
}

const checks = [
    ['watch: driving takes the mark down; the gauge up 3 l or more for 30 s is a fill, with its time, odometer and levels', () => {
        const w = watch();
        w.at(20, 1000).wait(5).at(19, 1012).wait(60).at(18, 1025).wait(60);
        assert.strictEqual(w.mark, 18); assert.strictEqual(w.first(), null);
        const t = w.t();
        w.at(47, 1025);
        assert.strictEqual(w.rising(), 29, 'up, and known to be at once');
        w.wait(29);
        assert.strictEqual(w.first(), null, 'not a fill before it has stayed');
        w.wait(2);
        const e = w.first();
        assert.deepStrictEqual([e.at, e.km, e.v0, e.v1, !!e.doubt, !!e.rest, !!e.part], [t, 1025, 18, 47, false, false, false]);
        assert.strictEqual(w.mark, 47); assert.strictEqual(w.rising(), 0);
        w.at(46, 1040).wait(12);
        assert.strictEqual(w.mark, 46); assert.strictEqual(w.seen.length, 1, 'driving on leaves it waiting');
    }],
    ['watch: under 3 l, or up and down again inside 30 s, is no fill', () => {
        const w = watch({ mark: 20, markKm: 1000 });
        w.at(22, 1000).wait(120);
        assert.strictEqual(w.first(), null); assert.strictEqual(w.mark, 20, 'the mark stays the lowest');
        w.at(25, 1000).wait(10).at(21, 1000).wait(120);
        assert.strictEqual(w.first(), null);
    }],
    ['watch: the head unit asleep at the pump: the first reading after the start, against the mark saved, is the fill', () => {
        const a = watch();
        a.at(12, 5000).wait(5);
        const b = watch(JSON.parse(JSON.stringify(a)));        // a new process, from the file
        b.at(43, 5000).wait(31);
        assert.deepStrictEqual([b.first().v0, b.first().v1, b.first().km], [12, 43, 5000]);
    }],
    ['watch: the gauge still climbing is the same fill; a second rise later is another', () => {
        const w = watch({ mark: 10, markKm: 100 });
        w.at(25, 100).wait(31);
        assert.strictEqual(w.first().v1, 25);
        w.at(27, 100).wait(5).at(40, 100).wait(31);
        assert.deepStrictEqual(levels(w), [[10, 40]]);
        // the other fuel at the next pump, a few minutes on: its own fill
        w.wait(200).at(52, 100).wait(31);
        assert.deepStrictEqual(levels(w), [[10, 40], [40, 52]]);
    }],
    ['watch: several fills wait in order; a part booked leaves the rest for the other fuel', () => {
        const w = watch({ mark: 10, markKm: 100 });
        w.at(45, 100).wait(31).at(30, 300).at(15, 500).wait(12).at(50, 500).wait(31);
        assert.deepStrictEqual(w.seen.map((e) => [e.v0, e.v1, e.km]), [[10, 45, 100], [15, 50, 500]]);
        const a = w.take(20);
        assert.deepStrictEqual([a.vAfter, a.v1, a.km, a.exact], [30, 45, 100, false]);
        assert.deepStrictEqual([w.first().v0, w.first().v1], [30, 45], '15 l of the first stop still to book');
        const b = w.take(15.4);                                  // the pump's figure: a little over the car's
        near(b.vAfter, 45.4, 1e-9, 'after the second fuel');
        assert.strictEqual(w.first().km, 500, 'the first is done: the second is next');
        assert.strictEqual(w.take(35).exact, true);
        assert.strictEqual(w.first(), null);
        assert.strictEqual(w.level(), null, 'an old fill booked moves nothing');
    }],
    ['watch: the pump\'s figure a little under the car\'s leaves nothing to book; well under, the rest waits', () => {
        const w = watch({ mark: 12, markKm: 100 });
        w.at(43, 100).wait(31);
        w.take(29);                                              // the car saw 31
        assert.strictEqual(w.first(), null); assert.strictEqual(w.level(), null);
        const x = watch({ mark: 12, markKm: 100 });
        x.at(59, 100).wait(31);
        x.take(43.5);                                            // 47 seen: 3.5 l over is a gauge and a pump on a fill that size
        assert.strictEqual(x.first(), null);
        const y = watch({ mark: 12, markKm: 100 });
        y.at(59, 100).wait(31);
        y.take(40);                                              // 7 l left: the other fuel
        assert.deepStrictEqual(levels(y), [[52, 59]]);
    }],
    ['watch: a fill booked with more by the pump than the gauge has shown yet: the gauge climbing on is that fill', () => {
        const w = watch({ mark: 12, markKm: 700 });
        w.at(35, 700).wait(31);                                  // seen at 35, still climbing
        const k = w.take(31);
        assert.strictEqual(k.vAfter, 43); assert.strictEqual(w.level(), 43);
        w.at(39, 700).wait(20).at(43, 700).wait(40);
        assert.strictEqual(w.first(), null); assert.strictEqual(w.mark, 43); assert.strictEqual(w.level(), null);
        // that booking taken back: the fill waits again, and nothing more is expected on the gauge
        const x = watch({ mark: 12, markKm: 700 });
        x.at(35, 700).wait(31);
        const q = x.take(31);
        x.restore({ at: q.at, km: q.km, litres: 31, vAfter: q.vAfter, sv1: q.v1 });
        assert.deepStrictEqual(levels(x), [[12, 35]]); assert.strictEqual(x.level(), null); assert.strictEqual(x.mark, 35);
    }],
    ['watch: a rise that is gone again, and stays gone, sooner than it can be burnt was none (a slope); a real fill driven empty stays', () => {
        const w = watch({ mark: 30, markKm: 100 });
        w.at(35, 100).wait(31);
        assert.strictEqual(w.seen.length, 1);
        w.at(34, 101).at(30, 102).wait(10);
        assert.strictEqual(w.seen.length, 1, 'not on one low reading');
        w.wait(25);
        assert.strictEqual(w.seen.length, 0, 'back at 30 l after 2 km, for half a minute: no fill');
        assert.strictEqual(w.fell, null);
        // a real 5 l, burnt over 60 km before it was booked: kept
        w.at(35, 102).wait(31).at(33, 130).at(31, 150).at(30, 162).wait(60);
        assert.deepStrictEqual(levels(w), [[30, 35]]);
    }],
    ['watch: one low reading neither drops a waiting fill nor doubles it', () => {
        const w = watch({ mark: 12, markKm: 100 });
        w.at(43, 100).wait(31);
        w.at(13, 101).wait(5).at(43, 101).wait(120);
        assert.deepStrictEqual(levels(w), [[12, 43]]);
        assert.strictEqual(w.mark, 43);
    }],
    ['watch: back where the gauge stood before it fell too fast is kept, marked as doubtful; nothing is dropped unasked', () => {
        const w = watch({ mark: 52, markKm: 100 });
        w.at(36, 100).wait(600);                                 // 16 l gone in no distance: the sender, not the engine
        assert.strictEqual(w.mark, 36); assert.deepStrictEqual(w.fell, { from: 52, km: 100 });
        w.at(35, 110).at(50, 118).wait(31);
        assert.strictEqual(w.seen.length, 1); assert.strictEqual(w.first().doubt, true);
        // the same rise far later is an ordinary fill
        const x = watch({ mark: 52, markKm: 100 });
        x.at(36, 100).wait(15).at(30, 190).at(20, 320).wait(12).at(52, 320).wait(31);
        assert.strictEqual(x.first().doubt, undefined); assert.deepStrictEqual(levels(x), [[20, 52]]);
    }],
    ['watch: fuel booked in the app with the ignition off is in the level at once; the gauge catching up is that fuel', () => {
        const w = watch({ mark: 12, markKm: 700 });
        w.at(12, 700).wait(5);
        w.booked(30);
        assert.strictEqual(w.level(), 42); assert.strictEqual(w.rising(), 0);
        w.wait(240).at(41, 700).wait(31);
        assert.strictEqual(w.first(), null); assert.strictEqual(w.level(), null); assert.strictEqual(w.mark, 41);
        // the next fill, days on, is seen as ever
        w.at(20, 950).wait(12).at(48, 950).wait(31);
        assert.deepStrictEqual(levels(w), [[20, 48]]); assert.strictEqual(w.first().rest, undefined);
    }],
    ['watch: two fuels booked one after the other add up; the next morning, or after a restart, the gauge showing them is no fill', () => {
        const w = watch({ mark: 12, markKm: 700 });
        w.at(12, 700).wait(2);
        w.booked(15); assert.strictEqual(w.level(), 27);
        w.booked(20); assert.strictEqual(w.level(), 47);
        w.wait(12 * 3600);                                       // (no clock runs out on it)
        const b = watch(JSON.parse(JSON.stringify(w)));          // the head unit asleep in between
        assert.strictEqual(b.level(), 47);
        b.at(47, 700).wait(40);
        assert.strictEqual(b.first(), null); assert.strictEqual(b.level(), null); assert.strictEqual(b.mark, 47);
    }],
    ['watch: a gauge that climbs slowly to what was booked is no fill at any step', () => {
        const w = watch({ mark: 12, markKm: 700 });
        w.at(12, 700);
        w.booked(47);
        w.at(20, 700).wait(15).at(35, 700).wait(16).at(50, 700).wait(15);
        assert.strictEqual(w.first(), null); assert.strictEqual(w.level(), 59);
        w.at(59, 700).wait(40);
        assert.strictEqual(w.first(), null); assert.strictEqual(w.mark, 59); assert.strictEqual(w.level(), null);
    }],
    ['watch: the gauge well over what was booked at the stop is the other fuel, to book; a little over is the gauge', () => {
        const w = watch({ mark: 10, markKm: 700 });
        w.at(10, 700).wait(5);
        w.booked(40);                                            // the 98 booked; 9 l of E85 after it were not
        w.wait(120).at(59, 700).wait(31);
        assert.deepStrictEqual(levels(w), [[50, 59]]); assert.strictEqual(w.first().rest, true);
        // the gauge showing it all at the moment of booking
        const x = watch({ mark: 12, markKm: 700 });
        x.at(47, 700).wait(5);
        x.booked(20);
        assert.strictEqual(x.rising(), 15);
        x.wait(31);
        assert.deepStrictEqual(levels(x), [[32, 47]]);
        // 3 l over a 40 l fill: a gauge and a pump
        const y = watch({ mark: 10, markKm: 700 });
        y.at(10, 700); y.booked(40); y.wait(60).at(53, 700).wait(60);
        assert.strictEqual(y.first(), null); assert.strictEqual(y.rising(), 0);
        y.at(49, 730).wait(12);
        assert.strictEqual(y.mark, 49, 'and driving on goes by the gauge again');
    }],
    ['watch: fuel booked that the gauge never shows: a gauge reading a little low is taken after a km, none at all after ' + AHEAD_KM + ' km', () => {
        const w = watch({ mark: 12, markKm: 700 });
        w.at(12, 700); w.booked(47);
        w.at(57, 700).wait(5);
        assert.strictEqual(w.level(), 59, '2 l short on the spot: still to come');
        w.at(57, 701).wait(12);
        assert.strictEqual(w.level(), null); assert.strictEqual(w.mark, 57); assert.strictEqual(w.first(), null); assert.strictEqual(w.fell, null);
        const x = watch({ mark: 12, markKm: 700 });
        x.at(12, 700); x.booked(30);
        x.at(12, 705).wait(5).at(11, 720).wait(5);
        assert.strictEqual(x.level(), 42, 'waited for');
        x.at(10, 731).wait(5);
        assert.strictEqual(x.level(), null); assert.strictEqual(x.mark, 10); assert.strictEqual(x.first(), null, 'given up: the gauge is the level, no fill made of it');
        x.at(40, 731).wait(31);
        assert.deepStrictEqual(levels(x), [[10, 40]]);
    }],
    ['watch: while a fill is made in the app a rise is not taken for one, but driving still takes the mark down', () => {
        const w = watch({ mark: 30, markKm: 100 });
        w.at(30, 100);
        w.held = true;
        w.at(28, 130).wait(12);
        assert.strictEqual(w.mark, 28);
        w.at(50, 130).wait(120);
        assert.strictEqual(w.first(), null); assert.strictEqual(w.rising(), 0); assert.strictEqual(w.mark, 28);
        w.held = false;
        w.wait(31);
        assert.deepStrictEqual(levels(w), [[28, 50]], 'let go unbooked: a fill to book');
    }],
    ['watch: Undo of a booking the gauge has not shown takes it out of the level; of one it has shown, it is a fill to book again', () => {
        const w = watch({ mark: 12, markKm: 700 });
        w.at(12, 700);
        w.booked(27.6); w.booked(19.4);
        w.unbook({ at: 2, km: 700, litres: 19.4, vAfter: 59 });
        near(w.level(), 39.6, 1e-9, 'the 98 is still booked');
        w.at(59, 700).wait(31);
        assert.deepStrictEqual(levels(w), [[39.6, 59]], 'the E85 that went in all the same');
        // both shown, then both taken back: two fills in order, not one over the other
        const x = watch({ mark: 12, markKm: 700 });
        x.at(12, 700); x.booked(27.6); x.booked(19.4); x.at(59, 700).wait(40);
        assert.strictEqual(x.first(), null);
        x.unbook({ at: 2, km: 700, litres: 19.4, vAfter: 59 });
        x.wait(40);
        x.unbook({ at: 1, km: 700, litres: 27.6, vAfter: 39.6 });
        x.wait(40);
        assert.deepStrictEqual(levels(x), [[12, 39.6], [39.6, 59]]);
        // a seen fill booked, then taken back: it waits again as it was
        const y = watch({ mark: 12, markKm: 700 });
        y.at(42, 700).wait(31);
        const k = y.take(30);
        assert.strictEqual(y.first(), null);
        y.restore({ at: k.at, km: k.km, litres: 30, vAfter: k.vAfter, sv1: k.v1 });
        assert.deepStrictEqual(levels(y), [[12, 42]]);
    }],
    ['watch: the content set by hand clears what waited, a rise not yet taken for a fill included, and keeps fuel booked ahead', () => {
        const w = watch({ mark: 10, markKm: 0 });
        let km = 0;
        for (let i = 0; i < MAX_SEEN + 2; i++) { w.at(10, km).wait(12).at(40, km).wait(31); km += 400; }
        assert.strictEqual(w.seen.length, MAX_SEEN); assert.strictEqual(w.lost, 2);
        w.at(10, km).wait(12).at(40, km).wait(5);                 // one more, not settled yet
        const was = w.reset();
        assert.strictEqual(was.length, MAX_SEEN + 1);
        assert.strictEqual(w.seen.length, 0); assert.strictEqual(w.lost, 0); assert.strictEqual(w.mark, 40); assert.strictEqual(w.rising(), 0);
        w.wait(60);
        assert.strictEqual(w.first(), null);
        w.back(was);
        assert.strictEqual(w.seen.length, MAX_SEEN + 1, 'Undo: they wait again');
        // fuel booked that the gauge has not shown is in the figure set: it stays expected
        const x = watch({ mark: 12, markKm: 700 });
        x.at(12, 700); x.booked(47);
        assert.strictEqual(x.reset().length, 0);
        assert.strictEqual(x.level(), 59);
        x.at(59, 700).wait(40);
        assert.strictEqual(x.first(), null);
        assert.strictEqual(SETTLE_MS, 30000);
    }],
    ['watch: a saved state that is not what it wrote is read without a throw; 0 l is no reading', () => {
        const w = new FillWatch({ mark: 'x', seen: [null, 5, { v0: 1 }, { v0: 5, v1: 3, at: 1 }, { v0: 1, v1: 9, at: 7 }], ahead: 5, fell: 'a', lost: -2, pre: 'q', own: 1 }, quiet);
        assert.strictEqual(w.mark, null); assert.strictEqual(w.seen.length, 1); assert.strictEqual(w.ahead, null); assert.strictEqual(w.lost, 0);
        assert.strictEqual(w.seen[0].km, null);
        w.feed(0, 5, 1); w.feed(NaN, 5, 1); w.feed('7', 5, 1);
        assert.strictEqual(w.mark, null);
        w.feed(20, 5, 1); w.tick(2);
        assert.strictEqual(w.mark, 20);
        assert.strictEqual(new FillWatch('junk').mark, null); assert.strictEqual(new FillWatch(null).first(), null);
        JSON.stringify(new FillWatch([1, 2]));
        // booked before the gauge ever said anything: expected on it from its first reading
        const p = watch();
        p.booked(30); p.at(12, 100).wait(2);
        assert.strictEqual(p.level(), 42);
        p.at(42, 100).wait(40);
        assert.strictEqual(p.first(), null);
    }],

    /* ---------- the app ---------- */
    ['the app starts with the car and sees a fill with its screen never opened, asking the car nothing', async () => {
        assert.strictEqual(SPEC.autostart, true, 'app.json: autostart');
        await boot({ file: FILE(0.10) });
        assert.strictEqual(typeof app.background, 'function');
        gauge(14, 61000); await run(5);
        gauge(13, 61012); gauge(12, 61025); await run(12);
        assert.strictEqual(saved().watch.mark, 12, 'the level is kept as it goes down');
        const t = wall;
        gauge(43, 61025); await run(35);
        const w = saved().watch;
        assert.deepStrictEqual(w.seen.map((e) => [e.v0, e.v1, e.km]), [[12, 43, 61025]]);
        near(w.seen[0].at, t, 1000, 'when it went in');
        assert.strictEqual(saved().book.e, 0.10, 'the content is not guessed');
        assert.strictEqual(asks, 0, 'the engine unit is not asked');
        assert(!fs.existsSync(path.join(dir, 'e85.json.tmp')), 'written beside and renamed');
        assert.deepStrictEqual(warned, []);
    }],
    ['the head unit asleep while filling: the app, started again, finds the fill, and it waits through later starts', async () => {
        await boot({ file: FILE(0.10) });
        gauge(15, 61000); await run(5);
        const d = dir;
        await boot({ dir: d });                                  // the next start: the tank is fuller
        gauge(46, 61000); await run(35);
        await boot({ dir: d });
        gauge(45, 61020); await run(5);
        assert.deepStrictEqual(levels(bg.watch), [[15, 46]]);
    }],
    ['a fill seen shows on both pages and nothing is planned from the old figure; the fuel has to be picked, then it books with its own time, odometer and level before', async () => {
        await boot({ file: FILE(0.10) });
        gauge(12, 61025); await run(5);
        const t = wall;
        gauge(43, 61025); await run(35);
        // a day and 200 km later the app is opened
        gauge(25, 61230); await run(2); wall += 26 * HOUR;
        const d = dir;
        await boot({ dir: d, screen: true });
        visible = true; gauge(25, 61230); dme = 25; await run(8);
        let x = await page(0);
        assert(has(x, TO_LOG) && has(x, 'from before a fill not booked yet'), 'the Blend page says the figure is old: ' + x.join(' | '));
        assert(has(x, 'Book the last fill first') && !x.some((s) => /^Add |^then /.test(s)), 'and plans nothing from it: ' + x.join(' | '));
        x = await page(1);
        assert(has(x, 'The car saw 31.0 l go in. What was it?'), x.join(' | '));
        assert(has(x, '12.0 l  >  43.0 l'), 'the tank before and after');
        assert(has(x, 'Pick the fuel above') && !(await can('book')), 'no fuel is picked for it beforehand');
        await press('lfE85');
        x = await press('book');
        near(bg.book.e, mix(12, 0.10, 31, 0.85), 1e-9, 'mixed into the 12 l that were in it then');
        const e = bg.book.log[0];
        near(e.at, t, 1000, 'the fill\'s own time');
        assert.deepStrictEqual([e.km, e.litres, e.vAfter, e.measured, e.fuel], [61025, 31, 43, true, 'E85']);
        assert.strictEqual(bg.watch.first(), null);
        x = await page(0);
        assert(!has(x, TO_LOG) && !has(x, 'Book the last fill first'));
        assert.strictEqual(saved().watch.seen.length, 0);
    }],
    ['two fuels at one stop: the 98\'s share booked, the rest waits for the E85 (picked afresh), and the content is the pours in turn', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(10, 500); await run(5); gauge(45, 500); await run(35);
        visible = true; await page(1);
        await press('lf98'); await litres(20);
        let x = await press('book');
        assert(has(x, 'The car saw 15.0 l go in. What was it?'), x.join(' | '));
        assert(!(await can('book')), 'the 98 picked for the first is not offered for the rest');
        await press('lfE85');
        await press('book');
        near(bg.book.e, mix(30, mix(10, 0.10, 20, 0), 15, 0.85), 1e-9, 'content');
        assert.strictEqual(bg.watch.first(), null);
        assert.deepStrictEqual(bg.book.log.map((q) => [q.fuel, q.litres, q.vAfter]), [['E85', 15, 45], ['98', 20, 30]]);
    }],
    ['two fills made with the app closed are booked in order, each into what the tank held then', async () => {
        await boot({ file: FILE(0.10) });
        gauge(10, 100); await run(5); gauge(40, 100); await run(35);          // 30 l
        gauge(30, 220); gauge(20, 340); gauge(14, 420); await run(12);
        gauge(50, 420); await run(35);                                        // 36 l
        gauge(44, 500); await run(5);
        const d = dir;
        await boot({ dir: d, screen: true });
        visible = true; gauge(44, 500);
        let x = await page(1);
        assert(has(x, 'the oldest of 2 fills to book'), x.join(' | '));
        await press('lfE85'); await press('book');
        x = await press('lf98');
        assert(has(x, 'The car saw 36.0 l go in. What was it?'));
        await press('book');
        near(bg.book.e, mix(14, mix(10, 0.10, 30, 0.85), 36, 0), 1e-9, 'content');
        assert.strictEqual(bg.watch.first(), null);
    }],
    ['Not a fill drops it; nothing is booked', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(30, 100); await run(5); gauge(34, 100); await run(35);
        visible = true;
        let x = await page(1);
        assert(has(x, 'The car saw 4.0 l go in'));
        x = await press('nofill', true);
        assert(has(x, 'What are you filling with?'));
        assert.strictEqual(bg.book.e, 0.10); assert.strictEqual(bg.book.log.length, 0); assert.strictEqual(saved().watch.seen.length, 0);
    }],
    ['a fill at the pump is not planned from a content that is from before a fill not booked', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(10, 100); await run(5); gauge(40, 100); await run(35);
        visible = true; await page(0);
        const x = await press('ftop');
        assert(has(x, 'Book the fill the car saw first') && has(x, 'The car saw 30.0 l go in'), x.join(' | '));
        assert.strictEqual(bg.book.fill, null);
        assert(!(await can('tstart')), 'nor a measured fill');
    }],
    ['the same in the first half minute after a start, before the rise counts as a fill: nothing is planned, and it can be booked at once', async () => {
        await boot({ file: FILE(0.10) });
        gauge(12, 61025); await run(5);
        const d = dir;
        await boot({ dir: d, screen: true });                    // filled with the head unit asleep
        gauge(42, 61025); await run(8);                          // the app opened 8 s after the first reading
        visible = true;
        let x = await page(0);
        assert.strictEqual(bg.watch.first(), null, 'not a fill yet');
        assert(has(x, TO_LOG) && has(x, 'from before a fill not booked yet') && has(x, 'Book the last fill first') && !x.some((s) => /^Add /.test(s)), x.join(' | '));
        x = await press('ftop');
        assert.strictEqual(bg.book.fill, null);
        assert(has(x, 'The tank is up 30.0 l. What went in?'), x.join(' | '));
        assert(!(await can('book')) && !(await can('tstart')), 'the fuel has to be picked; no measured fill on top');
        await press('lf98');
        x = await draw();
        assert(has(x, 'Book 30.0 l of 98, tank then E2.9'), x.join(' | '));
        await press('book');
        near(bg.book.e, mix(12, 0.10, 30, 0), 1e-9, 'into the 12 l that were in it');
        await run(40);
        assert.strictEqual(bg.watch.first(), null, 'and it is not asked about again');
        x = await page(0);
        assert(!has(x, TO_LOG) && !has(x, 'Book the last fill first') && has(x, '42.0 l of 59 l'), 'planned again, from the tank as booked: ' + x.join(' | '));
    }],
    ['the guided fill, the ignition off: each pour is in the level at once, booked once, and the gauge catching up is no fill to log', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); await run(20);                           // parked at the pump: the gauge's last reading
        visible = true; dme = null;
        let x = await page(0);
        assert(has(x, '12.0 l of 59 l') && !has(x, DEMO), 'the level shown is the gauge\'s last: ' + x.join(' | '));
        await press('f98');
        assert(bg.book.fill && bg.watch.held);
        await press('done');
        const first = bg.book.log[0].litres;
        near(bg.watch.level(), 12 + first, 1e-6, 'the 98 is in the level');
        await page(1);
        assert(!(await can('undo')), 'no Undo in the middle of a fill');
        await page(0);
        await press('done');
        assert.strictEqual(bg.book.fill, null); assert.strictEqual(bg.watch.held, false);
        near(bg.book.e, 0.30, 0.001, 'on target (the pump\'s figures are to 0.1 l)');
        const poured = bg.book.log[0].litres + bg.book.log[1].litres;
        near(poured, 47, 0.11, 'a full tank');
        near(bg.watch.level(), 12 + poured, 1e-6, 'still to show on the gauge');
        x = await page(0);
        assert(has(x, (12 + poured).toFixed(1) + ' l of 59 l') && has(x, 'as booked; the car still reads 12 l'), x.join(' | '));
        await run(30);
        assert(bg.maxSeen < 20, 'the tank size is not judged by a level booked (' + bg.maxSeen + ')');
        // the engine starts: the gauge climbs to the full tank
        dme = 30; gauge(30, 800); await run(10);
        dme = 58; gauge(58, 800); await run(40);
        assert.strictEqual(bg.watch.first(), null); assert.strictEqual(bg.watch.level(), null);
        x = await page(0);
        assert(!has(x, TO_LOG));
        assert.strictEqual(bg.book.log.length, 2);
    }],
    ['cancelled after the first fuel: that pour stays booked, and what else the gauge shows is a fill to book', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); await run(20);
        visible = true; await page(0);
        await press('f98'); await press('done');
        const first = bg.book.log[0].litres;
        await press('cancel');
        assert.strictEqual(bg.book.fill, null); assert.strictEqual(bg.watch.held, false);
        gauge(58, 800); await run(40);                           // the E85 went in all the same
        near(bg.watch.first().v0, 12 + first, 1e-6, 'from where the 98 left it');
        assert.strictEqual(bg.watch.first().v1, 58);
        const x = await page(1);
        assert(has(x, 'on top of what you booked at that stop'), x.join(' | '));
    }],
    ['two fuels by hand with the ignition off: the second is mixed into what the first left, the level and the plan go by both, and the gauge shows no fill', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); await run(20);
        visible = true; dme = null; await page(1);
        await press('lfE85'); await litres(15);
        let x = await draw();
        assert(has(x, 'tank then E' + (Math.round(mix(12, 0.10, 15, 0.85) * 1000) / 10)), 'the figure offered: ' + x.join(' | '));
        await press('book');
        await press('lf98'); await litres(20); await press('book');
        const e = mix(27, mix(12, 0.10, 15, 0.85), 20, 0);
        near(bg.book.e, e, 1e-9, 'content');
        assert.deepStrictEqual(bg.book.log.map((q) => [q.fuel, q.litres, q.vAfter]), [['98', 20, 47], ['E85', 15, 27]]);
        x = await page(0);
        assert(has(x, '47.0 l of 59 l') && has(x, 'as booked; the car still reads 12 l'), x.join(' | '));
        assert(has(x, plan(47, e)) && (plan(12, e) === plan(47, e) || !has(x, plan(12, e))), 'planned from 47 l: ' + x.join(' | '));
        gauge(47, 800); await run(40);
        assert.strictEqual(bg.watch.first(), null);
        x = await page(0);
        assert(!has(x, TO_LOG) && has(x, '47.0 l of 59 l') && !has(x, 'as booked'), x.join(' | '));
    }],
    ['the pump\'s litres by hand, the car on and its reading not caught up: mixed into what was in the tank, not into an empty one', async () => {
        await boot({ file: FILE(0.30), screen: true });
        gauge(20, 800); visible = true; dme = 20; await run(8);
        await page(1);
        await press('lf98'); await litres(30);
        const x = await draw();
        assert(has(x, 'Book 30.0 l of 98, tank then E12'), x.join(' | '));
        await press('book');
        near(bg.book.e, mix(20, 0.30, 30, 0), 1e-9, 'content');
        dme = 50; gauge(50, 800); await run(40);
        assert.strictEqual(bg.watch.first(), null);
    }],
    ['a measured fill books by itself and leaves nothing to log', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); visible = true; dme = 12; await run(8);
        await page(1); await press('lfE85'); await press('tstart');
        assert(bg.book.track && bg.watch.held);
        dme = 32; gauge(32, 800); await run(4);
        await press('tdone'); await run(35);
        assert.strictEqual(bg.book.track, null);
        near(bg.book.e, mix(12, 0.10, 20, 0.85), 1e-9, 'content');
        await run(40);
        assert.strictEqual(bg.watch.first(), null);
        assert.strictEqual(bg.book.log.length, 1);
    }],
    ['Undo last: a seen fill waits again; a guided fill taken back leaves the right fill to book; a content set by hand cleared the waiting fills, and Undo brings them back', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); await run(5); gauge(42, 800); await run(35);
        visible = true; await page(1);
        await press('lf98'); await press('book');
        near(bg.book.e, mix(12, 0.10, 30, 0), 1e-9, 'booked as 98');
        let x = await press('undo', true);
        assert.strictEqual(bg.book.e, 0.10);
        assert(has(x, 'The car saw 30.0 l go in') && !(await can('book')), 'it waits again, the fuel to be picked again: ' + x.join(' | '));
        await press('lfE85'); await press('book');
        near(bg.book.e, mix(12, 0.10, 30, 0.85), 1e-9, 'booked right the second time');
        // Correct with a fill waiting
        gauge(20, 1000); await run(12); gauge(50, 1000); await run(35);
        assert(bg.watch.first());
        await page(0); await press('fix'); await press('fxsave');
        assert.strictEqual(bg.watch.first(), null, 'the figure set is of the tank as it is');
        await page(1); await press('undo', true);
        assert.deepStrictEqual(levels(bg.watch), [[20, 50]]);
        // a guided fill at the pump, the ignition off; the E85 pour taken back before the car has shown anything
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); await run(20);
        visible = true; await page(0);
        await press('f98'); await press('done'); await press('done');
        const l98 = bg.book.log[1].litres;
        await page(1); await press('undo', true);
        near(bg.watch.level(), 12 + l98, 1e-6, 'the 98 is still booked and expected');
        gauge(59, 800); await run(40);
        assert.deepStrictEqual(levels(bg.watch), [[Math.round((12 + l98) * 10) / 10, 59]], 'the rest of what went in is to book, not all of it');
    }],
    ['Correct with fuel booked that the car has not shown: the gauge catching up is still no fill', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); await run(20);
        visible = true; await page(0);
        await press('f98'); await press('done'); await press('done');
        await press('fix'); await press('fx1'); await press('fxsave');          // a percent down
        near(bg.book.e, 0.29, 0.006, 'set');
        gauge(59, 800); await run(40);
        assert.strictEqual(bg.watch.first(), null);
    }],
    ['the engine unit is asked only while the screen shows, or a fill is being made in the app', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(30, 100); dme = 30; await run(60);
        assert.strictEqual(asks, 0, 'screen closed');
        visible = true; await run(20);
        const shown = asks;
        assert(shown >= 8, 'screen shown: every 2 s (' + shown + ')');
        visible = false; await run(60);
        assert.strictEqual(asks, shown, 'closed again');
        visible = true; await page(1); await press('tstart'); visible = false;
        await run(20);
        assert(asks > shown + 5, 'a measured fill under way');
    }],
    ['a fill started in the app and left open is closed once the car has driven on: what it booked stays, the rest is a fill to book', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); await run(20);
        visible = true; await page(0);
        await press('f98'); await press('done');                 // the 98 booked, Done never pressed for the E85
        const first = bg.book.log[0].litres;
        visible = false;
        gauge(59, 800); await run(60);
        assert(bg.book.fill, 'still open at the pump'); assert.strictEqual(bg.watch.first(), null);
        gauge(59, 801); await run(5);
        assert(bg.book.fill, 'and a km on');
        gauge(59, 803); await run(3);
        assert.strictEqual(bg.book.fill, null, 'driven on: closed');
        visible = true;
        const x = await draw();
        assert(has(x, 'The fill left open was closed'), x.join(' | '));
        await run(40);
        gauge(58, 830); gauge(47, 950); await run(40);           // (and 150 km later nothing of it is lost)
        near(bg.watch.first().v0, 12 + first, 1e-6, 'the rest, from where the 98 left it');
        assert.strictEqual(bg.watch.first().v1, 59);
        assert.strictEqual(saved().book.fill, null);
        // a measured fill started and never finished: the same
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); visible = true; dme = 12; await run(8);
        await page(1); await press('tstart'); visible = false;
        dme = 42; gauge(42, 800); await run(20); gauge(42, 803); await run(40);
        assert.strictEqual(bg.book.track, null);
        assert.deepStrictEqual(levels(bg.watch), [[12, 42]]);
        assert.strictEqual(bg.book.e, 0.10);
    }],
    ['a fill left open is closed after 3 hours, too', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); await run(20);
        visible = true; await page(0);
        await press('f98'); await press('done');
        const first = bg.book.log[0].litres;
        visible = false;
        gauge(58, 800); await run(60);
        assert(bg.book.fill, 'still open');
        wall += 3 * HOUR; await run(40);
        assert.strictEqual(bg.book.fill, null);
        near(bg.watch.first().v0, 12 + first, 1e-6, 'the rest, from where the 98 left it');
    }],
    ['on a car the demo never shows by itself, with nothing fresh from it or a cluster that says 0 l; with no car at all it does', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(30, 100); await run(120);
        visible = true; dme = null;
        let x = await page(0);
        assert(!has(x, DEMO) && has(x, '30.0 l of 59 l') && has(x, 'gauge 30 l'), x.join(' | '));
        // the next start: the cluster says 0 l (it has not read its sender), the engine unit nothing
        const d = dir;
        await boot({ dir: d, screen: true });
        gauge(0, 100); visible = true; await run(30);
        x = await page(0);
        assert(!has(x, DEMO) && has(x, 'no tank reading') && !has(x, '0.0 l of'), x.join(' | '));
        assert.strictEqual(bg.watch.mark, 30);
        assert(!(await can('ftop')) && !(await can('f98')), 'nothing is planned from no level');
        await boot({ file: FILE(0.10), screen: true });
        visible = true; await run(10);
        x = await page(0);
        assert(has(x, DEMO), 'no car: ' + x.join(' | '));
        assert.strictEqual(saved().book.e, 0.10, 'the demo books nothing real');
    }],
    ['the file of 1.3 is read: the book kept, the mark where the open app last saw the tank; nothing to pump leaves no fill open', async () => {
        const log = [{ at: 1, fuel: 'E85', litres: 10, vAfter: 40, eBefore: 0, knownBefore: true, eAfter: 0.2125 }];
        const fill = { kind: 'top', order: [], n: 0, v: 40, target: 0.2, fuels: { E85: 0.85, 98: 0, E10: 0.1 }, cap: 59, poured: [], plan: 0 };
        await boot({ file: { book: { e: 0.2125, known: true, log, fill }, lastV: 33, setup: true, prices: { E85: 1.5 }, maxSeen: 58 }, screen: true });
        assert.strictEqual(bg.book.e, 0.2125); assert.strictEqual(bg.book.log.length, 1); assert.strictEqual(bg.watch.mark, 33);
        assert.strictEqual(bg.book.fill, null, 'the empty fill 1.3 left is none');
        assert.deepStrictEqual([bg.prices.E85, bg.maxSeen, bg.setup], [1.5, 58, true]);
        // on target: Top up says so and leaves nothing open (Correct and Start filling stay usable)
        gauge(33, 100); visible = true; S.target = 20; bg.book.e = 0.20; await run(2);
        const x = await press('ftop');
        assert(has(x, 'Nothing to add: on target'), x.join(' | '));
        assert.strictEqual(bg.book.fill, null);
        assert(await can('fix'), 'Correct');
    }],
    ['a file cut short or damaged never stops the app: it is kept aside, the copy of the start before is used and the figure marked as not sure', async () => {
        // cut short, no copy: a first start, the file kept
        let d = tmp();
        fs.writeFileSync(path.join(d, 'e85.json'), '{"book":{"e":0.2');
        await boot({ dir: d, screen: true });
        assert.strictEqual(bg.book.e, 0); assert.strictEqual(bg.setup, false);
        assert(fs.existsSync(path.join(d, 'e85.bad.json')), 'kept aside');
        assert(warned.some((m) => /cannot be read/.test(m)));
        // a good start leaves a copy; the file emptied later (a power cut): the copy, and the figure assumed
        d = tmp();
        fs.writeFileSync(path.join(d, 'e85.json'), JSON.stringify(FILE(0.25, { watch: { mark: 30, markKm: 100 } })));
        await boot({ dir: d });
        assert(fs.existsSync(path.join(d, 'e85.json.bak')));
        fs.writeFileSync(path.join(d, 'e85.json'), '');
        await boot({ dir: d, screen: true });
        assert.strictEqual(bg.book.e, 0.25); assert.strictEqual(bg.book.known, false); assert.strictEqual(bg.watch.mark, 30); assert.strictEqual(bg.setup, true);
        gauge(30, 100); visible = true; await run(2);
        let x = await page(0);
        assert(has(x, 'assumed: log a fill, or press Correct'), x.join(' | '));
        // every part of the wrong shape: read, drawn, ticked and saved without a throw
        await boot({ file: { book: { e: 0.2, known: true, log: [null, { at: 1 }, 5, { at: 2, reset: true, eAfter: 0.2 }], fill: {}, track: 7 }, watch: 'x', setup: true, prices: 3, maxSeen: 'a' }, screen: true });
        assert.strictEqual(bg.book.fill, null); assert.strictEqual(bg.book.track, null); assert.strictEqual(bg.book.log.length, 1);
        gauge(30, 100); visible = true; await run(3);
        x = await page(0);
        assert(has(x, '30.0 l of 59 l'), x.join(' | '));
        await page(1);
        gauge(40, 100); await run(40);
        assert.deepStrictEqual(levels(bg.watch), [[30, 40]]);
        assert(!warned.some((m) => /tick/.test(m)), warned.join(' | '));
        // a fill whose pours are not a list, as only a damaged file has it: left out, nothing thrown each second
        await boot({ file: { book: { e: 0.2, known: true, log: [], fill: { kind: 'full', order: ['98', 'E85'], n: 0, v: 12, target: 0.3, fuels: { E85: 0.85, 98: 0 }, cap: 59, plan: 20, poured: 'x' } }, setup: true } });
        assert.strictEqual(bg.book.fill, null);
        gauge(30, 100); await run(5);
        assert.deepStrictEqual(warned, []);
    }],
    /* ---------- found by the second review ---------- */
    ['watch: with no odometer, fuel booked that the gauge never shows is given up after a quarter of an hour of running; the next fill is seen', () => {
        const w = watch({ mark: 12 });
        w.at(12); w.booked(47);
        w.at(57).wait(600);
        assert.strictEqual(w.level(), 59, 'waited for');
        w.wait(400);
        assert.strictEqual(w.level(), null); assert.strictEqual(w.mark, 57); assert.strictEqual(w.first(), null);
        w.at(22).wait(12).at(57).wait(31);
        assert.deepStrictEqual(levels(w), [[22, 57]]);
    }],
    ['watch: two fuels of one seen fill, both taken back: one fill again, not two', () => {
        const w = watch({ mark: 10, markKm: 500 });
        w.at(45, 500).wait(31);
        const a = w.take(20), b = w.take(15);
        assert.strictEqual(w.first(), null);
        w.restore({ at: b.at, km: b.km, litres: 15, vAfter: b.vAfter, sv1: b.v1, spart: b.part });
        assert.deepStrictEqual(levels(w), [[30, 45]]);
        w.restore({ at: a.at, km: a.km, litres: 20, vAfter: a.vAfter, sv1: a.v1, spart: a.part });
        assert.deepStrictEqual(levels(w), [[10, 45]]); assert.strictEqual(w.first().part, undefined);
    }],
    ['watch: the content set by hand with the ignition off: the rise the gauge shows at that stop afterwards is asked about, marked; elsewhere it is not marked', () => {
        const w = watch({ mark: 12, markKm: 700 });
        w.at(12, 700).wait(2);
        w.reset(w.t());
        w.at(43, 700).wait(31);
        assert.deepStrictEqual(levels(w), [[12, 43]]); assert.strictEqual(w.first().set, true);
        const x = watch({ mark: 12, markKm: 700 });
        x.at(12, 700); x.reset(x.t());
        x.at(11, 760).wait(12).at(40, 760).wait(31);
        assert.deepStrictEqual(levels(x), [[11, 40]]); assert.strictEqual(x.first().set, undefined);
    }],
    ['watch: a gauge that read low and then comes up past where it stood: the way back is kept as doubtful, the fuel on top as a fill; a short low reading is nothing', () => {
        const w = watch({ mark: 52, markKm: 100 });
        w.at(36, 100).wait(60).at(59, 100).wait(31);
        assert.deepStrictEqual(levels(w), [[36, 52], [52, 59]]);
        assert.strictEqual(w.seen[0].doubt, true); assert.strictEqual(w.seen[1].doubt, undefined);
        const v = watch({ mark: 52, markKm: 100 });
        v.at(36, 100).wait(5).at(52, 100).wait(60);
        assert.strictEqual(v.first(), null); assert.strictEqual(v.mark, 52); assert.strictEqual(v.fell, null);
    }],
    ['watch: the pump\'s figure under the car\'s by less than another fuel: said (over), the level is what was booked, and fuel booked by hand next adds to that', () => {
        const w = watch({ mark: 12, markKm: 100 });
        w.at(56, 100).wait(31);
        const k = w.take(40.5);
        near(k.over, 3.5, 1e-9, 'left out');
        assert.strictEqual(w.first(), null); assert.strictEqual(w.mark, 52.5); assert.strictEqual(w.rising(), 0);
        w.wait(60);
        assert.strictEqual(w.first(), null);
        w.booked(3.5);
        assert.strictEqual(w.mark, 56); assert.strictEqual(w.level(), null);
        w.wait(60);
        assert.strictEqual(w.first(), null);
    }],
    ['watch: the gauge a little over what was booked: no fill at the stop, and none made of it later on the road', () => {
        const y = watch({ mark: 12, markKm: 700 });
        y.at(12, 700); y.booked(45);
        y.at(61, 700).wait(60);
        assert.strictEqual(y.first(), null);
        y.at(61, 712).wait(60);
        assert.strictEqual(y.first(), null); assert.strictEqual(y.mark, 61, 'the gauge is the level again');
        y.at(60, 725).wait(12);
        assert.strictEqual(y.mark, 60); assert.strictEqual(y.first(), null);
    }],
    ['watch: more litres than a fill the car has driven on from can have been is flagged as another fill\'s figure', () => {
        const w = watch({ mark: 10, markKm: 100 });
        w.at(40, 100).wait(31);
        assert.strictEqual(w.over(36, 101, w.t()), false, 'still at that stop: the gauge may be short');
        w.at(38, 160).wait(12);
        assert.strictEqual(w.over(36, 160, w.t()), true);
        assert.strictEqual(w.over(33, 160, w.t()), false);
        assert.strictEqual(w.over(20, 160, w.t()), false);
    }],
    ['an old fill waits and today\'s bigger figure is entered for it: the page says so and asks twice before it books', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(10, 100); await run(5); gauge(40, 100); await run(35); gauge(38, 160); await run(12);
        visible = true; await page(1);
        await press('lfE85'); await litres(36);
        const x = await draw();
        assert(has(x, 'more than the car saw: is it this fill?'), x.join(' | '));
        await press('book');
        assert.strictEqual(bg.book.log.length, 0, 'asked first');
        await press('book');
        assert.strictEqual(bg.book.log.length, 1);
    }],
    ['the pump\'s figure a few litres under what the car saw: booked, and the page says what was left out', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 100); await run(5); gauge(56, 100); await run(35);
        visible = true; await page(1);
        await press('lf98'); await litres(40.5);
        const x = await press('book');
        assert(has(x, '3.5 l more on the gauge left out'), x.join(' | '));
        assert.strictEqual(bg.watch.first(), null);
        await run(60);
        assert.strictEqual(bg.watch.first(), null);
    }],
    ['a measured fill waits for a level that is still climbing, and books the whole fill', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(12, 800); visible = true; dme = 12; await run(8);
        await page(1); await press('lf98'); await press('tstart');
        dme = 20; gauge(20, 800); await run(4);
        await press('tdone');
        for (let v = 21; v <= 43; v++) { dme = v; gauge(v, 800); await run(3); assert(bg.book.track, 'not booked at ' + v + ' l'); }
        await run(40);
        assert.strictEqual(bg.book.track, null);
        assert.strictEqual(bg.book.log[0].litres, 31);
        await run(40);
        assert.strictEqual(bg.watch.first(), null);
    }],
    ['the head unit\'s clock set back an hour: the pages still draw, with no reading rather than a wrong one, and the car is asked again', async () => {
        await boot({ file: FILE(0.10), screen: true });
        gauge(30, 100); visible = true; dme = 30; await run(10);
        let x = await page(0);
        assert(has(x, '30.0 l of 59 l'));
        wall -= HOUR; timers.forEach((t) => { t.next = wall + t.ms; });
        x = await draw();
        assert(!x.some((q) => /undefined|NaN/.test(q)), x.join(' | '));
        x = await page(1);
        assert(!x.some((q) => /undefined|NaN/.test(q)), x.join(' | '));
        const before = asks;
        dme = 31; await run(10);
        assert(asks > before, 'asked again');
        x = await page(0);
        assert(has(x, '31.0 l of 59 l'), x.join(' | '));
        await press('ftop');
        assert(bg.book.fill && isFinite(bg.book.fill.v), 'a fill starts from a real level');
        assert.deepStrictEqual(warned, []);
    }],
    ['safe mode (no background from the kit): the app starts its own and works', async () => {
        await boot({ file: FILE(0.10), screen: true, safe: true });
        gauge(30, 100); visible = true; await run(2);
        const x = await page(0);
        assert(has(x, '30.0 l of 59 l'), x.join(' | '));
    }],
    ['a frame only when there is something new: a page that stands is not drawn again; a reading, a press and a message show in the very next frame', async () => {
        await boot({ screen: true, file: FILE(0.2) }); visible = true;
        await run(3);
        // (draw() gives back the texts of the last frame DRAWN: the same list again means the loop drew nothing)
        const frames = async (n) => { let drawn = 0, was = await draw(); for (let i = 0; i < n; i++) { wall += 16; const t = await draw(); if (t !== was) { drawn++; was = t; } } return drawn; };
        const still = await frames(300);
        assert(still <= 3, 'a standing page: ' + still + ' frames drawn of 300');
        // the car's first reading: there in the next frame after the app has it
        gauge(31, 23817); dme = 31.2; await run(3);
        const t1 = await draw(); assert(has(t1, '31.2 l'), 'the level: ' + t1.join(' | '));
        assert((await frames(100)) <= 2, 'and it stands again');
        // a press draws at once, and the pressed button is lit for a moment: drawn meanwhile
        const t2 = await press('tdn');
        assert(has(t2, '25'), 'the target a step down: ' + t2.join(' | '));
        assert((await frames(30)) >= 15, 'lit: drawn meanwhile');
        await new Promise((r) => setTimeout(r, 650));
        await draw();
        assert((await frames(100)) <= 3, 'and it stands again');
        // the other tab, standing
        await page(1);
        assert((await frames(300)) <= 3, 'Refuels stands');
    }],
];

(async () => {
    let failed = 0;
    for (const [name, fn] of checks) {
        try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.error('FAIL ' + name + '\n     ' + (e && e.stack || e).split('\n').slice(0, 4).join('\n     ')); }
    }
    if (failed) { console.error(failed + ' of ' + checks.length + ' failed'); process.exit(1); }
    console.log('E85 Blend background checks passed (' + checks.length + ').');
    process.exit(0);
})();
