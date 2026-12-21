'use strict';

// Warm-Up against a stubbed car (kit/car) and the head unit's clock jumping after start-up: the heat
// model counts a step back of the clock as no time and never leaps, every tab draws, the gearbox oil,
// drives and Ready? work as upstream's, and the cluster icon's brief mode keeps to its time. No SDK or vehicle needed:
//   node kit/tools/test_warmup.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', '..'), KIT = path.join(ROOT, 'kit', 'runtime');
const MAIN = path.join(ROOT, 'apps', 'warmup', 'main.js');
const SPEC = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'warmup', 'app.json'), 'utf8'));
const { Recorder } = require(path.join(KIT, 'record'));        // what the kit draws into (display.js)
const themes = require(path.join(KIT, 'themes'));

process.env.MGU_SLOTLAB_DIR = path.join(ROOT, 'no-such-lab');
process.env.MGU_SLOTLAB_LOG = path.join(ROOT, 'no-such-log');

// the steady clock (process.hrtime) and the head unit's wall clock, moved by hand
let mono = 5000, wall = Date.UTC(2026, 9, 1, 8);
process.hrtime = () => [Math.floor(mono / 1000), (mono % 1000) * 1e6];
Date.now = () => wall;

let app = null, car = null, badges = [];
class FakeCar {
    constructor() { car = this; this.d = {}; }
    onSample(fn) { this.fn = fn; }
    data() { return this.d; }
    setRedline() {}   // the demo drive's rpm (engine.js profile)
}
// the gearbox oil (gearbox.js): set by hand here (gearC = null: the car has none); gearbox.js is tested on its own below
let gearC = null;
class FakeGearbox { start() { return this; } temp() { return gearC; } source() { return gearC === null ? null : 'EGS'; } }
class FakeBadge {
    constructor() { this.state = 'off'; this.card = false; this.log = []; badges.push(this); }
    setState(s) { if (s !== this.state) { this.state = s; this.log.push(s); } }
    setTestCard(on) { this.card = on; }
    setGeometry() {}
    close() { this.closed = true; }
}
// cluster-render's status, as its 'status' op answers: what the Cluster page reads
let crStatus = '';
class FakeCR {
    constructor() { this.fns = {}; }
    on(ev, fn) { this.fns[ev] = fn; return this; }
    connect() { return this; }
    status() { if (this.fns.status) this.fns.status(crStatus); return true; }
}
const stubs = { './kit/mgu': { run(a) { app = a; } }, './kit/car': FakeCar, './gearbox': { Gearbox: FakeGearbox }, './cluster_badge': { ClusterBadge: FakeBadge }, './kit/cluster_render': { ClusterRender: FakeCR } };
const load = Module._load;
Module._load = function (req, parent, isMain) {
    if (stubs[req]) return stubs[req];
    if (req.startsWith('./kit/')) return load.call(this, path.join(KIT, req.slice(6)), parent, isMain);
    return load.call(this, req, parent, isMain);
};

/** A fresh Warm-Up (a new process); render() draws a frame and returns its texts in order. */
let render = null, tab = null, widgetDraw = null, clicks = {}, S = null, visible = null, extra = {}, changed = [];
/** A setting changed from the settings screen: the app hears about it. */
const setting = (k, v) => { S[k] = v; changed.forEach((fn) => fn(k, v)); };
const cells = {};
async function start(saved) {
    delete require.cache[MAIN];
    require(MAIN);
    S = {}; clicks = {}; badges = []; changed = [];
    SPEC.settings.forEach((s) => { S[s.key] = s.default; });
    Object.assign(S, saved || {});
    let texts = [], frame = null;
    await app.start({
        ui: { image: async () => {}, isVisible: () => true, onVisible: (fn) => { visible = fn; }, onClick: (b, fn) => { clicks[b] = fn; } }, signals: extra.signals, settings: { get: (k) => S[k], set: (k, v) => { S[k] = v; }, onChange(fn) { changed.push(fn); } }, onTab: (fn) => { tab = fn; }, hideButton() {}, spec: SPEC,
        widget: { loop: (fps, fn) => { widgetDraw = fn; }, onChange() {}, set: (id, k, v) => { cells[k] = v; } }, log: { info() {}, warn() {} },
        dataDir: fs.mkdtempSync(path.join(require('os').tmpdir(), 'warmup-')),   // engine.js keeps its profile here
        theme: () => themes.theme('m_tricolour'), loop: (name, fps, fn) => { frame = fn; },
        canvas: (w, h) => {
            const cv = new Recorder(w, h), text = cv.text.bind(cv);
            texts = [];
            cv.text = (str, ...a) => { texts.push(String(str)); return text(str, ...a); };
            return cv;
        },
    });
    render = async () => { await frame(); return texts; };
}
/** s seconds of samples 100 ms apart, both clocks running */
function drive(d, s) {
    for (let i = 0; i < s * 10; i++) { mono += 100; wall += 100; car.d = d; car.fn(d, wall); }
}
const HARD = { rpm: 5500, torque: 390, oil: 120, coolant: 105, speed: 130, ambient: 30 };      // flat out on a hot day: the bearing soak well over 180 C
const GENTLE = { rpm: 1500, torque: 40, oil: 100, coolant: 95, speed: 50, ambient: 20 };
const IDLE = { rpm: 750, torque: 20, oil: 100, coolant: 95, speed: 0, ambient: 20 };
const COLD = { rpm: 750, torque: 20, oil: 40, coolant: 40, speed: 0, ambient: 20 };
const HOT = { rpm: 3000, torque: 150, oil: 115, coolant: 100, speed: 100, ambient: 20 };
const has = (t, s) => t.indexOf(s) >= 0;
// The DME's other readings (dme_exhaust.js: the pump, the flaps ...), said by hand: says({ pump: 60 }) is a
// reading taken now. Only inside withDme(); every other check runs the real reader, which has no car to ask.
let dmeFake = null;
class FakeDme {
    constructor() { this.state = 'reading'; }
    tick() {}
    fresh() { return { cat: null, after: null }; }
    extra() { return Object.assign({}, dmeFake ? dmeFake.x : {}); }      // (an app left over from a withDme() block may still tick)
    times() { return Object.assign({ pump: null }, dmeFake ? dmeFake.at : {}); }
    answers() { return {}; }
}
async function withDme(fn) {
    stubs['./dme_exhaust'] = { DmeExhaust: FakeDme }; dmeFake = { x: {}, at: {} };
    try { await fn(); } finally { delete stubs['./dme_exhaust']; dmeFake = null; }
}
const says = (x) => { Object.assign(dmeFake.x, x); Object.keys(x).forEach((k) => { dmeFake.at[k] = mono; }); };
/** n seconds in which the car sends nothing (parked, engine off): only frames, a second apart */
async function quietFor(n, each) { for (let i = 0; i < n; i++) { mono += 1000; wall += 1000; if (each) each(i); await render(); } }
const STOPPED = Object.assign({}, HARD, { rpm: 0, torque: 0, speed: 0 });
const after = (t, label) => { const i = t.indexOf(label); return i < 0 ? null : parseFloat(t[i + 1]); };
const checks = [
    ['a long hard run asks for a cool-down, and the bearing soak says why', async () => {
        await start();
        assert(!has(await render(), 'Turbo cool-down'), 'cool-down before driving');
        drive(HARD, 300);
        const t = await render();
        assert(has(t, 'Turbo cool-down'), 'after 5 hard minutes: ' + t.join(' | '));
        assert(has(t, 'If you switch off now'), t.join(' | '));
    }],
    ['a short pull from a cruise does not', async () => {
        await start();
        drive(GENTLE, 600);
        drive(HARD, 10);
        assert(!has(await render(), 'Turbo cool-down'));
    }],
    ['counting on the electric pump is a choice, and a hard run still asks for a cool-down with it', async () => {
        // the pump runs on, but the oil has stopped: a cool-down is still due, and is said while still driving
        const soakAfter = async (saved) => {
            await start(saved);
            drive(HARD, 300);
            const t = await render(), m = t.map((x) => /bearing soaks to (\d+)/.exec(x)).find(Boolean);
            assert(has(t, 'Turbo cool-down'), JSON.stringify(saved) + ' after 5 hard minutes, still at 130 km/h: ' + t.join(' | '));
            return m ? Number(m[1]) : null;
        };
        const worst = await soakAfter(), counted = await soakAfter({ turboPump: 'count' });
        assert(worst !== null && counted !== null && counted < worst - 10, 'the pump should lower the soak figure: ' + counted + ' against ' + worst);
        drive(Object.assign({}, IDLE, { oil: 118, coolant: 103 }), 3);
        assert(has(await render(), 'Turbo cool-down'), 'stopped straight after 5 hard minutes');
        drive(Object.assign({}, IDLE, { oil: 118, coolant: 103 }), 150);
        assert(!has(await render(), 'Turbo cool-down'), 'idling should clear it');
    }],
    ['parked with the engine off the car sends nothing: a clock carries the model and the pump\'s state on', async () => withDme(async () => {
        await start();
        drive(HARD, 300);
        says({ pump: 60, afterRun: 200 });                 // read while still running
        drive(STOPPED, 1);                                 // the stop; then the car goes quiet
        let t = await render();
        assert(has(t, 'Switched off') && !has(t, 'Pump on') && !t.some((x) => /running on/.test(x)), 'a reading from before the stop was taken for the pump running on: ' + t.join(' | '));
        await quietFor(5, () => says({ pump: 60 }));
        t = await render();
        assert(has(t, 'Pump on') && has(t, 'engine off: the pump is cooling it') && t.some((x) => /^Turbo pump running on/.test(x)), t.join(' | '));
        await clicks.BTN_PAGE();                           // the Turbo page
        t = await render();
        const h0 = parseFloat(t[0]), p0 = after(t, 'Bearing will peak at');
        assert(has(t, 'Engine off - pump cooling') && has(t, 'the pump is cooling it'), t.join(' | '));
        await quietFor(120, () => says({ pump: 60 }));
        t = await render();
        assert(parseFloat(t[0]) < h0 - 40, 'two minutes with no sample and the housing has not cooled: ' + h0 + ' -> ' + t[0]);
        assert(has(t, 'Engine off - pump cooling'), 'the pump still reported running: ' + t.join(' | '));
        await quietFor(10, () => says({ pump: 0 }));       // the pump stops
        t = await render();
        assert(has(t, 'Engine off - soaking') && has(t, 'Pump stopped') && has(t, 'pump not running'), t.join(' | '));
        assert(after(t, 'Bearing will peak at') > p0 + 5, 'the pump stopped early and the peak did not rise: ' + p0 + ' -> ' + after(t, 'Bearing will peak at'));
        dmeFake.x = {};                                    // the reader goes silent; ten more minutes of nothing
        await quietFor(600);
        t = await render();
        assert(!t.some((x) => /^Pump/.test(x)) && has(t, 'Engine off - soaking'), 'the pump\'s old state is still shown: ' + t.join(' | '));
        assert(parseFloat(t[0]) < h0 - 200, 'twelve minutes parked: ' + h0 + ' -> ' + t[0]);
    })],
    ['the pump is counted only as far as it is known: seen stopped or faulty counts for nothing, whatever the setting', async () => withDme(async () => {
        /** the Turbo page 6 s after a stop from 5 hard minutes, with what the DME says after the stop */
        const stopWith = async (saved, x) => {
            await start(saved);
            drive(HARD, 300);
            says({ pump: 60 });                            // (running: says nothing about after the stop)
            drive(STOPPED, 1);
            await quietFor(5, () => { if (x) says(x); else dmeFake.x = {}; });
            await clicks.BTN_PAGE();
            return render();
        };
        const worst = after(await stopWith(null, null), 'Bearing will peak at');
        const hoped = after(await stopWith({ turboPump: 'count' }, null), 'Bearing will peak at');
        assert(hoped < worst - 10, 'counted on by the setting, nothing known: ' + hoped + ' against ' + worst);
        const seenOn = await stopWith(null, { pump: 60 });
        assert(after(seenOn, 'Bearing will peak at') < worst - 10 && has(seenOn, 'the pump is cooling it'), 'seen running counts without the setting: ' + seenOn.join(' | '));
        const seenOff = await stopWith({ turboPump: 'count' }, { pump: 0 });
        assert(Math.abs(after(seenOff, 'Bearing will peak at') - worst) <= 2 && has(seenOff, 'pump not running'), 'seen stopped, yet counted: ' + after(seenOff, 'Bearing will peak at') + ' against ' + worst);
        const fault = await stopWith({ turboPump: 'count' }, { pump: 60, pumpFault: 3 });
        assert(Math.abs(after(fault, 'Bearing will peak at') - worst) <= 2, 'a faulty pump was counted: ' + after(fault, 'Bearing will peak at') + ' against ' + worst);
        assert(has(fault, 'Pump: fault reported') && has(fault, 'pump fault: not counted') && has(fault, 'Engine off - soaking'), fault.join(' | '));
        assert(!has(fault, 'the pump is cooling it') && !has(fault, 'Engine off - pump cooling'), 'a faulty pump shown as cooling: ' + fault.join(' | '));
    })],
    ['what the look-ahead promised before the stop is what the model then does', async () => withDme(async () => {
        // counted on by the setting, with a car that says nothing about its pump: the figure shown while
        // driving must not be beaten once stopped (it was: the look-ahead had the pump, the model had not)
        for (const saved of [{ turboPump: 'count' }, null]) {
            await start(saved);
            drive(HARD, 300);
            const before = (await render()).map((x) => /bearing soaks to (\d+)/.exec(x)).find(Boolean);
            assert(before, 'no soak figure while driving');
            drive(STOPPED, 1);
            await clicks.BTN_PAGE();
            let most = 0;
            for (let i = 0; i < 40; i++) { await quietFor(10); most = Math.max(most, after(await render(), 'Bearing will peak at')); }
            assert(most <= Number(before[1]) + 3, JSON.stringify(saved) + ': promised ' + before[1] + ' while driving, reached ' + most + ' once stopped');
        }
    })],
    ['gentle driving clears it', async () => {
        await start();
        drive(HARD, 300);
        drive(GENTLE, 300);
        const t = await render();
        assert(!has(t, 'Turbo cool-down') && has(t, 'Ready'), t.join(' | '));
    }],
    ['the clock jumping back counts as no time', async () => {
        await start();
        drive(HARD, 300);
        wall -= 3 * 3600000;                      // the head unit sets its clock
        drive(IDLE, 1);
        assert(has(await render(), 'Turbo cool-down'));
    }],
    ['the clock jumping ahead does not cool the turbo by hours', async () => {
        await start();
        drive(HARD, 300);
        wall += 3 * 3600000;
        drive(IDLE, 1);
        assert(has(await render(), 'Turbo cool-down'), 'three hours passed in one sample');
    }],
    ['turned off, there is no cool-down advice', async () => {
        await start({ cooldown: false });
        drive(HARD, 300);
        assert(!has(await render(), 'Turbo cool-down'));
    }],
    ['the Turbo page shows the balance in kW', async () => {
        await start();
        drive(GENTLE, 120);
        await tab(1);
        const t = await render();
        // no DME on the bench: the gas is the model's own, and says so
        assert(has(t, 'Exhaust gas (estimate)'), 'gas source: ' + t.join(' | '));
        assert(t.some((x) => /^pipe .*, catalyst /.test(x)), 'no pipe and catalyst figures by the downpipe: ' + t.join(' | '));
        ['Heat leaving in the exhaust', 'Going into turbo + downpipe', 'Being rejected', 'Bearing if off now'].forEach((s) => assert(has(t, s), s + ': ' + t.join(' | ')));
        assert(t.some((x) => /kW$/.test(x)), 'no kW figure');
    }],
    ['the Turbo page says when the engine is off and when it is on overrun', async () => {
        await start();
        drive(GENTLE, 120);
        await tab(1);
        drive({ rpm: 2500, torque: 0, oil: 100, coolant: 95, speed: 100, ambient: 20 }, 2);
        assert((await render()).some((x) => /Overrun/.test(x)));
        drive({ rpm: 0, torque: 0, oil: 100, coolant: 95, speed: 0, ambient: 20 }, 2);
        assert((await render()).some((x) => /Engine off/.test(x)));
    }],
    ['the Cooling page: dashes with no DME, then the flaps, fan, radiator and pumps as the DME says them', async () => {
        await start();
        drive(GENTLE, 60);
        await tab(2);
        let t = await render();
        ['Upper flap', 'Lower flap', 'Radiator', 'Fan --', 'Radiator takes out', 'Turbo pump', 'Intercooler pump', 'Thermostat'].forEach((x) => assert(has(t, x), x + ': ' + t.join(' | ')));
        assert(t.some((x) => / kW$/.test(x)), 'no heat estimate');
        await withDme(async () => {
            await start();
            dmeFake.x = { flap: 45, flapSet: 90, fan: 100, fanRpm: 1800, fanAmp: 20, radOut: 70, coolSet: 100, valve: 80, valveSet: 80, pump: 50, pumpTemp: 88, pumpAmp: 3.4, afterRun: 120, icPump: 0, icTemp: 41, intake: 30, condWater: 2.5, condLimit: 0.25, airPress: 1013 };
            drive(HOT, 30);
            await tab(2);
            t = await render();
            ['50 % open', 'Fan 100 %', '1800 rpm  20 A', 'out 70°C', '100°C / 100°C', 'Heat management valve', '80 %', 'flaps at 45°, moving to 90°', 'will run on ~2 min', 'Working hard', '88°C  3.4 A', '41°C', 'Condensation', '2.5 g', 'Limiter factor', '0.25', '1013 hPa'].forEach((x) => assert(has(t, x), x + ': ' + t.join(' | ')));
            assert(has(t, '30°C'), 'the radiator takes out 30: ' + t.join(' | '));
            drive({ rpm: 0, torque: 0, oil: 100, coolant: 95, speed: 0, ambient: 20 }, 3);
            assert(has(await render(), 'Engine off - still cooling'));
        });
    }],
    ['the Cold starts tab shows the fuel the DME reckons is in the oil, and keeps the last figure', async () => {
        await start();
        drive(GENTLE, 30);
        await tab(4);
        let t = await render();
        assert(has(t, 'Fuel in the oil') && has(t, 'read with the engine running'), t.join(' | '));
        await withDme(async () => {
            await start();
            dmeFake.x = { oilFuel: 37.4 };
            drive(GENTLE, 5);
            dmeFake.x = {};
            drive(GENTLE, 5);
            await tab(4);
            t = await render();
            assert(has(t, '37') && has(t, 'g'), t.join(' | '));
        });
    }],
    ['the Cluster page draws with no renderer, no log and no tool', async () => {
        await start();
        await tab(6);
        const t = await render();
        assert(has(t, 'Oil icon') && has(t, 'Slot Lab'), t.join(' | '));
        assert(t.some((x) => /cluster-render not answering/.test(x)));
        assert(t.some((x) => /Store/.test(x)), 'should say where the tool comes from');
    }],
    ['every page draws in Fahrenheit too', async () => {
        await start({ tempUnit: 'f' });
        drive(HARD, 300);
        for (let i = 0; i < 7; i++) { await tab(i); await render(); }
    }],
    ['Next page goes round all seven tabs, and Next is the next slot on the Cluster tab only', async () => {
        await start();
        await clicks.BTN_PAGE();
        assert(has(await render(), 'Being rejected'), 'Turbo');
        await clicks.BTN_PAGE();
        assert(has(await render(), 'Radiator takes out'), 'Cooling');
        for (let i = 0; i < 4; i++) await clicks.BTN_PAGE();
        assert(has(await render(), 'Oil icon'), 'Cluster');
        await clicks.BTN_NEXT();
        assert(has(await render(), 'Oil icon'), 'Next on the Cluster tab stays there (the next slot)');
        await clicks.BTN_PAGE();
        assert(has(await render(), 'Safe rev limit'), 'Warm-up again');
        await clicks.BTN_NEXT();
        assert(!has(await render(), 'Safe rev limit'), 'Next anywhere else opens Drives');
    }],
    ['brief: cold oil shows the icon for 10 s, once', async () => {
        await start({ clusterBadge: true, clusterHold: 'brief' });
        drive(COLD, 5);
        assert.strictEqual(badges[0].state, 'cold');
        drive(COLD, 7);
        assert.strictEqual(badges[0].state, 'off');
        drive(COLD, 600);
        assert.deepStrictEqual(badges[0].log, ['cold', 'off']);
    }],
    ['brief: switching the icon off and on again shows it again', async () => {
        await start({ clusterBadge: true, clusterHold: 'brief' });
        drive(COLD, 12);
        assert.strictEqual(badges[0].state, 'off');
        setting('clusterBadge', false);
        assert(badges[0].closed, 'not taken down');
        setting('clusterBadge', true);
        drive(COLD, 1);
        assert.strictEqual(badges.length, 2);
        assert.strictEqual(badges[1].state, 'cold', 'back on, but the icon stayed hidden');
        drive(COLD, 12);
        assert.strictEqual(badges[1].state, 'off');
    }],
    ['brief: hot oil comes back every 5 minutes', async () => {
        await start({ clusterBadge: true, clusterHold: 'brief' });
        drive(HOT, 12);
        assert.strictEqual(badges[0].state, 'off');
        drive(HOT, 292);                          // 304 s since it first showed
        assert.strictEqual(badges[0].state, 'hot');
        drive(HOT, 12);
        assert.strictEqual(badges[0].state, 'off');
    }],
    ['always: the icon stays', async () => {
        await start({ clusterBadge: true, clusterHold: 'always' });
        drive(COLD, 60);
        assert.strictEqual(badges[0].state, 'cold');
    }],
    ['the icon never comes from demo data', async () => {
        await start({ clusterBadge: true, clusterHold: 'always' });
        drive(Object.assign({ demo: true }, COLD), 5);
        assert.strictEqual(badges[0].state, 'off');
    }],
    ['Test icon shows it whatever the oil, for its 7 s, and needs no setting', async () => {
        await start({ clusterBadge: false });
        drive(IDLE, 1);
        await tab(6);
        await render();
        assert.strictEqual(badges.length, 0);
        await clicks.BTN_TEST();
        assert.strictEqual(badges.length, 1, 'no badge for the test');
        drive(IDLE, 3);
        assert.strictEqual(badges[0].state, 'cold');
        drive(IDLE, 5);
        assert(badges[0].closed, 'the badge should go again');
        assert((await render()).some((x) => /slot table/i.test(x)), 'the finding should show');
    }],
    ['the Cluster page names the target that has the icon\'s scene id (the HUD)', async () => {
        crStatus = 'target map: slot 0x100 scene 0x10004f0 1088x480: idle\n'
            + 'target panel: slot 0x105 scene 0x1000400 1920x720: waiting; scene id in use by another target\n'
            + 'target hud: slot 0x323 scene 0x1000400 800x480: shown (us); verified\n';
        await start({ clusterBadge: true });
        drive(IDLE, 1);
        await tab(6);
        await render(); mono += 3000; await render();
        const t = await render();
        assert(t.some((x) => /the hud target has its scene id \(shown/.test(x)), 'not named: ' + t.join(' | '));
        crStatus = 'target panel: slot 0x105 scene 0x1000400 1920x720: shown (us); verified\n';
        mono += 3000; await render();
        assert((await render()).some((x) => x === 'slot 0x105: shown (us)'));
        crStatus = '';
    }],
    ['Test icon ends on time with the engine off, when the car sends no samples', async () => {
        await start({ clusterBadge: false });
        drive(IDLE, 1);
        await tab(6);
        await clicks.BTN_TEST();
        await render();
        assert.strictEqual(badges[0].state, 'cold', 'the icon should be up without a new sample');
        mono += 8000; wall += 8000;                       // 8 s pass, not one sample
        const t = await render();
        assert(badges[0].closed, 'the test never ended: the icon stays forced on');
        assert(!t.includes('Watching'), '"Watching" stuck: ' + t.join(' | '));
    }],
    ['gearbox oil: a third gauge, its own "ready in", and READY waits for it', async () => {
        gearC = 35;
        await start();
        drive(GENTLE, 5);                         // oil 95: warm
        // the status line: the text just before the first "ready in" row
        const status = (t) => t[t.findIndex((x) => / READY IN$/i.test(x)) - 1];
        let t = await render();
        assert(t.indexOf('Gearbox ready in') >= 0 && t.indexOf('Gearbox') >= 0, 'gearbox row and trend: ' + t.join(' | '));
        assert.strictEqual(status(t), 'Gearbox warming up', 'oil warm, gearbox cold');
        gearC = 65;
        drive(GENTLE, 5);
        t = await render();
        assert.strictEqual(status(t), 'Ready', 'both warm');
        gearC = 130;
        t = await render();
        assert.strictEqual(status(t), 'Gearbox hot - ease off', 'gearbox hot');
        gearC = null;
        t = await render();
        assert(t.indexOf('Gearbox ready in') < 0 && t.indexOf('Coolant ready in') >= 0 && status(t) === 'Ready', 'no gearbox: as before: ' + t.join(' | '));
    }],
    ['Drives tab: each drive, its lowest and highest temperatures (issue #235)', async () => {
        gearC = null;
        const at = Date.UTC(2026, 10, 26, 7, 5);
        await start({ drives: [{ at, ms: 25 * 60000, ch: { oil: { min: 18, max: 104 }, coolant: { min: 20, max: 92 }, gearbox: { min: 15, max: 131 } } }] });
        await tab(5);
        let t = await render();
        assert(t.indexOf('Gearbox oil') >= 0 && t.indexOf('18 - 104°C') >= 0 && t.indexOf('20 - 92°C') >= 0 && t.indexOf('15 - 131°C') >= 0, 'Drive view: lowest - highest: ' + t.join(' | '));
        assert(t.indexOf('Recorded before Warm-Up 1.12: temperatures only') >= 0, 'a drive recorded before the summaries says so: ' + t.join(' | '));
        await clicks.BTN_VIEW();
        t = await render();
        assert(t.indexOf('List') >= 0 || t.indexOf('25 min') >= 0, 'List view: ' + t.join(' | '));
        assert(t.indexOf('25 min') >= 0 && t.indexOf('18 - 104°C') >= 0 && t.indexOf('15 - 131°C') >= 0, 'List view: the drive and its length: ' + t.join(' | '));
        await tab(0);
        assert((await render()).indexOf('Gearbox oil') < 0, 'back on the Warm-up tab');
        await start();
        await tab(5);
        assert((await render()).indexOf('Recorded from the next engine start') >= 0, 'none yet: says from when');
    }],
    ['Drives tab (#251): a drive summed up, compared, and before / after a marked change', async () => {
        gearC = null;
        const H = 3600000, base = Date.UTC(2026, 10, 1, 8);
        const drv = (i, kw, oilMax) => ({ at: base + i * 24 * H, ms: 30 * 60000, ch: { oil: { min: 20, max: oilMax }, coolant: { min: 20, max: 90 } },
            s: { km: 30 + (i % 3), moving: 1600, vAvg: 60 + (i % 2), vMax: 120, gFwd: 0.3, gBrake: 0.5, gSide: 0.4, brakes: 1, kwMax: kw, warm: 420 } });
        const list = [];
        for (let i = 0; i < 12; i++) list.unshift(drv(i, i < 6 ? 150 + (i % 2) : 165 + (i % 2), i < 6 ? 104 + (i % 2) : 98 + (i % 2)));
        await start({ drives: list, drivesMarks: [{ at: base + 5.5 * 24 * H, label: 'Service', odo: 50000 }] });
        await tab(5);
        let t = await render();
        assert(t.indexOf('Distance') >= 0 && t.indexOf('Most power') >= 0 && t.indexOf('Hard brakes') >= 0, 'Drive view: the six tiles: ' + t.join(' | '));
        assert(t.some((x) => /^green line: average while moving, 6[01] km\/h$/.test(x)), 'the average on the speed chart');
        await clicks.BTN_VIEW(); await clicks.BTN_VIEW();
        t = await render();
        assert(t.some((x) => /^This drive \(.*\) against the one before/.test(x)) && t.indexOf('Most power') >= 0, 'Compare view: ' + t.join(' | '));
        // the average: the 10 drives before the chosen one, not the newest 10 with the chosen one in them
        S.compareWith = 'avg10';
        await clicks.BTN_NEXT(); await clicks.BTN_NEXT();          // the third newest: 9 drives before it
        t = await render();
        assert(t.some((x) => /^This drive \(.*\) against the average of the 9 drives before it$/.test(x)), 'Compare: the average of the drives before it: ' + t.join(' | '));
        // drives 0 to 8 before it: 150, 151, ... (0 to 5) and 165, 166, 165 (6 to 8): 1399 / 9 = 155 kW
        assert(t.indexOf('155 kW') >= 0, 'Compare: the most power averaged over those 9: ' + t.join(' | '));
        for (let i = 0; i < 12; i++) await clicks.BTN_NEXT();     // the oldest: none before it
        t = await render();
        assert(t.some((x) => /^Needs two drives: there is none before this one/.test(x)), 'Compare: the oldest drive has none to compare with: ' + t.join(' | '));
        for (let i = 0; i < 12; i++) await clicks.BTN_PREV_DRIVE();
        // (issue #273: BTN_PREV is a page-turning id the kit leaves off its own bar in the full-screen layout)
        const pager = /const PAGER = (\[[^\]]*\])/.exec(fs.readFileSync(path.join(__dirname, '..', 'runtime', 'display.js'), 'utf8'));
        const ids = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'apps', 'warmup', 'app.json'), 'utf8')).screens[0].buttons.map((b) => b[0]);
        // (here Next page is one on purpose: seven tabs, and the bar needs a way round them where the HMI draws it)
        assert(pager && ids.every((id) => id === 'BTN_PAGE' || JSON.parse(pager[1].replace(/'/g, '"')).indexOf(id) < 0), 'no Warm-Up button but Next page is one the kit drops as a pager: ' + ids);
        S.compareWith = 'prev';
        await clicks.BTN_VIEW();
        t = await render();
        // power, average speed and time follow traffic and the right foot: changed, never better or worse, not in words
        assert(!t.some((x) => /^Most power /.test(x)) && t.some((x) => /^\+1\d %  changed$/.test(x)), 'Before / After: power only "changed": ' + t.join(' | '));
        assert(t.some((x) => /^Oil runs [56] °C cooler/.test(x)), 'Before / After: the oil cooler: ' + t.join(' | '));
        assert(t.indexOf('within normal variation') >= 0, 'what did not change is grey: ' + t.join(' | '));
        await clicks.BTN_MARK();
        t = await render();
        assert(t.some((x) => /Press Mark a change again/.test(x)), 'Mark a change asks again first');
        await clicks.BTN_MARK();
        assert(S.drivesMarks.length === 2 && S.drivesMarks[1].label === 'Service', 'pressed twice: marked');
    }],
    ['Drives: the reference for Compare, and diff.js\'s verdicts (review of #267)', async () => {
        const Drives = require(path.join(ROOT, 'apps', 'warmup', 'drives'));
        const D = require(path.join(ROOT, 'apps', 'warmup', 'diff'));
        const l = [{ start: 13, live: true }];
        for (let i = 12; i >= 0; i--) l.push({ start: i });
        const ref = Drives.reference(l, 2, true);
        assert(ref.length === 10 && ref[0].start === 10 && ref[9].start === 1, 'the 10 before the chosen one: ' + ref.map((d) => d.start));
        assert(Drives.reference(l, 0, true).every((d) => !d.live) && Drives.reference(l, 0, true)[0].start === 12, 'a live drive is never in it');
        assert(Drives.reference(l, 13, true).length === 0 && Drives.reference(l, 13, false).length === 0, 'the oldest: none');
        assert(Drives.reference(l, 1, false)[0].start === 11, 'the one before');
        // average speed, time per 10 km and the most power: changed only; hottest oil still better / worse
        const mk = (v, kw, oil) => ({ vAvg: v, km: 20, secs: 20 / v * 3600, kwMax: kw, oilMax: oil });
        const rs = D.rows([mk(50, 150, 104), mk(51, 151, 105), mk(50, 150, 104)], [mk(70, 170, 96), mk(71, 171, 97), mk(70, 170, 96)]);
        const st = (k) => rs.filter((r) => r.key === k)[0].state;
        assert(st('avgSpeed') === 'changed' && st('pace') === 'changed' && st('kw') === 'changed' && st('oil') === 'better', 'verdicts: ' + rs.map((r) => r.key + ' ' + r.state).join(', '));
        const hl = D.headline(rs, 'Service');
        assert(hl.length === 1 && /^Oil runs 8 °C cooler after Service$/.test(hl[0].text), 'in words only what got better or worse: ' + JSON.stringify(hl));
    }],
    ['Ready? tab: the tyre watch (polled) runs only while the page shows', async () => {
        const calls = [];
        extra = { signals: { watch: (iface, inst, h, log, opts) => { const w = { iface, opts, down: 0, shutdown: () => { w.down++; return Promise.resolve(); } }; calls.push(w); return Promise.resolve(w); } } };
        await start();
        extra = {};
        const tyres = () => calls.filter((c) => /\.TPMS$/.test(c.iface));
        assert(tyres().length === 1 && tyres()[0].opts.pollMs === 10000, 'watched with its re-read while shown');
        visible('MAIN', false);
        await new Promise((r) => setImmediate(r));
        assert(tyres()[0].down === 1, 'hidden: the watch and its re-read shut down');
        visible('MAIN', false);
        visible('MAIN', true);
        await new Promise((r) => setImmediate(r));
        assert(tyres().length === 2 && tyres()[0].down === 1 && tyres()[1].down === 0, 'shown again: one new watch');
        visible('MAIN', true);
        assert(tyres().length === 2, 'no second watch while one runs');
    }],
    ['Ready? tab (#252): the verdict, the cards, the cool-down next to them', async () => {
        gearC = null;
        await start();
        drive({ rpm: 1500, torque: 50, oil: 45, coolant: 70, speed: 40 }, 5);
        await tab(3);
        let t = await render();
        assert(t.indexOf('Not yet') >= 0 && t.some((x) => /^The engine oil and coolant are still cold/.test(x)), 'cold: NOT YET and why: ' + t.join(' | '));
        // six cards (their titles are drawn as panel headers): the two temperatures, and four the stub car does not send
        assert(t.filter((x) => x === 'Cold').length === 2 && t.filter((x) => x === 'No data').length === 4, 'the cards: ' + t.join(' | '));
        assert(t.some((x) => /^READY IN ABOUT \d+ MIN$/i.test(x)), 'ready in about: ' + t.join(' | '));
        drive(HARD, 300); drive(GENTLE, 5);                  // (the heat model's cool-down: a long hard run)
        t = await render();
        assert(t.indexOf('Ready') >= 0 && t.indexOf('After a hard drive') >= 0, 'warm, and the cool-down after the pull: ' + t.join(' | '));
        assert(t.indexOf('s of gentle driving before switching off') >= 0, 'the countdown in words');
    }],
    ['home-screen widget: the big picture and the small one\'s text lines', async () => {
        gearC = null;
        await start();
        drive({ rpm: 1500, torque: 50, oil: 65, coolant: 75, speed: 40 }, 5);
        const big = widgetDraw({ spawnId: 1, big: true });
        assert(big && big.w > 0 && big.d.some((x) => x > 0), 'the big widget draws a picture');
        if (process.env.WIDGET_PNG) require('fs').writeFileSync(process.env.WIDGET_PNG, big.png());
        assert.strictEqual(cells.Title, '', 'big: the layout\'s title left empty');
        widgetDraw({ spawnId: 2, big: false });
        assert.strictEqual(cells.Title, 'Warm-Up');
        assert(/^WARMING UP  oil 65°C$/i.test(cells.TextRecordings), 'small: state and oil: ' + cells.TextRecordings);
        assert(/^ready in ~\d+ min$/.test(cells.TextCam), 'small: ready in: ' + cells.TextCam);
        assert(cells.ProgressbarVisible === true && cells.Progress > 0 && cells.Progress < 1, 'small: the bar part way: ' + cells.Progress);
        assert.strictEqual(cells.TimeElapsed, 'Coolant 75°C');
    }],
    ['gearbox.js: the unit\'s 6000, else DA12 or the signal once they moved', async () => {
        const { Gearbox, Moving } = require(path.join(__dirname, '..', '..', 'apps', 'warmup', 'gearbox'));
        const m = new Moving(false);
        m.put(20, wall); m.put(20, wall); assert.strictEqual(m.get(wall), null, 'a value that never moved counts as none');
        m.put(-60, wall); assert.strictEqual(m.get(wall), null, 'out of range is ignored');
        m.put(22, wall); assert.strictEqual(m.get(wall), 22, 'once it moved it counts');
        assert.strictEqual(m.get(wall + 30000), null, 'an old value counts as none');
        const quiet = { info() {}, warn() {} };
        // the gearbox unit: 22 6000 answered (deg C + 40)
        let asked = [];
        const g = new Gearbox({}, quiet, () => true);
        g.link = { read: async (a, did) => { asked.push([a, did]); return did === 0x6000 ? [0x62, 0x60, 0x00, 40 + 72] : [0x7F, 0x22, 0x31]; } };
        await g._poll(); g.stop();
        assert.deepStrictEqual(asked, [[0x18, 0x6000]], 'asks the gearbox unit for 6000');
        assert.strictEqual(g.temp(), 72); assert.strictEqual(g.source(), 'EGS');
        // no 6000: DA12, counted once it moved; the signal meanwhile
        asked = [];
        const h = new Gearbox({}, quiet, () => true);
        let raw = 48 + 50;
        h.link = { read: async (a, did) => { asked.push(did); return did === 0xDA12 ? [0x62, 0xDA, 0x12, raw] : [0x7F, 0x22, 0x31]; } };
        await h._poll(); await h._poll();
        assert.deepStrictEqual(asked, [0x6000, 0xDA12], '6000 refused as missing: DA12 next');
        assert.strictEqual(h.temp(), null, 'DA12 not moved yet');
        h.sig.put(40, wall); h.sig.put(42, wall);
        assert.strictEqual(h.temp(), 42); assert.strictEqual(h.source(), 'signal');
        raw += 3; await h._poll(); h.stop();
        await h._poll();
        assert.strictEqual(h.timer, null, 'stopped: no more polls');
        assert.strictEqual(h.temp(), 53, 'DA12 moved: the unit before the signal');
    }],
    ['a frame only when there is something new: a page that stands is not drawn again, a new value shows in the very next frame, a bar still glides there, "Ready" still breathes', async () => {
        gearC = null;
        const I18N = require(path.join(KIT, 'i18n')), getLanguage = I18N.getLanguage; let lang = 'en';
        I18N.getLanguage = () => lang;                             // (the head unit's language can change while the app runs)
        try { await start(); } finally { I18N.getLanguage = getLanguage; }
        // (render() gives back the texts of the last frame DRAWN: the same list again means the loop drew nothing)
        const frames = async (n, each) => { let drawn = 0, last = await render(); for (let i = 0; i < n; i++) { mono += 16; wall += 16; if (each) each(i); const t = await render(); if (t !== last) { drawn++; last = t; } } return drawn; };
        const cold = Object.assign({}, COLD, { rpm: 900 });
        drive(cold, 20);
        await frames(120);                                        // (the bars arrive)
        // 4 s of an idling engine, its speed moving, the temperatures standing: the page stands
        const still = await frames(250, (i) => { if (i % 6 === 0) { car.d = Object.assign({}, cold, { rpm: 900 + (i % 5) * 20 }); car.fn(car.d, wall); } });
        assert(still <= 4000 / 400 + 2, 'a standing page: ' + still + ' frames drawn of 250');
        assert(still >= 4000 / 500 - 1, '... but it is drawn now and then all the same (the renderer hides an app that goes quiet): ' + still);
        // the oil a degree up: there in the next frame, and the bar glides to it (drawn every frame meanwhile), then it stands again
        car.d = Object.assign({}, cold, { oil: 41 }); car.fn(car.d, wall);
        mono += 16; wall += 16;
        assert(has(await render(), '41'), 'the new value in the very next frame');
        const glide = await frames(30, (i) => { if (i % 6 === 0) car.fn(car.d, wall); });
        assert(glide === 30, 'the bar on its way: every frame drawn, ' + glide + ' of 30');
        await frames(150, (i) => { if (i % 6 === 0) car.fn(car.d, wall); });
        const after = await frames(100, (i) => { if (i % 6 === 0) car.fn(car.d, wall); });
        assert(after <= 6, 'arrived: the page stands again (' + after + ' of 100)');
        // a setting, and a temperature the car sends between two samples (no sample of its own): both at once
        setting('tempUnit', 'f'); mono += 16; wall += 16;
        assert(has(await render(), '106'), 'the unit changed: drawn at once');
        setting('tempUnit', 'c');
        car.d = Object.assign({}, car.d, { coolant: 47 }); mono += 16; wall += 16;
        assert(has(await render(), '47'), 'a value that came with no sample');
        // warm: "Ready" breathes, so most frames are drawn (not the ones in which its glow stands)
        drive(Object.assign({}, GENTLE), 30);
        const t = await render(); assert(has(t, 'Ready'), 'ready: ' + t.join(' | '));
        const ready = await frames(200, (i) => { if (i % 6 === 0) car.fn(car.d, wall); });
        assert(ready > 100 && ready < 200, 'Ready breathing: ' + ready + ' of 200');
        // a static tab: Cold starts
        await tab(4);
        const coldTab = await frames(250, (i) => { if (i % 6 === 0) car.fn(car.d, wall); });
        assert(coldTab <= 4000 / 400 + 2, 'Cold starts stands: ' + coldTab + ' of 250');
        // the widget's picture is drawn (in software) only when it would come out different
        const hash = (c) => require('crypto').createHash('sha1').update(Buffer.from(c.d.buffer, c.d.byteOffset, c.d.length)).digest('hex');
        const a = widgetDraw({ spawnId: 1, big: true }), ha = hash(a);
        let clears = 0; const { Canvas } = require(path.join(KIT, 'canvas')), clear = Canvas.prototype.clear;
        Canvas.prototype.clear = function () { clears++; return clear.apply(this, arguments); };
        try {
            for (let i = 0; i < 20; i++) { mono += 250; wall += 250; car.fn(Object.assign({}, car.d, { rpm: 1500 + i }), wall); assert.strictEqual(hash(widgetDraw({ spawnId: 1, big: true })), ha); }
            assert.strictEqual(clears, 0, 'the same picture: not drawn again');
            car.d = Object.assign({}, car.d, { oil: car.d.oil + 3 }); car.fn(car.d, wall);
            assert.notStrictEqual(hash(widgetDraw({ spawnId: 1, big: true })), ha, 'a new value: a new picture');
            assert(clears >= 1);
            // ... and so does all else the picture is drawn from
            const redrawn = (what, fn) => { widgetDraw({ spawnId: 1, big: true }); clears = 0; fn(); widgetDraw({ spawnId: 1, big: true }); assert(clears >= 1, what + ': drawn again'); };
            redrawn('the coolant', () => { car.d = Object.assign({}, car.d, { coolant: car.d.coolant - 7 }); });
            redrawn('the gearbox oil', () => { gearC = 61; });
            redrawn('the unit', () => setting('tempUnit', 'f'));
            redrawn('the theme', () => setting('theme', 'm_red'));
            redrawn('the size', () => setting('widgetFit', 'small'));
            redrawn('what counts as warm', () => setting('warmOil', 100));
            redrawn('the language', () => { lang = 'zh-CN'; });
        } finally { Canvas.prototype.clear = clear; }
    }],
];

(async () => {
    const failed = [];
    for (const [name, fn] of checks) {
        try { await fn(); } catch (e) { failed.push(name); console.error('FAIL ' + name + ': ' + e.message); }
    }
    if (failed.length) process.exit(1);
    console.log('Warm-Up checks passed (' + checks.length + ': the heat model\'s cool-down, the pump and the clock after a stop, clock jumps, all seven tabs, gearbox oil, drives, Ready?, the widget, the cluster icon).');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
