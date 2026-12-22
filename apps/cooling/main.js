'use strict';
/**
 * Cooling - what the car is doing to get rid of heat, and one button for the most charge air cooling it can give.
 *
 *   Cooling tab (read only; Warm-Up's Cooling tab, moved here): the grille air flaps, the radiator in and out, the
 *     fan, the heat management valve or map thermostat, the turbo's and the intercooler's electric pumps with
 *     their own temperatures and currents, the charge air side (intake and charge air, the cooler's coolant by its
 *     pump, the engine unit's condensation estimate and limiter), an estimate of the heat going into coolant and
 *     oil, and the coolant's trend. All of it as the engine unit says it (readings.js), asked only while the page
 *     shows.
 *
 *   Intercooler tab (EXPERIMENTAL, its setting ships Off; Engine Config's Intercooler tab, moved here): Max = the
 *     grille flaps open, the intercooler's pump and the fan at their top speed (BMW's own tester controls, only
 *     what the car has, only with the engine running, held every 15 s), OEM = everything handed back, In Sport =
 *     Max by itself while the car is in a Sport mode (intercool.js). Only ever more cooling; the engine's own
 *     cooling (thermostat, heat management valve, the turbo's pump) is never commanded.
 *
 * With or without its screen (app.json "autostart": the head unit starts the app by itself): the Intercooler's
 * hold and In Sport run in background(), so Max stays held and In Sport follows the driving mode with the app
 * shut. With the Intercooler's setting Off the background asks the car nothing at all and does not even open the
 * diagnostic link; with it On it sends only while Max is held (three commands every 15 s, engine running).
 *
 * One link to the engine unit for both tabs (link.js), one request at a time.
 *
 * Drawn only when there is something new to show: a frame goes out when a figure changed, a button was pressed,
 * or something on the page turns by itself (the fan, a pump, the air). A page that stands still costs nothing.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const UI = require('./ui');
const Cooling = require('./cooling');
const { Link } = require('./link');
const { Readings } = require('./readings');
const { Intercool } = require('./intercool');

const CDS = 'de.bmw.infotainment.vehicle.CDS', FES = 'de.bmw.infotainment.drivingexcitement.FES';
const ENV = 'de.bmw.infrastructure.EnvironmentalInformation';
const TABS = ['Cooling', 'Intercooler'];
const RPM_STALE_MS = 5000;           // no engine speed from the car this long: none is known (a running engine's never stands still)
const DEMO_AFTER_MS = 6000;          // demo "auto": no car at all this long after the start
const TICK_MS = 500;                 // the Intercooler's hold, In Sport, its hand-back when the engine stops
const TREND_MS = 5000, TREND_KEEP = 240;
const IDLE_DRAW_MS = 400;            // a page that stands still is drawn again this often all the same
// what the Intercooler tab shows of the engine unit's readings
const IC_KEYS = ['flap', 'icPump', 'icSpd', 'icAmp', 'fan', 'charge', 'intake', 'icTemp'];
// petrol: kg/h of fuel to kW of heat (42.5 MJ/kg), and the engine's own losses where the unit gives no fuel figure
const KW_PER_KGH = 42.5e6 / 3600 / 1000, LITRES = 2.0;

const isNum = (v) => typeof v === 'number' && isFinite(v);
const mono = () => { const h = process.hrtime(); return h[0] * 1000 + h[1] / 1e6; };

/** kW of fuel being burnt: the engine unit's own fuel flow, else worked out from the work done and the engine's losses. */
function fuelKw(x, d) {
    if (isNum(x.fuel)) return x.fuel * KW_PER_KGH;
    if (!isNum(d.rpm) || d.rpm < 300) return null;
    const tq = Math.max(0, isNum(d.torque) ? d.torque : 0), vol = LITRES / 1000, strokes = d.rpm / 120;
    const brake = tq * d.rpm * 2 * Math.PI / 60, loss = (0.9 + 0.22 * d.rpm / 1000) * 1e5 * vol * strokes;
    return (brake + loss) / 0.36 / 1000;
}

/*
 * With or without the screen: the car's few signals this app needs, the Intercooler (its hold, In Sport, Stop
 * all) and the link it sends through. Nothing here may throw: a crash at the start makes the head unit wipe an
 * app's data.
 *
 * One a process, however often it is asked for: after safe mode's "Try normal start again" the kit starts one and
 * hands the screen none, and a second one would go on holding Max after OEM was pressed on the first.
 *
 *   -> { v, rpm(), link, readings, intercool, subs, startedAt, safe() }
 */
const started = new WeakMap();       // the app's settings (one object a process) -> its background
function background(bg) {
    let p = started.get(bg.settings);
    if (!p) {
        p = startBackground(bg);
        started.set(bg.settings, p);
        p.catch(() => { started.delete(bg.settings); });
    }
    return p;
}
async function startBackground(bg) {
    const { settings, signals, log } = bg;
    const st = { v: { rpm: null, coolant: null, torque: null, ambient: null }, carAt: 0, rpmAt: 0, subs: [], startedAt: mono() };
    const v = st.v;
    const put = (k, val) => { st.carAt = mono(); v[k] = val; };
    // The engine speed, by its own age: the coolant and the outside temperature go on coming with the engine off, and
    // the last speed before the stop must not pass for a running engine then (Max would stay held). None in the
    // demo: nothing is sent to the car there.
    st.rpm = () => (isNum(v.rpm) && mono() - st.rpmAt <= RPM_STALE_MS && settings.get('demo') !== 'on' ? v.rpm : null);
    const link = st.link = new Link(signals, log);
    st.readings = new Readings(link, { now: mono });
    const ic = st.intercool = new Intercool({ settings, log }, { rpm: st.rpm, now: mono });
    ic.link = link;
    let warned = false;
    /** Run something of the Intercooler's; whatever goes wrong is a line in the log, once. */
    const safe = (what, fn) => {
        const oops = (e) => { if (!warned) log.warn('cooling: ' + what + ': ' + (e && e.stack || e)); warned = true; };
        try {
            const p = fn();
            if (p && typeof p.then === 'function') return p.then(null, oops);
        } catch (e) { oops(e); }
        return null;
    };
    st.safe = safe;

    const watch = (iface, handlers) => {
        if (!signals || !signals.watch) return;
        Promise.resolve().then(() => signals.watch(iface, '1', handlers, log)).then((s) => { if (s) st.subs.push(s); })
            .catch((e) => log.warn('cooling: ' + iface + ': ' + (e && e.message || e)));
    };
    watch(CDS, {
        // (65535: the car says it has no engine speed)
        statusEngineSpeed2: (x) => { const r = x && x.actualValueRPMEngineCrankshaft; if (isNum(r)) { put('rpm', r === 65535 ? null : Math.round(r * 0.25)); st.rpmAt = mono(); } },
        statusEngineTemperature: (x) => { const c = x && x.temperatureEngineDrive; if (isNum(c) && c !== 255) put('coolant', c - 48); },
    });
    watch(FES, {
        // the driving mode (notified on change): In Sport follows it, with or without the screen
        statusFESVehicleDynamicSwitchHMI: (s) => { ic.driveMode(s && s.actualValueModeDrivingExperience); },
        statusActualValueTorque2: (x) => { const r = x && x.actualValueTorqueCrankshaft; if (isNum(r) && r < 4095) put('torque', Math.round(r * 0.5 - 1023.5)); },
    });
    watch(ENV, { ExteriorTemperature: (x) => { const r = x && x.temperatureExterior; if (isNum(r) && r !== 255) put('ambient', r * 0.5 - 40); } });

    // Stop all (kit/panic.js) from any app: handed back at once, and nothing goes out until it ends
    if (bg.onPanic) bg.onPanic((on) => { safe('stop all', () => ic.panic(on)); });
    // the link came (or went): look for this car's parts again
    link.onAvailable(() => { safe('link', () => ic.refresh()); });
    // the Intercooler's setting: On opens the link and looks for the parts, Off hands back
    const setting = () => safe('setting', () => (ic.enabled ? link.open().then(() => ic.refresh()) : ic.refresh()));
    if (settings.onChange) settings.onChange((key) => { if (key === 'intercool') setting(); });
    if (ic.enabled) setting();
    const timer = setInterval(() => {
        safe('tick', () => ic.tick());
        if (ic.enabled) safe('link', () => link.again(mono()));
    }, TICK_MS);
    if (timer.unref) timer.unref();
    return st;
}

mgu.run({
    background,
    async start(ctx) {
        const { ui, settings, log } = ctx;
        // (no background: safe mode, or a kit that has none)
        const st = ctx.background || await background(ctx);
        const ic = st.intercool, readings = st.readings, link = st.link, v = st.v;
        let page = 0, force = true, drawnSig = '', drawnAt = -1e9, flashUntil = -1e9, loop = null;
        const redraw = () => { force = true; if (loop && loop.kick) loop.kick(); };
        // the screen is wanted: the readings need the link (the Intercooler's setting alone opens it otherwise)
        link.open().then(redraw);

        // demo "auto": only where no car says anything at all (never on a car that is merely quiet)
        const carThere = () => st.carAt > 0 || st.subs.some((s) => s && s.available);
        const demoOn = () => { const m = settings.get('demo'); return m === 'on' || (m === 'auto' && !carThere() && mono() - st.startedAt > DEMO_AFTER_MS); };
        const DEMO_D = { rpm: 2150, coolant: 96, torque: 118, ambient: 22 };
        function demoX(m) {
            const s = Math.sin(m / 4000), fan = 38 + 14 * s;
            return { flap: 42 + 6 * s, flapSet: 44, flapUpper: 0, flapLower: 0, radOut: 78 + 2 * s, coolSet: 98, fan, fanRpm: Math.round(fan * 28), fanAmp: 9 + fan / 10, fanTemp: 58,
                valve: 61, valveSet: 61, kft: null, pump: null, pumpLin: 46, pumpSpd: 46, pumpAmp: 1.9, pumpTemp: 91, afterRun: 120, pumpFault: 0,
                icPump: null, icLin: 62, icSpd: 62, icAmp: 2.4, icTemp: 41, icAfter: 60, intake: 36, charge: 43 + 2 * s, condWater: 0.4, condLimit: 1, airPress: 1009, fuel: 7.6 };
        }

        // the coolant's trend: a point every 5 s while the app runs (the radiator's outlet only while its page is read)
        const hist = { ver: 0, rows: [] };
        const demoHist = { ver: 0, rows: [] };
        for (let i = 0; i < 120; i++) demoHist.rows.push([i * TREND_MS, Math.min(96, 30 + i * 0.9), i < 70 ? null : 70 + Math.min(8, (i - 70) * 0.3)]);
        // ... and the charge air's, with whether Max was held: while a page is read
        const icHist = { ver: 0, rows: [] }, demoIcHist = { ver: 0, rows: [] };
        for (let i = 0; i < 120; i++) demoIcHist.rows.push([i * TREND_MS, i < 50 ? 44 + i * 0.16 : 52 - 11 * (1 - Math.exp((50 - i) / 18)), i >= 50]);
        const trendTimer = setInterval(() => {
            const m = mono(), x = readings.values(m);
            if (isNum(x.charge)) {
                icHist.rows.push([m, x.charge, !!ic.active]);
                while (icHist.rows.length > TREND_KEEP) icHist.rows.shift();
                icHist.ver++;
            }
            if (!isNum(v.coolant)) return;
            hist.rows.push([m, v.coolant, x.radOut]);
            while (hist.rows.length > TREND_KEEP) hist.rows.shift();
            hist.ver++;
        }, TREND_MS);
        if (trendTimer.unref) trendTimer.unref();

        /** A press of Max / OEM / In Sport: shown at once (busy), then with the engine unit's answer. */
        const press = (which) => () => {
            // (under Stop all only OEM: Max or In Sport pressed then would come on by itself when it ends)
            if (ic.blocked && which !== 'OEM') return null;
            page = 1;
            const p = ic.press(which).catch((e) => log.error('cooling: ' + which, e));
            redraw();
            return p.then(redraw);
        };
        const acts = { icMax: press('MAX'), icOem: press('OEM'), icSport: press('SPORT') };

        async function render() {
            const m = mono(), demo = demoOn();
            // what the page on screen shows is what is asked of the car (nothing in the demo)
            readings.want(demo ? null : page === 0 ? 'all' : IC_KEYS);
            if (!demo) readings.tick(m);
            const x = demo ? demoX(m) : readings.values(m);
            const d = demo ? DEMO_D : { rpm: st.rpm(), coolant: v.coolant, torque: v.torque, ambient: v.ambient };
            const cool = { d, x, f: settings.get('tempUnit') === 'f', m, hist: demo ? demoHist : hist, heat: null };
            let moves;
            // The frame only when there is something new: all the page is drawn from goes in one line (sig), and the
            // page is drawn again when that line has changed, or while something on it turns. A new figure shows in
            // the very next frame; a picture that stands is not worked out 60 times a second.
            let iv = null, sig;
            if (page === 0) {
                moves = UI.coolingMoves(cool);
                sig = ['c', demo, d.rpm, d.coolant, d.torque, d.ambient, demo ? '' : readings.ver, cool.f, cool.hist.ver, ic.active].join('|');
            } else {
                iv = ic.view();
                iv.off = !ic.enabled; iv.f = cool.f;
                iv.back = { flapDeg: x.flap, pumpPct: x.icPump, pumpSpeed: x.icSpd, pumpAmp: x.icAmp, fanPct: x.fan, chargeC: x.charge, intakeC: x.intake, coolantC: x.icTemp, outsideC: d.ambient };
                const h = demo ? demoIcHist : icHist;
                sig = 'i|' + demo + '|' + h.ver + '|' + JSON.stringify(iv);
                iv.hist = h; iv.m = m;                             // (the clock only turns the pump and the fan: not in the line)
                moves = UI.intercoolMoves(iv);
            }
            if (!force && !moves && sig === drawnSig && m >= flashUntil && m - drawnAt < IDLE_DRAW_MS) return null;
            force = false; drawnSig = sig; drawnAt = m;
            const vm = { pages: TABS, page: TABS[page], badges: [demo && { text: 'DEMO' }, ic.active && { text: 'MAX', color: '#2fd27a' }] };
            if (page === 0) {
                const run = isNum(d.rpm) && d.rpm > 300, fuel = run ? fuelKw(x, d) : null;
                cool.heat = fuel === null ? null : Cooling.load(fuel, isNum(d.torque) && isNum(d.rpm) ? d.torque * d.rpm / 9549 : null);
                vm.cool = cool;
            } else vm.intercool = iv;
            const cv = ctx.canvas(UI.W, UI.H);
            UI.draw(cv, G, ctx.theme(), vm, acts);
            return ui.image('MAIN_GFX', cv);
        }

        const go = (i) => { page = (i + TABS.length) % TABS.length; force = true; return render(); };
        ui.onClick('BTN_PAGE', () => go(page + 1));
        if (ctx.onTab) ctx.onTab((i) => go(i));
        // the bar's buttons where the HMI draws the screen; on the page where the kit does
        ui.onClick('BTN_MAX', acts.icMax);
        ui.onClick('BTN_OEM', acts.icOem);
        ui.onClick('BTN_SPORT', acts.icSport);
        if (ctx.hideButton) ['BTN_MAX', 'BTN_OEM', 'BTN_SPORT'].forEach((b) => ctx.hideButton(b));
        settings.onChange(redraw);
        // this app draws only when something changed: a new layout, the screen coming back and a pressed button are changes
        if (ctx.onLayout) ctx.onLayout(redraw);
        if (ui.onVisible) ui.onVisible((name, on) => { if (name === 'MAIN' && on) { link.open(); redraw(); setTimeout(redraw, 600); } });
        // a button pressed on the page lights up for a moment (kit/gauges.js): drawn at once, and every frame while it is lit
        G.onConfirm(() => { flashUntil = mono() + 300; redraw(); });

        loop = ctx.loop('MAIN', 4, render);
        render().then(() => log.info('first frame done')).catch((e) => log.warn('first render: ' + e));
    },
});

module.exports = { background, fuelKw, TABS, IC_KEYS };
