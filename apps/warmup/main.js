'use strict';
/**
 * Warm-Up - know when the engine is ready to be used, and when it has cooled.
 *
 *   Warm-up tab
 *   - oil + coolant gauges (oil is what matters: it lags coolant by minutes)
 *   - warm-up calculator: minutes until oil / coolant are warm,
 *     from the measured warm-up rate (typical rates until enough is measured),
 *     projected on the trend graph; "engine off" when a hybrid drives electric
 *   - safe rev limit that climbs from the cold limit to the redline with oil temp
 *   - 20-minute temperature trend
 *   - gearbox oil (gearbox.js, issue #164): a third gauge, its own "ready in" and trend line, and READY
 *     waits for it too, on a car that has it (the gearbox unit, else the car's signal)
 *   - turbo cool-down: from the Turbo tab's heat model (below), not a timer
 *
 *   Turbo tab
 *   - a live heat balance from rpm, torque and road speed (turbo_thermal.js, THERMAL.md): the kW the
 *     exhaust is carrying, the kW going into the turbo and downpipe, the kW being rejected, and an
 *     estimate of their temperatures, hot spots included. Fitted to published measurements, and
 *     corrected live by the DME's own catalyst temperature model when it answers (dme_exhaust.js)
 *   - cool-down: where the bearing housing would peak if you switched off now, and how long until
 *     that is under the limit
 *
 *   Cooling tab (this fork): what the car is doing to get rid of heat, as its DME says it (dme_exhaust.js COOL,
 *   asked only while the tab shows): the grille air flaps, the radiator in and out, the fan, the heat management
 *   valve or map thermostat, the turbo and charge air cooler pumps, the charge air side (intake and charge air,
 *   the cooler's coolant by its pump, the DME's condensation estimate and limiter) and an estimate of the heat
 *   going into coolant and oil (cooling.js)
 *
 *   Ready? tab (from Ready Check, #252): READY / NOT YET / TOO HOT for harder driving with the reason, cards for
 *     the oil, coolant, gearbox oil, 12 V battery, fuel range and tyre pressures with their bands, and the
 *     turbo cool-down (the heat model's) with rpm and power over the last 3 minutes (ready.js)
 *   Cold starts tab: the engine's starts, how many with cold oil and how many cold runs went past the safe rev
 *     limit (coldstarts.js, counted in the background: app.json autostart)
 *   Drives tab (issue #235): the lowest and highest oil, coolant and gearbox oil of each of the latest drives,
 *     and on request a CSV of each drive (kit/runtime/drivelog.js, also counted in the background); from Trip Recap
 *     (#251) each drive also sums itself up (km, time, average and top speed, the most g each way, hard brakes, the
 *     most power, the oil's warm-up), shown as Drive, List, Compare and Before / After a marked change (drives.js)
 *
 *   Cluster tab
 *   - the instrument cluster's display slots, and a check of what the oil icon does to them
 *     (slot_lab.js, CLUSTER.md), for finding a slot on this car that steals nothing
 *
 *   Home-screen widget (app.json startWidget): the state, the oil, "ready in", coolant and gearbox oil at a glance
 *
 *   Optional oil telltale on the instrument cluster (setting "clusterBadge"): a blue icon while oil
 *   is below the warm threshold, an amber icon at/above the hot threshold ("hotOil"), drawn through
 *   cluster-render when installed. In its stock slot the icon hides the media widget, so by default
 *   it only shows for a few seconds ("clusterHold"); "clusterShow" limits it to cold/hot/both.
 */
const mgu = require('./kit/mgu');
const { withAlpha, ScaledCanvas } = require('./kit/canvas');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const Engine = require('./kit/engine');
const { ColdStarts, COLD_C } = require('./coldstarts');
const { Gearbox } = require('./gearbox');
const { DriveLog } = require('./kit/drivelog');
const Ready = require('./ready');
const Drives = require('./drives');
const { ClusterBadge } = require('./cluster_badge');
const { TurboThermal } = require('./turbo_thermal');
const { DmeExhaust } = require('./dme_exhaust');
const { TurboReport } = require('./turbo_report');
const Cooling = require('./cooling');
const { qrLogSheet } = require('./kit/qrlog');
const { getLanguage } = require('./kit/i18n');
const fs = require('fs');
const path = require('path');
const { SlotLab, parseStatus, snapshot, explain, hex } = require('./slot_lab');

let ClusterRender = null;
try { ({ ClusterRender } = require('./kit/cluster_render')); } catch (e) { /* no net */ }

const W = 1600, H = 520;
const GO = '#2fd27a';
// typical warm-up rates (deg C / min) until enough has been measured
const TYPICAL = { oil: { drive: 4, idle: 1.5 }, coolant: { drive: 7, idle: 3 }, gearbox: { drive: 3, idle: 0.8 } };
const HIST = { oil: 1, coolant: 2, gearbox: 5 };   // a value's place in a hist entry
const GEAR_HOT = 125;                      // deg C: ease off
const GEAR_C = '#b98cff';                  // the gearbox's colour in the trend
const TABS = ['Warm-up', 'Turbo', 'Cooling', 'Ready?', 'Cold starts', 'Drives', 'Cluster'];
const P = { warm: 0, turbo: 1, cool: 2, ready: 3, cold: 4, drives: 5, cluster: 6 };
const G0 = 9.80665, CONFIRM_MS = 5000;
const KOMBI = 'de.bmw.infotainment.KombiIF', TPMS = 'de.bmw.infotainment.vehicle.TPMS';
const CDS = 'de.bmw.infotainment.vehicle.CDS';
const TYRES = [['FL', 'front left'], ['FR', 'front right'], ['RL', 'rear left'], ['RR', 'rear right']];
const RPM = { factor: 0.25, invalid: 65535 }, TEMP = { offset: -48, invalid: 255 };
const BRIEF_MS = 10000;             // "clusterHold" brief: how long the icon stays...
const BRIEF_AGAIN_MS = 300000;      // ...and how often hot oil brings it back
const TEST_MS = 7000;               // Test icon: how long the icon stays up while the slots are watched
const LAB_READ_MS = 2000;           // how often the Cluster page reads the slots
const LAB_KEEP_MS = 30000;          // a trial runs out by itself; this keeps it alive while parked

/** The safe rev limit for the oil's temperature: the cold limit up to the redline, climbing from 30 deg C to warm. */
function limitFor(engine, settings, oil) {
    const warm = settings.get('warmOil'), red = engine.redline(), cold = Math.min(engine.value('coldLimit', { diesel: 3000, petrol: 3500 }), red);
    if (!G.isNum(oil)) return null;
    if (oil >= warm) return red;
    return Math.round((cold + (red - cold) * G.clamp((oil - 30) / (warm - 30), 0, 1)) / 100) * 100;
}

/* With or without the screen (autostart): the cold starts counted. */
async function background(bg) {
    const { settings, signals, log } = bg;
    const engine = new Engine({ settings, dataDir: bg.dataDir, log });
    const cs = new ColdStarts({ settings, limit: (oil) => limitFor(engine, settings, oil), warm: () => settings.get('warmOil') });
    // each drive's temperatures, and (#251) its own summary: kept for the latest 30 drives
    const drives = new DriveLog({ settings, key: 'drives', channels: ['oil', 'coolant', 'gearbox'], dataDir: bg.dataDir, csv: () => settings.get('driveCsv'),
        stats: true, keep: 30, warmAt: () => settings.get('warmOil') });
    const v = { speed: null, odo: null, gLong: null, gLat: null, torque: null, rpm: null };
    const sc = (raw, f, o, bad) => (typeof raw === 'number' && raw !== bad ? raw * f + o : null);
    const w = (iface, h) => (signals && signals.watch ? Promise.resolve(signals.watch(iface, '1', h, log)).catch((e) => log.warn('cold starts: ' + (e && e.message || e))) : null);
    w('de.bmw.infotainment.vehicle.CDS', {
        statusEngineSpeed2: (x) => { const r = x && x.actualValueRPMEngineCrankshaft; if (G.isNum(r) && r !== RPM.invalid) { v.rpm = r * RPM.factor; cs.rpm(r * RPM.factor); drives.rpm(r * RPM.factor); } },
        statusEngineTemperature: (x) => {
            const o = x && x.temperatureEngineOilDrive, c = x && x.temperatureEngineDrive;
            if (G.isNum(o) && o !== TEMP.invalid) { cs.oil(o + TEMP.offset); drives.value('oil', o + TEMP.offset); }
            if (G.isNum(c) && c !== TEMP.invalid) drives.value('coolant', c + TEMP.offset);
        },
    });
    w(Engine.SIGNAL[0], Object.assign({ statusCarSpeed2: (x) => { v.speed = sc(x && x.speedVehicleCentreOfGravity, 0.015625, 0, 65535); } }, engine.handlers()));
    // for each drive's summary (the scalings Blackbox and G-Force use)
    w('de.bmw.infotainment.vehicle.CDS2', {
        statusLongitudinalAccelerationMassCenter: (x) => { const a = sc(x && x.longitudinalAccelerationCentreOfGravity, 0.002, -65, 65535); v.gLong = a === null ? null : a / G0; },
        statusLateralAccelerationMassCenter: (x) => { const a = sc(x && x.lateralAccelerationCentreOfGravity, 0.002, -65, 65535); v.gLat = a === null ? null : a / G0; },
    });
    w('de.bmw.infotainment.drivingexcitement.FES', {
        statusActualValueTorque2: (x) => { const raw = x && x.actualValueTorqueCrankshaft; v.torque = typeof raw === 'number' && raw < 4095 ? raw * 0.5 - 1023.5 : null; },
    });
    w(KOMBI, { statusRangeTankStatus: (x) => { const m = x && x.mileageKilometre; if (typeof m === 'number' && m >= 0 && m < 16777215) v.odo = m; } });
    const timer = setInterval(() => {
        const kw = G.isNum(v.torque) && G.isNum(v.rpm) ? v.torque * v.rpm / 9549 : null;
        drives.sample({ speed: v.speed, odo: v.odo, gLong: v.gLong, gLat: v.gLat, kw });
    }, 1000);
    if (timer.unref) timer.unref();
    return { cs, drives, v };
}

mgu.run({
    background,
    async start(ctx) {
        const { ui, settings } = ctx;
        const bgd = ctx.background || await background(ctx), cs = bgd.cs, drives = bgd.drives;
        let page = 0, dview = 0, sel = 0, markSel = 0, armed = 0;
        // what a frame is made of counts up when it changes, so a page that would come out the same is not drawn
        // again (render): steps = the model took a step, histVer = the trends got a point, events = a setting, the
        // layout, a button or the screen coming back
        let steps = 0, histVer = 0, events = 0;
        // engine profile (diesel / petrol): the Auto redline and cold limit
        const engine = new Engine({ settings, dataDir: ctx.dataDir, log: ctx.log });
        // the Ready? tab's other checks: 12 V charge and range as Live Data reads them, the outside temperature
        const x = { soc12: null, range: null, fuel: null, p: {}, pt: {} };
        // (boost and the outside temperature: the turbo's heat model; the outside temperature is the Ready? tab's too)
        const car = new Car(ctx, ['rpm', 'speed', 'temps', 'torque', 'boost', 'ambient'], {
            [Engine.SIGNAL[0]]: engine.handlers(),
            [CDS]: { statusBattery2: (v) => { const c = v && v.conditionBatteryChargingCondition; if (G.isNum(c) && c >= 0 && c <= 100) x.soc12 = c; } },
            [KOMBI]: { statusRangeTankStatus: (v) => {
                if (v && G.isNum(v.range) && v.range < 4095) x.range = v.range;
                if (v && G.isNum(v.fluidLevelFuelTank) && v.fluidLevelFuelTank < 255) x.fuel = v.fluidLevelFuelTank;
            } },
        });
        // tyres as M Vitals reads them, also every 10 s (a car may not notify them), only while the page shows: the
        // watch and its re-read are shut down when it is hidden (as Service does with the cluster). Only their ratio
        // to the car's own target is used, so no unit is needed
        const tp = (o, pre, k) => { const r = o && o[pre + k + 'H']; return G.isNum(r) && r < 65532 && r > 0 ? r : null; };
        let tyreSub = null;
        function watchTyres(on) {
            if (on && !tyreSub && ctx.signals && ctx.signals.watch) {
                tyreSub = Promise.resolve(ctx.signals.watch(TPMS, '1', {
                    statusTyrePressure: (v) => TYRES.forEach(([k]) => { x.p[k] = tp(v, 'actualValuePressureTyre', k); }),
                    statusTargetTyrePressure: (v) => TYRES.forEach(([k]) => { x.pt[k] = tp(v, 'targetPressureTyre', k); }),
                }, ctx.log, { pollMs: 10000 })).catch((e) => { ctx.log.warn('tyres: ' + (e && e.message || e)); return null; });
            }
            if (!on && tyreSub) {
                const w = tyreSub; tyreSub = null;
                w.then((r) => r && r.shutdown && r.shutdown()).catch(() => {});
            }
        }
        if (ui.onVisible) ui.onVisible((name, on) => { if (name === 'MAIN') { watchTyres(on); if (on) events++; } });
        if (!ui.isVisible || ui.isVisible('MAIN')) watchTyres(true);
        car.setRedline(engine.redline());
        engine.onChange(() => car.setRedline(engine.redline()));
        const gearbox = new Gearbox(ctx, ctx.log, () => ctx.ui.isVisible('MAIN')).start();
        // the gearbox oil: the unit's / the signal's, or in the demo one that follows the oil a little behind
        const gearT = (d) => (d.demo ? (G.isNum(d.oil) ? d.oil - 12 : null) : gearbox.temp());
        // the head unit sets its clock after start-up: wall-clock times can jump by hours, which
        // threw the trend lines across the screen. A steady clock only ever moves forward.
        const mono = () => { const h = process.hrtime(); return h[0] * 1000 + h[1] / 1e6; };

        /* ---------- turbo / downpipe heat balance (turbo_thermal.js, THERMAL.md) ---------- */
        const turbo = new TurboThermal({ litres: settings.get('engineL'), ambientFallback: settings.get('ambientC') });
        settings.onChange(() => { turbo.litres = settings.get('engineL'); turbo.ambientFallback = settings.get('ambientC'); });
        // the DME's own exhaust temperatures (dme_exhaust.js) correct the model's gas temperature; what
        // that has taught it belongs to this engine and its tune, so it is kept between drives
        const dme = new DmeExhaust({ signals: ctx.signals, log: ctx.log });
        const LEARNED = ctx.dataDir ? path.join(ctx.dataDir, 'dme_learned.json') : null;
        try {
            const v = JSON.parse(fs.readFileSync(LEARNED, 'utf8'));
            if (Array.isArray(v.learn) && v.learn.length === turbo.learn.length && v.learn.every(G.isNum)) turbo.learn = v.learn;
        } catch (e) { /* first drive, or nowhere to keep it */ }
        let learnedSaved = 0;
        const saveLearned = () => { if (LEARNED) try { fs.writeFileSync(LEARNED, JSON.stringify({ learn: turbo.learn.map((x) => Math.round(x * 10) / 10) })); } catch (e) { ctx.log.warn('save learned: ' + e); } };
        process.on('exit', () => { if (learnedSaved) saveLearned(); });
        // what the car's own readings said over the drives, to fit the model to: Settings > Turbo report as QR
        const report = new TurboReport({ version: ctx.spec && ctx.spec.version, file: ctx.dataDir ? path.join(ctx.dataDir, 'turbo_report.json') : null });
        let reportSaved = 0;
        process.on('exit', () => { if (reportSaved) report.save(); });
        if (ctx.settingsRow) {
            ctx.settingsRow({
                label: 'Turbo report as QR', value: 'What the car reports, for a phone camera',
                open: () => qrLogSheet({ title: 'Turbo report', plain: true, text: () => report.text({ answers: dme.answers(), learn: turbo.learn, dme: dme.state }), app: 'Warm-Up', version: ctx.spec && ctx.spec.version,
                    help: ['Point the phone camera at the code:', 'it reads as plain text, no app needed.', 'Several pages: one photo each.'] }),
            });
        }

        /* ---------- cluster badge: oil telltale on the instrument cluster ---------- */
        // Needs robertnisipeanu's cluster-render installed; a no-op without it (see CLUSTER.md).
        // Position + size are live-tunable (clusterX / clusterY / clusterSize settings) so the
        // spot can be dialled in on the car, then baked as the defaults.
        const lab = new SlotLab({ log: ctx.log });
        let badge = null, test = null;                 // test: the Test icon check under way
        const forced = () => !!test || !!lab.trial;     // the check and a trial show the icon whatever the oil
        const geom = () => ({ x: settings.get('clusterX'), y: settings.get('clusterY'), size: settings.get('clusterSize') });
        function badgeApply() {
            const on = settings.get('clusterBadge') || forced(), g = geom();
            // switched (back) on: a fresh start for the brief mode, or an icon already shown its
            // 10 s this warm-up would stay hidden and look broken
            if (on && !badge) { badge = new ClusterBadge({ app: 'warmup', x: g.x, y: g.y, size: g.size, log: ctx.log }); briefState = 'off'; }
            else if (!on && badge) { badge.close(); badge = null; }
            else if (badge) badge.setGeometry(g.x, g.y, g.size);      // live-tune position / size
            if (badge) badge.setTestCard(!!lab.trial);
        }
        // oil temperature -> which icon (never from demo data): cold below warm, hot at/above hot.
        // "clusterShow" limits which states show.
        function clusterState(d) {
            if (d.demo || !G.isNum(d.oil)) return 'off';
            const mode = settings.get('clusterShow');
            if (d.oil >= settings.get('hotOil')) return mode === 'cold' ? 'off' : 'hot';
            if (d.oil < settings.get('warmOil')) return mode === 'hot' ? 'off' : 'cold';
            return 'off';
        }
        // "clusterHold" brief: in its stock slot the icon hides the media widget, so it says its piece
        // and goes; hot oil comes back every few minutes, cold oil once per warm-up
        let briefState = 'off', briefAt = 0;
        function held(want, m) {
            if (settings.get('clusterHold') !== 'brief') return want;
            if (want === 'off') { briefState = 'off'; return 'off'; }
            if (want !== briefState) { briefState = want; briefAt = m; } else if (want === 'hot' && m - briefAt > BRIEF_AGAIN_MS) briefAt = m;
            return m - briefAt < BRIEF_MS ? want : 'off';
        }
        badgeApply();
        settings.onChange(badgeApply);
        process.on('exit', () => { if (lab.trial) lab.abort('app closed'); if (badge) badge.close(); });

        /* ---------- tracking ---------- */
        let dmeX = {};               // the DME's other readings (dme_exhaust.js EXTRA), null where not known
        let oilFuel = null;          // g of fuel the DME reckons is in the oil, as last read (the Cold starts tab)
        // the electric turbo coolant pump after a stop, as far as it is known (pumpState below)
        let pump = { fault: false, seen: null, on: false, left: 0 };
        let offAt = null, wasRun = false, planAtStop = null, pumpLast = null;
        const PUMP_MIN_S = 30, PUMP_MAX_S = 600;
        /**
         * The electric turbo coolant pump: whether it counts in the bearing's soak, and for how long.
         *   fault  the DME reports it faulty: never counted
         *   seen   what the DME says of it now; stopped, only what it has said SINCE the stop (a reading from
         *          before the stop says nothing about after it), null where it has said nothing
         *   on     counted in the model right now (engine off)
         *   left   s it is counted for in the look-ahead (turbo.pumpFor)
         * Running, the look-ahead asks "if switched off now": nothing by default (the worst case); by the setting,
         * the DME's own after-run time (nothing where it plans none), else a set time. Stopped: a pump seen running
         * counts whatever the setting, for the rest of the plan and never under half a minute more; a pump seen
         * stopped counts for nothing whatever the setting; where the car does not say, the setting decides, for
         * the rest of the plan - in the model as it runs and in the look-ahead alike.
         */
        function pumpState(d, m) {
            const running = G.isNum(d.rpm) && d.rpm > 300, count = settings.get('turboPump') === 'count';
            const fault = dmeX.pumpFault === 3, now = G.isNum(dmeX.pump) ? dmeX.pump > 5 : null;
            const plan = G.isNum(dmeX.afterRun) ? Math.min(dmeX.afterRun, PUMP_MAX_S) : null;
            if (running) {
                wasRun = true; offAt = null; pumpLast = null; planAtStop = plan;
                return { fault, seen: now, on: false, left: fault || !count ? 0 : plan !== null ? plan : turbo.k.pumpRun };
            }
            if (wasRun) { wasRun = false; offAt = m; }
            const at = dme.times().pump, since = offAt === null ? Infinity : (m - offAt) / 1000;
            const seen = now !== null && (offAt === null || (at !== null && at >= offAt)) ? now : null;
            if (seen !== null) pumpLast = seen;
            if (fault || pumpLast === false) return { fault, seen, on: false, left: 0 };
            const total = pumpLast ? (planAtStop > 0 ? planAtStop : turbo.k.pumpRun) : planAtStop !== null ? planAtStop : turbo.k.pumpRun;
            // (seen running: half a minute more at least; last seen running, or only hoped for: the rest of the plan)
            const left = seen ? Math.max(total - since, PUMP_MIN_S) : pumpLast || count ? Math.max(total - since, 0) : 0;
            return { fault, seen, on: left > 0, left };
        }
        const hist = [];             // [t, oil, coolant, rpm, speed, gearbox] every 5 s, 20 min; t = steady clock (mono)
        const thist = [];            // [t, housing, downpipe], the same
        const chist = [];            // [t, coolant, radiator outlet, effort %], the same: the Cooling tab's trend
        const power = [];            // [wall t, rpm, kW] every second, 3 min: the Ready? tab's cool-down chart
        let lastHist = 0, lastT = 0, lastM = 0, lastRealM = 0, lastLog = 0, lastKeep = 0, lastPow = 0;
        const QUIET_MS = 1000, STALE_MS = 10000, SETTLED_MS = 900000;
        const parked = (d) => !d.demo && G.isNum(d.speed) && d.speed < 1;
        /** One step of everything that follows the car: d its data, t the wall clock, m the steady clock (both ms). */
        function step(d, t, m) {
            // On the car: the steady clock, so the head unit's wall clock may jump as it likes and a car that sends
            // few samples loses no time (a second a step at most: a stalled clock never leaps). The demo replays
            // late steps with their own wall-clock times: there a step back counts as no time.
            const dt = d.demo ? (lastT ? G.clamp(t - lastT, 0, 250) / 1000 : 0) : (lastM ? G.clamp(m - lastM, 0, 1000) / 1000 : 0);
            lastT = t; lastM = m; steps++;
            let fresh = { cat: null, after: null };
            if (dme.want) dme.want(page === P.cool || page === P.cold);     // (Cold starts: the fuel in the oil)
            if (!d.demo) { dme.tick(G.isNum(d.rpm) && d.rpm > 300, m); fresh = dme.fresh(m); dmeX = dme.extra(m); } else dmeX = {};
            if (G.isNum(dmeX.oilFuel)) oilFuel = dmeX.oilFuel;
            pump = pumpState(d, m);
            turbo.pumpFor = pump.left;
            turbo.update(Object.assign({}, d, { catDme: fresh.cat, afterCatDme: fresh.after, pumpOn: pump.on }), dt);
            // long stopped, nothing changes any more: the report and the log need not be written every minute
            const settled = !turbo.running && (offAt === null || m - offAt > SETTLED_MS);
            if (!d.demo) report.sample(d, turbo, dmeX, dt, dme.times());
            if (!d.demo && !settled && m - reportSaved > 60000) { reportSaved = m; report.save(); }
            slowNow = !(G.isNum(d.speed) && d.speed >= 20);
            if (turbo.learning && m - learnedSaved > 60000) { learnedSaved = m; saveLearned(); }
            if (G.isNum(d.rpm) && m - lastPow > 1000) {
                lastPow = m; power.push([t, d.rpm, Math.max(0, G.isNum(d.torque) ? d.torque * d.rpm / 9549 : 0)]);
                while (power.length > 190) power.shift();
            }
            if (drives && !d.demo) drives.value('gearbox', gearbox.temp());
            if (m - lastHist > 5000 && (G.isNum(d.oil) || G.isNum(d.coolant))) {
                lastHist = m; hist.push([m, d.oil, d.coolant, d.rpm, d.speed, gearT(d)]);
                if (G.isNum(turbo.Th)) thist.push([m, turbo.Th, turbo.downpipe]);
                chist.push([m, d.coolant, dmeX.radOut, Cooling.effort(dmeX)]);
                while (chist.length > 240) chist.shift();
                while (hist.length > 240) hist.shift();
                while (thist.length > 240) thist.shift();
                histVer++;
            }
            // for checking it against a thermocouple, should anyone ever fit one
            if (G.isNum(turbo.Th) && m - lastLog > (settled ? 60000 : 5000)) {
                lastLog = m;
                ctx.log.info('turbo gas ' + (G.isNum(turbo.Tg) ? Math.round(turbo.Tg) : '-') + ' housing ' + Math.round(turbo.Th) + ' hot spot ' + Math.round(turbo.Thot) + ' wheel ' + Math.round(turbo.Tw) + ' downpipe ' + Math.round(turbo.downpipe) + ' (' + turbo.dpPart + ') lump ' + Math.round(turbo.Td) + ' pipe ' + Math.round(turbo.Tp)
                    + ' cat ' + Math.round(turbo.Tc) + ' dme ' + (G.isNum(turbo.catDme) ? Math.round(turbo.catDme) : '-') + ' (' + dme.state + ', learned ' + turbo.learn.map((x) => Math.round(x)).join('/') + ')'
                    + ' bearing ' + Math.round(turbo.Tb) + ' C, exhaust ' + turbo.qExh.toFixed(1) + ' in ' + turbo.qIn.toFixed(1) + ' out ' + turbo.qOut.toFixed(1)
                    + ' kW, soak ' + Math.round(turbo.soak) + ', rpm ' + Math.round(d.rpm || 0) + ' Nm ' + Math.round(d.torque || 0) + ' kmh ' + Math.round(d.speed || 0)
                    + ' boost ' + (G.isNum(d.boost) ? d.boost.toFixed(2) : '-') + (turbo.boostOk ? '' : '?') + ' amb ' + (G.isNum(d.ambient) ? Math.round(d.ambient) : '-')
                    + ' oil ' + (G.isNum(d.oil) ? Math.round(d.oil) : '-') + ' coolant ' + (G.isNum(d.coolant) ? Math.round(d.coolant) : '-') + ' flow ' + turbo.flow.toFixed(1) + ' g/s'
                    // what the DME says, to fit the model to this car: flaps, pump, air (kg/h / 3.6 = g/s), ...
                    + ' | dme ' + Object.keys(dmeX).map((k) => k + ' ' + (G.isNum(dmeX[k]) ? Math.round(dmeX[k] * 100) / 100 : '-')).join(' ') + ' pump ' + (pump.fault ? 'fault' : pump.seen === null ? 'unknown' : pump.seen ? 'on' : 'off') + (pump.on ? ' counted' : '') + ' for ' + Math.round(pump.left));
            }
            // Slot Lab: a trial only ever runs at a standstill, and runs out unless it is kept alive
            if (lab.trial) {
                if (!parked(d)) { lab.abort('Stopped: the car moved'); badgeApply(); } else if (m - lastKeep > LAB_KEEP_MS) { lastKeep = m; lab.keepAlive(); }
            }
            clusterTick(d, m);
        }
        car.onSample((d, t) => { const m = mono(); lastRealM = m; step(d, t, m); },
            () => { hist.length = 0; thist.length = 0; power.length = 0; histVer++; steps++; turbo.reset(); if (badge) badge.setState('off'); });
        // Parked with the engine off the car sends next to no samples, and the minutes after a stop are the ones the
        // bearing soaks in and the pump runs on in: without this the model, the DME reader and the screens stood
        // still there ("Turbo pump running on" for as long as nothing moved). So a clock, and every frame, carry on
        // with the car's last data once a second has gone by with no sample. (An rpm that has not been sent for ten
        // seconds is not a running engine, whatever it last said: a running engine's rpm never stands still.)
        function quiet() {
            const m = mono();
            if (!lastM || m - lastM < QUIET_MS) return;
            const d = car.data();
            if (!d || d.demo) return;
            step(m - lastRealM > STALE_MS && G.isNum(d.rpm) && d.rpm > 300 ? Object.assign({}, d, { rpm: 0, torque: 0 }) : d, Date.now(), m);
        }
        const quietTimer = setInterval(quiet, QUIET_MS);
        if (quietTimer.unref) quietTimer.unref();

        // The Test icon's end and the icon's state also run on a clock and on every frame, not only on the
        // car's samples: parked with the engine off the car sends next to none, and the Test icon then
        // never ended ("Watching" stuck, the icon forced on).
        function clusterTick(d, m) {
            if (test && m - test.at > TEST_MS) {
                lab.refresh();
                lab.finding = explain(test.before, snapshot(lab.slots), lab.seen);
                ctx.log.info('slot lab: ' + lab.finding);
                test = null; badgeApply();
            }
            // cluster telltale: cold below the warm threshold, hot at/above the hot threshold
            if (badge) badge.setState(forced() ? 'cold' : held(clusterState(d), m));
        }
        const clusterTimer = setInterval(() => clusterTick(car.data(), mono()), 1000);
        if (clusterTimer.unref) clusterTimer.unref();

        const F = () => settings.get('tempUnit') === 'f';
        const T = (c) => (G.isNum(c) ? (F() ? c * 9 / 5 + 32 : c) : null);
        const tU = () => (F() ? '°F' : '°C');

        /* ---------- cool-down: what the soak says ---------- */
        // secondsToSafe looks ahead with the model, so it is not done every frame
        let safeAt = -1e9, safeNow = null, safeIdle = null, soakStart = null, wheelStart = null;
        const coolingOn = () => settings.get('cooldown') && G.isNum(turbo.soak);
        // switching off is not safe while the bearing would soak over the limit, nor (coming to a stop or
        // parked) while the turbine wheel still holds a pull's heat: a hard pull moves the soak little
        let slowNow = true;
        const wheelWait = () => turbo.wheelHot && (slowNow || !turbo.running);
        const soaked = () => coolingOn() && (turbo.soak > settings.get('soakLimit') || wheelWait());
        function safeTimes(d) {
            const m = mono();
            if (m - safeAt < 2000) return;
            safeAt = m; events++;
            const limit = settings.get('soakLimit');
            safeNow = turbo.secondsToSafe(limit);
            safeIdle = turbo.secondsToSafe(limit, { rpm: 750, torque: 20, speed: 0, coolant: d.coolant, oil: d.oil, ambient: d.ambient });
        }
        /** The cool-down as the Ready? tab shows it: seconds of idling until switching off is safe, null when it is. */
        /** The electric turbo coolant pump as the DME reports it: is it running (null: the car does not say). */
        const pumpOn = () => (pump.fault ? false : pump.seen);
        /** A line about it and its colour, or null where the car says nothing: running on after a stop, or how long it will. */
        function pumpNote(t) {
            const on = pumpOn(), run = G.isNum(dmeX.afterRun) ? Math.round(dmeX.afterRun) : null;
            if (pump.fault) return ['Turbo pump: fault reported', t.crit];
            if (!turbo.running) return on === null ? null : on ? ['Turbo pump running on' + (run ? ' (' + shortTime(run) + ')' : ''), GO] : ['Turbo pump stopped', t.dim];
            if (run !== null) return run > 0 ? ['Turbo pump will run on ' + shortTime(run), GO] : ['Turbo pump: no run-on planned', t.dim];
            return on === null ? null : [on ? 'Turbo pump running' : 'Turbo pump off', t.dim];
        }
        let coolTop = 0;
        function coolFor(d) {
            if (!soaked()) { coolTop = 0; return null; }
            safeTimes(d);
            const left = G.isNum(safeIdle) ? safeIdle : Math.max(coolTop, 60);
            coolTop = Math.max(coolTop, left);
            return { left, need: coolTop, done: coolTop - left };
        }

        const limit = (oil) => limitFor(engine, settings, oil);

        /** deg C per minute over the last ~3 min (least squares) and the time it covers (ms). */
        const rates = {};            // idx -> [histVer, the result]: worked out when the history gets a point, not for every frame
        function measured(idx) {
            const c = rates[idx];
            if (c && c[0] === histVer) return c[1];
            const r = measure(idx);
            rates[idx] = [histVer, r];
            return r;
        }
        function measure(idx) {
            const last = hist.length ? hist[hist.length - 1][0] : 0;
            const pts = hist.filter((h) => G.isNum(h[idx]) && last - h[0] < 180000);
            if (pts.length < 4) return { rate: null, span: 0 };
            const n = pts.length, mx = pts.reduce((a, p) => a + p[0], 0) / n, my = pts.reduce((a, p) => a + p[idx], 0) / n;
            let num = 0, den = 0;
            pts.forEach((p) => { num += (p[0] - mx) * (p[idx] - my); den += (p[0] - mx) * (p[0] - mx); });
            return { rate: den ? num / den * 60000 : null, span: pts[n - 1][0] - pts[0][0] };
        }

        const lines = {};            // name -> [key, points]: a trend's points, worked out when its history gets a point
        function line(name, key, make) {
            const c = lines[name];
            if (c && c[0] === key) return c[1];
            const pts = make();
            lines[name] = [key, pts];
            return pts;
        }

        /**
         * Warm-up estimate for 'oil' / 'coolant': { state, min, rate, est }.
         * state: ready | warming | off (engine not running) | stalled (not getting warmer).
         * The typical rate is blended into the measured one over the first 2 minutes (est = mostly typical).
         */
        function eta(key, temp, target, d) {
            if (!G.isNum(temp)) return { state: 'none' };
            if (temp >= target) return { state: 'ready' };
            if (G.isNum(d.rpm) && d.rpm < 300) return { state: 'off' };
            const m = measured(HIST[key]);
            const typ = TYPICAL[key][G.isNum(d.speed) && d.speed > 10 ? 'drive' : 'idle'];
            const w = G.clamp(m.span / 120000, 0, 1);
            const rate = G.isNum(m.rate) ? w * m.rate + (1 - w) * typ : typ;
            if (w > 0.8 && rate < 0.15) return { state: 'stalled', rate };
            const min = (target - temp) / Math.max(0.15, rate);
            return { state: 'warming', min, rate, est: w < 0.5 };
        }

        /* ---------- drawing ---------- */
        // The bar gauges glide to a new value (kit/gauges.js: a spring under the key 'seg|x|y', moved on in every
        // frame it is drawn in). While one is on its way the page is drawn every frame, as it always was; so each
        // bar notes itself as it is drawn (bar: its spring and what it shows), and the frames that are not drawn
        // move the same springs on (glide, in pageSig): a bar starts its glide in the frame its value changes.
        let bars = [];
        const OF = { oil: (d) => d.oil, coolant: (d) => d.coolant, gearbox: (d) => gearT(d), housing: () => turbo.Th, downpipe: () => turbo.downpipe };
        const bar = (x, y, of) => { bars.push(['seg|' + x + '|' + y, of]); };
        const glide = (d) => bars.map((b) => G.smooth(b[0], T(b[1](d)))).join(',');
        /**
         * Temperature as a tach bar (Redline style), 0-150 deg C in 10 deg segments in the tach colours
         * (blue -> purple -> red at 120 deg C, solid red above); cold / warn / crit zones tint the
         * track, green mark where it counts as warm.
         */
        function gauge(cv, t, y, h, val, label, warm, of) {
            const st = F() ? 18 : 10;
            bar(24, y, of);
            G.segBar(cv, t, 24, y, 880, h, {
                label, value: T(val), unit: tU(), decimals: 0, min: T(0), max: T(150), step: st, scale: { every: st * 2.5 },
                zones: [{ from: T(120), to: T(135), color: 'warn' }, { from: T(135), to: T(160), color: 'crit' }],
                ramp: 'hot', limit: T(120), marks: [{ value: T(warm), color: GO }],
            });
        }

        /** The same in a lower panel (three of them with the gearbox): a thinner bar, smaller scale and number. */
        function gaugeSmall(cv, t, y, h, val, label, warm, of) {
            const p = G.panel(cv, t, 24, y, 880, h, label), st = F() ? 18 : 10, v = T(val);
            const uw = cv.textWidth(' ' + tU(), 22);
            cv.text(G.isNum(v) ? String(Math.round(v)) : '--', 880 - uw, y + 48, 48, G.isNum(v) ? t.text : t.dim, { align: 'right', font: 'num' });
            cv.text(' ' + tU(), 880, y + 48, 22, t.dim, { align: 'right' });
            bar(48, y + 66, of);
            G.segBar(cv, t, 48, y + 66, 832, p.h - 66 - 44, {
                panel: false, value: v, min: T(0), max: T(150), step: st, scale: { every: st * 2.5, size: 20, labelY: 40, tick: 8 },
                zones: [{ from: T(120), to: T(135), color: 'warn' }, { from: T(135), to: T(160), color: 'crit' }],
                ramp: 'hot', limit: T(120), marks: [{ value: T(warm), color: GO }],
            });
        }

        /** One "ready in" row: label + target, big minutes (or the state), a reason on the right. */
        function etaRow(cv, t, y, label, e, target) {
            cv.text(label, 952, y, 22, t.dim, { font: 'bold', spacing: 0.3 });
            let big, col = t.text, right = '', unit = '';
            if (e.state === 'ready') { big = 'Ready'; col = GO; }
            else if (e.state === 'off') { big = 'Engine off'; col = t.dim; right = 'electric driving'; }
            else if (e.state === 'stalled') { big = 'Not warming'; col = t.warn; right = 'drive to warm up'; }
            else if (e.state === 'warming') { big = e.min > 60 ? '>60' : '~' + Math.max(1, Math.round(e.min)); unit = 'min'; }
            else { big = '--'; col = t.dim; }
            // the large number font has digits and a few letters only: words in bold, minutes in num + 'min'
            const bw = cv.text(big, 952, y + 50, unit ? 52 : 40, col, { font: unit || big === '--' ? 'num' : 'bold', spacing: unit ? 0 : 0.3 });
            if (unit) cv.text(unit, 960 + bw, y + 50, 26, t.dim);
            if (right) cv.text(right, 1552, y + 48, 24, t.dim, { align: 'right' });
            cv.text('target ' + Math.round(T(target)) + tU(), 1552, y, 22, t.dim, { align: 'right' });
        }

        /* The Cold starts tab: the three counts, the latest starts, Reset. */
        function renderCold(cv, t) {
            const st = cs.stats(), pct = (n) => (st.starts ? Math.round(n * 100 / st.starts) + ' %' : '');
            const since = new Date(st.since), two = (n) => (n < 10 ? '0' : '') + n;
            // the DME's own estimate of petrol and alcohol in the oil: what cold starts and short trips leave there
            const fuelTxt = oilFuel === null ? '--' : oilFuel < 10 ? oilFuel.toFixed(1) : String(Math.round(oilFuel));
            [['Engine starts', st.starts, '', t.text], ['With cold oil', st.cold, 'under ' + Math.round(T(COLD_C)) + tU() + '  ' + pct(st.cold), t.cold],
                ['Cold and revved', st.revved, 'past the safe rev limit  ' + pct(st.revved), t.warn],
                ['Fuel in the oil', fuelTxt, oilFuel === null ? 'read with the engine running' : 'grams, the engine unit\'s estimate', t.text]].forEach(([label, n, note, col], i) => {
                const x = 24 + i * 392;
                G.panel(cv, t, x, 44, 376, 180, null);
                cv.text(label, x + 24, 86, 22, t.dim, { font: 'bold', spacing: 0.3 });
                cv.text(String(n), x + 24, 172, 72, n && n !== '--' ? col : t.dim, { font: 'num' });
                if (i === 3 && oilFuel !== null) cv.text('g', x + 30 + cv.textWidth(String(n), 72, { font: 'num' }), 172, 26, t.dim);
                cv.text(note, x + 24, 206, 20, t.dim);
            });
            const lp = G.panel(cv, t, 24, 240, 1552, 272, 'Latest starts');
            const rows = st.last || [];
            if (!rows.length) cv.text('Counted from the next engine start', 48, 330, 24, t.dim);
            rows.slice(0, 4).forEach((r, i) => {
                const at = new Date(r.at), y = 316 + i * 44;
                cv.text(at.getDate() + '.' + two(at.getMonth() + 1) + '.  ' + at.getHours() + ':' + two(at.getMinutes()), 48, y, 24, t.text);
                cv.text('oil ' + Math.round(T(r.oil)) + tU(), 360, y, 24, r.cold ? t.cold : t.text, { font: 'bold' });
                cv.text(r.revved ? 'revved cold' : r.cold ? 'cold start' : '', 560, y, 24, r.revved ? t.warn : t.dim);
            });
            cv.text('since ' + since.getDate() + '.' + two(since.getMonth() + 1) + '.' + since.getFullYear(), 1552, 300, 22, t.dim, { align: 'right' });
            G.button(cv, t, 1336, 240 + lp.h - 70, 216, 50, 'Reset', () => { cs.reset(); return render(); }, { key: 'reset', confirm: true });
        }

        /** The same, on one line (three of them with the gearbox): label and target left, minutes / state right. */
        function etaLine(cv, t, y, label, e, target) {
            cv.text(label, 952, y, 22, t.dim, { font: 'bold', spacing: 0.3 });
            cv.text('target ' + Math.round(T(target)) + tU(), 952, y + 26, 20, t.dim);
            let big, col = t.text, unit = '';
            if (e.state === 'ready') { big = 'Ready'; col = GO; }
            else if (e.state === 'off') { big = 'Engine off'; col = t.dim; }
            else if (e.state === 'stalled') { big = 'Not warming'; col = t.warn; }
            else if (e.state === 'warming') { big = e.min > 60 ? '>60' : '~' + Math.max(1, Math.round(e.min)); unit = 'min'; }
            else { big = '--'; col = t.dim; }
            const ux = unit ? 1552 - cv.textWidth(unit, 24) : 1552;
            cv.text(big, unit ? ux - 8 : 1552, y + 22, unit ? 44 : 32, col, { align: 'right', font: unit || big === '--' ? 'num' : 'bold', spacing: unit ? 0 : 0.3 });
            if (unit) cv.text(unit, 1552, y + 22, 24, t.dim, { align: 'right' });
        }

        /** Seconds as the status panel shows them. */
        const shortTime = (s) => (s >= 90 ? '~' + Math.round(s / 60) + ' min' : '~' + Math.max(5, Math.round(s / 5) * 5) + ' s');

        /** The Warm-up tab's status line and its colour (a theme colour's name, or 'go'). */
        function warmState(d, gb, hasGb, warm, warmG, cooling) {
            // ready: the oil warm, and the gearbox oil too where the car tells it
            const gbCold = hasGb && gb < warmG, gbHot = hasGb && gb > GEAR_HOT;
            const ready = G.isNum(d.oil) && d.oil >= warm && !gbCold;
            const hot = G.isNum(d.oil) && d.oil > 125;
            let st, col;
            if (!G.isNum(d.oil)) { st = 'No oil temp'; col = 'dim'; }
            else if (hot) { st = 'Oil hot - ease off'; col = 'crit'; }
            else if (gbHot) { st = 'Gearbox hot - ease off'; col = 'crit'; }
            else if (cooling) { st = 'Turbo cool-down'; col = 'warn'; }
            else if (ready) { st = 'Ready'; col = 'go'; }
            else if (d.oil >= warm && gbCold) { st = 'Gearbox warming up'; col = 'warn'; }
            else if (d.oil >= warm - 20) { st = 'Warming up'; col = 'warn'; }
            else { st = 'Cold'; col = 'cold'; }
            // stopped, and the car says its electric pump is still cooling the turbo
            if (!cooling && !hot && !gbHot && G.isNum(d.oil) && !turbo.running && pumpOn()) { st = 'Turbo pump running on'; col = 'cold'; }
            return { st, col, ready };
        }
        /** The 'Ready' box breathes: its glow at this moment. */
        const readyGlow = (now) => withAlpha(GO, 0.15 + 0.1 * Math.sin(now / 400));

        /*
         * A frame only when there is something new to show. The loop looks 60 times a second (the head unit's
         * processor is a small one), and most of the time the page would come out exactly as it stands: the
         * temperatures move a degree every few seconds. So everything the page on screen is drawn from is put in
         * one line (pageSig), and the page is drawn again only when that line has changed: a new value shows in the
         * very next frame, as before, and a picture that stands is not worked out again. null: the page moves by
         * itself (a fan turning, a chart that runs with the clock) and is drawn every frame.
         * Every value a page reads when it is drawn has to be in its line; what the model works out is covered by
         * 'steps' (it changes only in step()), a setting, the layout and a pressed button by 'events'.
         */
        let shownSig = null, shownAt = -1e9, flashUntil = -1e9;
        const flips = [];                // when a button pressed on the page changes back by itself (kit/gauges.js: its "Confirm" runs out after 5 s)
        const IDLE_DRAW_MS = 400;        // a page that stands is drawn again this often all the same
        const lowRpm = (d) => G.isNum(d.rpm) && d.rpm < 300, moving = (d) => G.isNum(d.speed) && d.speed > 10;      // (what eta() takes from them)
        function pageSig(d, now) {
            const base = page + '|' + events + '|' + (d.demo ? 1 : 0) + '|';
            if (drives && page === P.drives) {
                const real = drives.drives(), d0 = real[0];
                return base + [dview, sel, markSel, !!armed && now - armed <= CONFIRM_MS, real.length, d0 ? JSON.stringify(d0) + drives.trace(d0.at).length : '', markList(d).length].join('|');
            }
            if (cs && page === P.cold) {
                const st = cs.stats();
                return base + [st.starts, st.cold, st.revved, st.since, oilFuel, (st.last || []).slice(0, 4).map((r) => r.at + ',' + r.oil + ',' + r.cold + ',' + r.revved).join(';')].join('|');
            }
            if (page === P.ready) {
                if (soaked()) return null;                 // the cool-down's chart runs with the clock
                return base + [d.oil, d.coolant, gearT(d), d.ambient, x.soc12, x.range, x.fuel, TYRES.map(([k]) => x.p[k] + '/' + x.pt[k]).join(','), lowRpm(d), moving(d), histVer].join('|');
            }
            if (page === P.turbo) {
                // (the times to "safe" are worked out every 2 s where the page shows them: as it does itself when drawn)
                if (!(G.isNum(turbo.Th) && !turbo.running) && soaked()) safeTimes(d);
                return base + steps + '|' + dme.state + '|' + events + '|' + glide(d);
            }
            if (page === P.cool || page === P.cluster) return null;       // a fan and pumps turning; the cluster's slots, watched
            const gb = gearT(d), cooling = soaked();
            if (cooling) safeTimes(d);
            const st = warmState(d, gb, G.isNum(gb), settings.get('warmOil'), settings.get('warmGearbox'), cooling).st;
            return base + [d.oil, d.coolant, gb, limit(d.oil), engine.redline(), lowRpm(d), moving(d), cooling ? steps : '', turbo.running, pump.fault, pump.seen, histVer,
                st === 'Ready' ? readyGlow(now)[3] : '', events, glide(d)].join('|');
        }
        /** The loop's frame: drawn only when the page has something new. */
        const frame = () => render(true);
        function render(ifNew) {
            quiet();
            const t = ctx.theme(), d = car.data(), now = Date.now(), m = mono();
            clusterTick(d, m);
            while (flips.length && m >= flips[0]) { flips.shift(); events++; }
            const sig = pageSig(d, now);
            if (ifNew === true && sig !== null && sig === shownSig && m >= flashUntil && m - shownAt < IDLE_DRAW_MS) return null;
            shownSig = sig; shownAt = m; bars = [];
            const cv = ctx.canvas(W, H).clear(t.bg);
            if (drives && page === P.drives) {
                renderDrives(cv, t, d);
                G.frame(cv, t, TABS, P.drives, [(d.demo && !drives.drives().length) && { text: 'DEMO' }, drives.drives()[0] && drives.drives()[0].live && { text: 'Driving', color: GO }]);
                return ui.image('MAIN_GFX', cv);
            }
            if (cs && page === P.cold) {
                renderCold(cv, t);
                G.frame(cv, t, TABS, P.cold, [d.demo && { text: 'DEMO' }]);
                return ui.image('MAIN_GFX', cv);
            }
            if (page === P.ready) {
                renderReady(cv, t, d, now);
                G.frame(cv, t, TABS, P.ready, [d.demo && { text: 'DEMO' }]);
                return ui.image('MAIN_GFX', cv);
            }
            if (page === P.turbo) {
                drawTurbo(cv, t, d);
                G.frame(cv, t, TABS, P.turbo, [d.demo && { text: 'DEMO' }]);
                return ui.image('MAIN_GFX', cv);
            }
            if (page === P.cool) {
                drawCooling(cv, t, d);
                G.frame(cv, t, TABS, P.cool, [d.demo && { text: 'DEMO' }]);
                return ui.image('MAIN_GFX', cv);
            }
            if (page === P.cluster) {
                drawCluster(cv, t, d);
                G.frame(cv, t, TABS, P.cluster, [d.demo && { text: 'DEMO' }]);
                return ui.image('MAIN_GFX', cv);
            }
            const warm = settings.get('warmOil'), warmC = settings.get('warmCoolant');
            // the room below the page (on the car, with no bar under it): half to each gauge; the coolant
            // panel ends at the page's bottom, and G.panel adds the room back to it
            const room = G.pageBottom(cv) - G.BOTTOM, half = Math.round(room / 2);
            const gb = gearT(d), warmG = settings.get('warmGearbox'), hasGb = G.isNum(gb);
            if (hasGb) {
                // three gauges in the room of two: the room below the page in thirds, so the three bars are the same
                // height (the last panel is stretched by all of it, so it gives two thirds back here)
                const third = Math.round(room / 3);
                gaugeSmall(cv, t, G.TOP, 144 + third, d.oil, 'Oil', warm, OF.oil);
                gaugeSmall(cv, t, G.TOP + 161 + third, 144 + third, d.coolant, 'Coolant', warmC, OF.coolant);
                gaugeSmall(cv, t, G.TOP + 322 + 2 * third, 145 - 2 * third, gb, 'Gearbox oil', warmG, OF.gearbox);
            } else {
                gauge(cv, t, G.TOP, 225 + half, d.oil, 'Oil', warm, OF.oil);
                gauge(cv, t, G.TOP + 242 + half, 225 - half, d.coolant, 'Coolant', warmC, OF.coolant);
            }

            // ---- status panel
            const sp = G.panel(cv, t, 928, 44, 648, 468, null);
            const lim = limit(d.oil);
            const cooling = soaked();
            const ws = warmState(d, gb, hasGb, warm, warmG, cooling), st = ws.st, col = ws.col === 'go' ? GO : t[ws.col];
            const ready = ws.ready;
            cv.roundRect(952, 70, 600, 60, 10, withAlpha(col, 0.22));
            if (st === 'Ready') cv.roundRect(952, 70, 600, 60, 10, readyGlow(now));
            cv.text(st, 1252, 114, st.length > 14 ? 30 : 38, col, { align: 'center', font: 'bold', spacing: 0.3 });

            if (cooling) {
                // the bearing housing would soak over the limit: how long until it would not
                safeTimes(d);
                if (soakStart === null) soakStart = turbo.soak;
                soakStart = Math.max(soakStart, turbo.soak);
                const eo = eta('oil', d.oil, warm, d);
                const line = eo.state === 'ready' ? 'Oil warm' : eo.state === 'warming' ? 'Oil ready in ~' + Math.max(1, Math.round(eo.min)) + ' min'
                    : eo.state === 'off' ? 'Engine off - oil not warming' : eo.state === 'stalled' ? 'Oil not warming' : '';
                cv.text(line, 952, 170, 24, eo.state === 'ready' ? GO : t.dim, { font: 'bold' });
                const pn = pumpNote(t);
                if (pn) cv.text(pn[0], 1552, 170, 22, pn[1], { align: 'right', font: 'bold' });
                cv.text(turbo.running ? 'If you switch off now' : 'Switched off', 952, 210, 22, t.dim, { font: 'bold', spacing: 0.3 });
                const why = turbo.soak > settings.get('soakLimit') ? 'bearing soaks to ' + Math.round(T(turbo.soak)) + tU() : 'turbine wheel ' + Math.round(T(turbo.Tw)) + tU() + ' from the pull';
                cv.text(why, 1552, 210, 22, t.warn, { align: 'right', font: 'bold' });
                const left = G.isNum(safeIdle) ? safeIdle : null;
                if (!turbo.running && pumpOn()) cv.text('Pump on', 952, 284, 52, GO, { font: 'bold' });     // (idle seconds mean nothing now)
                else {
                    const lw = cv.text(left === null ? '--' : String(Math.ceil(left)), 952, 289, 80, t.text, { font: 'num' });
                    if (left !== null) cv.text('s', 962 + lw, 289, 30, t.dim);
                }
                cv.text(!turbo.running ? (pumpOn() ? 'engine off: the pump is cooling it' : 'engine off: idling would cool it') : !G.isNum(safeNow) ? 'at idle: this pace keeps it hot' : shortTime(safeNow) === shortTime(left === null ? 0 : left) ? 'keep it gentle' : 'at idle, ' + shortTime(safeNow) + ' like this', 1552, 262, 24, t.text, { align: 'right', font: 'bold' });
                // progress: of the soak towards the limit, or of the wheel towards idle heat
                wheelStart = wheelStart === null ? turbo.Tw : Math.max(wheelStart, turbo.Tw);
                const off = turbo.k.wheelOff, fs = soakStart - settings.get('soakLimit') > 0 ? G.clamp((soakStart - turbo.soak) / (soakStart - settings.get('soakLimit')), 0, 1) : 1;
                const fw = wheelStart > off ? G.clamp((wheelStart - turbo.Tw) / (wheelStart - off), 0, 1) : 1, f = Math.min(fs, fw);
                cv.roundRect(952, 303, 600, 12, 6, t.track);
                if (f > 0) cv.rampRect(952, 303, Math.max(12, 600 * f), 12, 6, [t.warn, GO], 952, 600);
            } else if (hasGb) {
                soakStart = null; wheelStart = null;
                etaLine(cv, t, 166, 'Oil ready in', eta('oil', d.oil, warm, d), warm);
                etaLine(cv, t, 226, 'Coolant ready in', eta('coolant', d.coolant, warmC, d), warmC);
                etaLine(cv, t, 286, 'Gearbox ready in', eta('gearbox', gb, warmG, d), warmG);
            } else {
                soakStart = null; wheelStart = null;
                etaRow(cv, t, 170, 'Oil ready in', eta('oil', d.oil, warm, d), warm);
                etaRow(cv, t, 255, 'Coolant ready in', eta('coolant', d.coolant, warmC, d), warmC);
            }

            // ---- safe rev limit (always) + trend
            const red = engine.redline(), fl = lim ? lim / red : 0;
            cv.text('Safe rev limit', 952, 350, 22, t.dim, { font: 'bold', spacing: 0.3 });
            cv.text(lim ? lim + ' rpm' : '---- rpm', 1552, 352, 26, ready ? GO : t.text, { align: 'right', font: 'bold' });
            cv.roundRect(1160, 340, 230, 8, 4, t.track);
            if (fl > 0) cv.roundRect(1160, 340, 230 * fl, 8, 4, ready ? GO : col);

            // trend: last minutes (steady clock, see mono) + up to 5 min projected; nothing is drawn outside the graph
            // (it grows with the status panel where that goes on down to the screen's bottom)
            const gx = 952, gy = 398, gw = 600, gh = 90 + sp.h - 468, nowX = gx + gw - 90;
            const now0 = hist.length ? hist[hist.length - 1][0] : mono();
            const span = G.clamp(hist.length ? now0 - hist[0][0] : 0, 300000, 1200000);
            const ahead = 300000;                                  // projection: up to 5 min ahead
            const lo = 0, hi = 140;
            const X = (ts) => nowX - ((now0 - ts) / span) * (gw - 90), Y = (c) => gy + gh - (G.clamp(c, lo, hi) - lo) / (hi - lo) * gh;
            cv.fillRect(gx, gy - 20, 22, 4, t.oil || t.accent); cv.text('Oil', gx + 30, gy - 11, 20, t.dim, { font: 'bold' });
            cv.fillRect(gx + 100, gy - 20, 22, 4, t.cold); cv.text('Coolant', gx + 130, gy - 11, 20, t.dim, { font: 'bold' });
            if (hasGb) { cv.fillRect(gx + 250, gy - 20, 22, 4, GEAR_C); cv.text('Gearbox', gx + 280, gy - 11, 20, t.dim, { font: 'bold' }); }
            cv.fillRect(gx, Y(warm), gw, 1, withAlpha(GO, 0.5));
            cv.text(String(Math.round(T(warm))), gx + gw + 4, Y(warm) + 7, 20, GO);
            cv.fillRect(nowX, gy, 1, gh, withAlpha(t.tick, 0.5));       // "now"
            [[1, t.oil || t.accent, 'oil', warm, d.oil], [2, t.cold, 'coolant', warmC, d.coolant]].concat(hasGb ? [[5, GEAR_C, 'gearbox', warmG, gb]] : []).forEach(([i, c, key, target, cur]) => {
                const pts = line('warm' + i, histVer + '|' + gh, () => hist.filter((h) => G.isNum(h[i])).map((h) => [X(h[0]), Y(h[i])]).filter((p) => p[0] >= gx && p[0] <= nowX + 0.5));
                if (pts.length > 1) cv.polyline(pts, 3, c);
                // projection to the target, dashed
                const e = eta(key, cur, target, d);
                if (e.state === 'warming' && pts.length) {
                    const x0 = nowX, y0 = Y(cur), mins = Math.min(e.min, ahead / 60000);
                    const x1 = x0 + (mins * 60000 / ahead) * 90, y1 = Y(cur + e.rate * mins);
                    for (let k = 0; k < 6; k++) {
                        const a = k / 6, b = (k + 0.5) / 6;
                        cv.line(x0 + (x1 - x0) * a, y0 + (y1 - y0) * a, x0 + (x1 - x0) * b, y0 + (y1 - y0) * b, 2, withAlpha(c, 0.8));
                    }
                }
            });
            cv.fillRect(gx, gy + gh, gw, 1, withAlpha(t.tick, 0.5));
            G.frame(cv, t, TABS, P.warm, [d.demo && { text: 'DEMO' }]);     // G20-style frame
            return ui.image('MAIN_GFX', cv);
        }

        /** Hot metal as a bar: 0-1000 deg C, the housing's limit in the warn and crit zones. */
        function hotBar(cv, t, y, h, val, label, of) {
            const st = F() ? 180 : 100;
            bar(24, y, of);
            G.segBar(cv, t, 24, y, 880, h, {
                label, value: T(val), unit: tU(), decimals: 0, min: T(0), max: T(1000), step: st, scale: { every: st * 2 },
                zones: [{ from: T(750), to: T(900), color: 'warn' }, { from: T(900), to: T(1100), color: 'crit' }],
                ramp: 'hot', limit: T(900),
            });
        }
        const kw = (v) => (G.isNum(v) ? v.toFixed(v < 10 ? 1 : 0) + ' kW' : '-- kW');

        function drawTurbo(cv, t, d) {
            const room = G.pageBottom(cv) - G.BOTTOM, half = Math.round(room / 2);
            // (the title is part of a cached panel image: keep it to two fixed texts, the average goes beside it)
            // the housing as a thermometer on its outside reads it; the hot spot inside (where the gas
            // turns into the volute) is what glows first under a pull
            const title = turbo.glowing ? 'Turbo housing: GLOWING' : 'Turbo housing (estimate)';
            hotBar(cv, t, G.TOP, 225 + half, turbo.Th, title, OF.housing);
            if (G.isNum(turbo.Thot)) cv.text('inside: hottest wall ' + Math.round(T(turbo.Thot)) + tU() + ', turbine wheel ' + Math.round(T(turbo.Tw)) + tU(), 24 + 18 + cv.textWidth(title, 26) + 28, G.TOP + 42, 22, turbo.glowing || turbo.wheelHot ? t.warn : t.dim);
            // the downpipe holds the catalyst: the bar is its hottest part, the pipe or the brick
            const dpTitle = turbo.pipeGlowing ? 'Downpipe: GLOWING' : 'Downpipe + cat (estimate)';
            hotBar(cv, t, G.TOP + 242 + half, 225 - half, turbo.downpipe, dpTitle, OF.downpipe);
            if (G.isNum(turbo.Tc)) {
                const cat = G.isNum(turbo.catDme) ? 'catalyst ' + Math.round(T(turbo.catDme)) + tU() + ' (DME)' : 'catalyst ~' + Math.round(T(turbo.Tc)) + tU();
                cv.text('pipe ' + Math.round(T(turbo.Tp)) + tU() + ', ' + cat, 24 + 18 + cv.textWidth(dpTitle, 26) + 28, G.TOP + 242 + half + 42, 22, t.dim);
            }

            const sp = G.panel(cv, t, 928, 44, 648, 468, null);
            const have = G.isNum(turbo.Th), net = turbo.qIn - turbo.qOut;
            let st, col;
            if (!have) { st = 'Waiting for the car'; col = t.dim; }
            else if (!turbo.running && pumpOn()) { st = 'Engine off - pump cooling'; col = GO; }
            else if (!turbo.running) { st = 'Engine off - soaking'; col = t.warn; }
            else if (turbo.fuelCut) { st = 'Overrun - cool air through'; col = GO; }
            else if (net > 0.4) { st = 'Taking on heat'; col = t.warn; }
            else if (net < -0.4) { st = 'Shedding heat'; col = GO; }
            else { st = 'In balance'; col = t.text; }
            cv.roundRect(952, 62, 600, 54, 10, withAlpha(col, 0.22));
            cv.text(st, 1252, 100, st.length > 18 ? 26 : 32, col, { align: 'center', font: 'bold', spacing: 0.3 });

            const row = (y, label, value, c) => {
                cv.text(label, 952, y, 22, t.dim, { font: 'bold', spacing: 0.3 });
                cv.text(value, 1552, y + 1, 28, c || t.text, { align: 'right', font: 'bold' });
            };
            const src = d.demo ? '' : turbo.learning ? ' (DME-corrected)' : dme.state === 'no answer' ? ' (DME silent)' : ' (estimate)';
            row(156, 'Exhaust gas' + src, G.isNum(turbo.Tg) ? '~' + Math.round(T(turbo.Tg)) + tU() : '--');
            row(192, 'Heat leaving in the exhaust', kw(turbo.qExh));
            row(228, 'Going into turbo + downpipe', kw(turbo.qIn), t.warn);
            row(264, 'Being rejected', kw(turbo.qOut), GO);
            cv.text('radiation ' + turbo.qRad.toFixed(1) + '  air ' + turbo.qAir.toFixed(1) + '  coolant ' + turbo.qCool.toFixed(1) + ' kW', 1552, 290, 20, t.dim, { align: 'right' });
            // what the car itself says about the cooling, where its DME answers: grille flaps and fan here, the pump below
            const air2 = [];
            if (G.isNum(dmeX.flap)) air2.push('Flaps ' + Math.round(dmeX.flap) + '\u00B0');
            if (G.isNum(dmeX.fan)) air2.push(dmeX.fan > 1 ? 'fan ' + Math.round(dmeX.fan) + '%' : 'fan off');
            if (air2.length) cv.text(air2.join('  '), 952, 290, 20, t.dim);
            const pn = pumpNote(t);
            if (pn) cv.text(pn[0].replace('Turbo pump', 'Pump') + (turbo.running && pumpOn() !== null && G.isNum(dmeX.afterRun) ? (pumpOn() ? ', on now' : '') : ''), 952, 387, 20, pn[1], { font: 'bold' });

            // cool-down
            const limitC = settings.get('soakLimit');
            if (have && !turbo.running) {
                // switched off: nothing left to advise, only what it is heading for and whether the pump is on it
                const over = G.isNum(turbo.soak) && turbo.soak > limitC;
                row(328, 'Bearing will peak at', G.isNum(turbo.soak) ? Math.round(T(turbo.soak)) + tU() : '--', over ? t.warn : GO);
                cv.text(!G.isNum(turbo.soak) ? '' : pump.fault ? 'pump fault: not counted' : pumpOn() ? 'the pump is cooling it' : pumpOn() === false ? 'pump not running' : over ? 'over ' + Math.round(T(limitC)) + tU() : 'under ' + Math.round(T(limitC)) + tU(), 1552, 354, 22, over ? t.warn : GO, { align: 'right', font: 'bold' });
            } else if (soaked()) {
                safeTimes(d);
                row(328, 'Bearing if off now', Math.round(T(turbo.soak)) + tU(), t.warn);
                const here = G.isNum(safeNow) && shortTime(safeNow) !== (G.isNum(safeIdle) ? shortTime(safeIdle) : '') ? ', ' + shortTime(safeNow) + ' like this' : '';
                cv.text(G.isNum(safeIdle) ? 'safe in ' + shortTime(safeIdle) + ' idling' + here : 'ease off to cool it', 1552, 354, 22, t.warn, { align: 'right', font: 'bold' });
            } else {
                row(328, 'Bearing if off now', G.isNum(turbo.soak) ? Math.round(T(turbo.soak)) + tU() : '--', GO);
                cv.text(!have ? '' : 'under ' + Math.round(T(limitC)) + tU() + ': OK to switch off', 1552, 354, 22, GO, { align: 'right', font: 'bold' });
            }

            // trend: housing and downpipe, last minutes
            const gx = 952, gy = 398, gw = 600, gh = 90 + sp.h - 468;
            const now0 = thist.length ? thist[thist.length - 1][0] : mono();
            const span = G.clamp(thist.length ? now0 - thist[0][0] : 0, 300000, 1200000);
            const X = (ts) => gx + gw - ((now0 - ts) / span) * gw, Y = (c) => gy + gh - G.clamp(c / 1000, 0, 1) * gh;
            cv.fillRect(gx + 300, gy - 20, 22, 4, t.oil || t.accent); cv.text('Housing', gx + 330, gy - 11, 20, t.dim, { font: 'bold' });
            cv.fillRect(gx + 450, gy - 20, 22, 4, t.cold); cv.text('Downpipe', gx + 480, gy - 11, 20, t.dim, { font: 'bold' });
            [[1, t.oil || t.accent], [2, t.cold]].forEach(([i, c]) => {
                const pts = line('turbo' + i, histVer + '|' + gh, () => thist.filter((h) => G.isNum(h[i])).map((h) => [X(h[0]), Y(h[i])]).filter((p) => p[0] >= gx));
                if (pts.length > 1) cv.polyline(pts, 3, c);
            });
            cv.fillRect(gx, gy + gh, gw, 1, withAlpha(t.tick, 0.5));
        }

        /* ---------- cooling page: what the car is doing to get rid of heat, as its DME says it ---------- */
        /** A grille flap from the side: slats on end shut, lying flat open. */
        function slats(cv, t, x, y, h, open, c) {
            const n = 5, pitch = h / n, a = (open === null ? 0 : open / 100) * Math.PI / 2, len = pitch * 0.96;
            for (let i = 0; i < n; i++) {
                const cy = y + pitch * (i + 0.5), dx = Math.sin(a) * len / 2, dy = Math.cos(a) * len / 2;
                cv.line(x - dx, cy - dy, x + dx, cy + dy, 7, c);
            }
        }
        /** Air on its way in: more and brighter streaks the more gets through. */
        function airIn(cv, t, x0, x1, y, h, share) {
            if (!(share > 0.03)) return;
            const n = 3, ph = (mono() / 900) % 1;
            for (let i = 0; i < n; i++) {
                const yy = y + h * (i + 0.5) / n, off = ((ph + i / n) % 1) * (x1 - x0 - 50);
                cv.line(x0 + off, yy, x0 + off + 50, yy, 3, withAlpha(t.cold, 0.25 + 0.6 * share));
            }
        }
        /** An electric coolant pump: the housing with its outlet, the impeller turning as fast as it is driven. */
        function pumpTile(cv, t, x, y, name, fault, drive, temp, amp, after, run) {
            const w = 294, h = 86, on = !fault && G.isNum(drive) && drive > 5, c = fault ? t.crit : on ? GO : t.dim;
            cv.roundRect(x, y, w, h, 10, withAlpha(t.text, 0.05));
            const cx = x + 44, cy = y + 46, r = 27;
            cv.fillRect(cx, cy - r, r + 12, 12, withAlpha(c, on ? 0.9 : 0.6));                  // the outlet, off the top of the housing
            cv.arc(cx, cy, r - 5, r, 0, 360, withAlpha(c, on ? 0.9 : 0.6));
            const turn = on ? (mono() / 1000) * (0.5 + drive / 100 * 3) * 360 : 15;
            for (let i = 0; i < 5; i++) { const a = turn + i * 72; cv.arc(cx, cy, 7, r - 8, a, a + 30, withAlpha(c, on ? 0.75 : 0.4)); }
            cv.circle(cx, cy, 6, c);
            cv.text(name, x + 88, y + 28, 20, t.dim, { font: 'bold', spacing: 0.3 });
            const v = fault || (!G.isNum(drive) ? '--' : on ? Math.round(drive) + ' %' : 'off');
            cv.text(v, x + 88, y + 62, 30, fault ? t.crit : on ? GO : G.isNum(drive) ? t.text : t.dim, { font: 'bold' });
            const side = [G.isNum(temp) && Math.round(T(temp)) + tU(), G.isNum(amp) && (on || amp >= 0.3) && amp.toFixed(1) + ' A'].filter(Boolean).join('  ');
            if (side) cv.text(side, x + w - 12, y + 60, 20, t.dim, { align: 'right' });
            if (G.isNum(after) && after > 0 && (run || on)) cv.text((run ? 'will run on ' : 'runs on ') + shortTime(after), x + w - 12, y + 80, 17, t.dim, { align: 'right' });
        }
        function drawCooling(cv, t, d) {
            const room = G.pageBottom(cv) - G.BOTTOM, half = Math.round(room / 2);
            const x = dmeX, run = G.isNum(d.rpm) && d.rpm > 300;
            const open = Cooling.flapOpen(x.flap), eff = Cooling.effort(x), fanOn = G.isNum(x.fan) && x.fan > 1;
            const pct = (v) => (G.isNum(v) ? Math.round(v) + ' %' : '--');
            const deg = (v) => (G.isNum(v) ? Math.round(T(v)) + tU() : '--');

            // the air path from the side: flaps, radiator, fan
            const ap = G.panel(cv, t, 24, G.TOP, 880, 225 + half, 'Air through the front');
            const y0 = G.TOP + 62, hh = 118 + half;
            const fc = open === null ? t.dim : open > 5 ? GO : t.text;
            airIn(cv, t, 48, 150, y0, hh / 2 - 6, open === null ? 0 : open / 100);
            airIn(cv, t, 48, 150, y0 + hh / 2 + 6, hh / 2 - 6, open === null ? 0 : open / 100);
            slats(cv, t, 180, y0, hh / 2 - 6, open, fc);
            slats(cv, t, 180, y0 + hh / 2 + 6, hh / 2 - 6, open, fc);
            cv.text('Upper flap', 212, y0 + 24, 22, t.dim, { font: 'bold', spacing: 0.3 });
            cv.text('Lower flap', 212, y0 + hh / 2 + 30, 22, t.dim, { font: 'bold', spacing: 0.3 });
            const flapTxt = (st) => (open === null ? '--' : (open < 3 ? 'Shut' : open > 97 ? 'Open' : Math.round(open) + ' % open') + (G.isNum(st) && st > 0 ? '  (status ' + st + ')' : ''));
            cv.text(flapTxt(x.flapUpper), 212, y0 + 54, 28, fc, { font: 'bold' });
            cv.text(flapTxt(x.flapLower), 212, y0 + hh / 2 + 60, 28, fc, { font: 'bold' });
            // the radiator: hot coolant in at the top, what leaves at the bottom
            const rx = 500, rw = 46;
            const heat = (c) => (!G.isNum(c) ? t.dim : c >= 112 ? t.crit : c >= 75 ? t.warn : c >= 50 ? '#b9a06a' : t.cold);
            cv.card(rx, y0, rw, hh, 6, [[0, withAlpha(heat(d.coolant), 0.9)], [1, withAlpha(heat(G.isNum(x.radOut) ? x.radOut : d.coolant), 0.9)]]);
            for (let i = 1; i < 9; i++) cv.fillRect(rx, y0 + hh * i / 9, rw, 2, withAlpha(t.bg, 0.55));
            cv.text('Radiator', rx + rw + 16, y0 + 24, 22, t.dim, { font: 'bold', spacing: 0.3 });
            cv.text('in ' + deg(d.coolant), rx + rw + 16, y0 + 54, 26, t.text, { font: 'bold' });
            cv.text('out ' + deg(x.radOut), rx + rw + 16, y0 + hh - 6, 26, G.isNum(x.radOut) ? t.text : t.dim, { font: 'bold' });
            // the fan: turns as fast as it is asked to
            const fx = 790, fy = y0 + hh / 2, fr = Math.min(62, hh / 2), turn = fanOn ? (mono() / 1000) * (0.4 + x.fan / 100 * 3.2) * 360 : 20;
            cv.arc(fx, fy, fr - 4, fr, 0, 360, fanOn ? GO : withAlpha(t.dim, 0.7));
            for (let i = 0; i < 7; i++) { const a = turn + i * 360 / 7; cv.arc(fx, fy, 12, fr - 9, a, a + 26, withAlpha(fanOn ? GO : t.dim, fanOn ? 0.75 : 0.45)); }
            cv.circle(fx, fy, 11, fanOn ? GO : t.dim);
            const fanTxt = !G.isNum(x.fan) ? 'Fan --' : fanOn ? 'Fan ' + Math.round(x.fan) + ' %' : 'Fan off';
            cv.text(fanTxt, fx, y0 + hh + 34, 26, fanOn ? GO : G.isNum(x.fan) ? t.text : t.dim, { align: 'center', font: 'bold' });
            const fan2 = [G.isNum(x.fanRpm) && fanOn && Math.round(x.fanRpm) + ' rpm', G.isNum(x.fanAmp) && fanOn && Math.round(x.fanAmp) + ' A'].filter(Boolean).join('  ');
            if (fan2) cv.text(fan2, fx - fr - 18, y0 + hh + 34, 20, t.dim, { align: 'right' });
            if (G.isNum(x.flap)) cv.text('flaps at ' + Math.round(x.flap) + '\u00B0' + (G.isNum(x.flapSet) && Math.abs(x.flapSet - x.flap) >= 2 ? ', moving to ' + Math.round(x.flapSet) + '\u00B0' : ''), 48, y0 + hh + 34, 20, t.dim);

            // the charge air side and what else the DME says: two rows of figures
            const Y0 = G.TOP + 242 + half;
            G.panel(cv, t, 24, Y0, 880, 225 - half, 'Intercooler and air');
            const cell = (col, rowN, label, value, c) => {
                const cx = 48 + col * 212, cy = Y0 + 82 + rowN * 74 - (rowN ? half : 0) / 2;
                cv.text(label, cx, cy, 19, t.dim, { font: 'bold', spacing: 0.3 });
                cv.text(value, cx, cy + 34, 30, value === '--' ? t.dim : c || t.text, { font: 'bold' });
            };
            cell(0, 0, 'Intake air', deg(x.intake));
            cell(1, 0, 'Charge air', deg(x.charge));
            cell(2, 0, 'Intercooler coolant', deg(x.icTemp));
            cell(3, 0, 'Outside', deg(d.ambient));
            // (the factor's direction is not known yet: shown as the DME gives it, amber once it leaves where it rests)
            cell(0, 1, 'Condensation', G.isNum(x.condWater) ? x.condWater.toFixed(1) + ' g' : '--', G.isNum(x.condWater) && x.condWater >= 1 ? t.warn : null);
            cell(1, 1, 'Limiter factor', G.isNum(x.condLimit) ? x.condLimit.toFixed(2) : '--');
            cell(2, 1, 'Fan electronics', deg(x.fanTemp));
            cell(3, 1, 'Air pressure', G.isNum(x.airPress) ? Math.round(x.airPress) + ' hPa' : '--');

            const sp = G.panel(cv, t, 928, 44, 648, 468, null);
            const set = G.isNum(x.coolSet) ? x.coolSet : null, known = G.isNum(d.coolant);
            const runOn = !run && ((G.isNum(x.pump) && x.pump > 5) || fanOn);
            let st, col;
            if (!known) { st = 'Waiting for the car'; col = t.dim; }
            else if (!run) { st = runOn ? 'Engine off - still cooling' : 'Engine off'; col = runOn ? GO : t.dim; }
            else if (d.coolant >= 112) { st = 'Running hot'; col = t.crit; }
            else if (d.coolant < (set !== null ? set - 10 : 75) && !(eff > 5)) { st = 'Keeping the heat in'; col = t.cold; }
            else if (eff >= 70) { st = 'Working hard'; col = t.warn; }
            else if (eff > 5) { st = 'Cooling'; col = GO; }
            else { st = 'Holding temperature'; col = t.text; }
            cv.roundRect(952, 62, 600, 54, 10, withAlpha(col, 0.22));
            cv.text(st, 1252, 100, st.length > 18 ? 26 : 32, col, { align: 'center', font: 'bold', spacing: 0.3 });

            const row = (y, label, value, c) => {
                cv.text(label, 952, y, 22, t.dim, { font: 'bold', spacing: 0.3 });
                cv.text(value, 1552, y + 1, 28, c || t.text, { align: 'right', font: 'bold' });
            };
            row(156, 'Coolant' + (set !== null ? ' / the DME\'s target' : ''), deg(d.coolant) + (set !== null ? ' / ' + deg(set) : ''), known && d.coolant >= 112 ? t.crit : null);
            const drop = known && G.isNum(x.radOut) ? d.coolant - x.radOut : null;
            row(192, 'Radiator takes out', drop === null ? '--' : Math.round(F() ? drop * 9 / 5 : drop) + tU(), drop !== null && drop > 3 ? GO : null);
            const shaft = G.isNum(d.torque) && G.isNum(d.rpm) ? d.torque * d.rpm / 9549 : null;
            row(228, 'Heat into coolant + oil (estimate)', run && !d.demo ? kw(Cooling.load(turbo.fuelKw, shaft)) : '-- kW', t.warn);
            const vName = G.isNum(x.valve) ? 'Heat management valve' : G.isNum(x.kft) ? 'Map thermostat heater' : 'Thermostat';
            const note = (y, label, s) => { if (s) cv.text(s, 952 + cv.textWidth(label, 22, { font: 'bold', spacing: 0.3 }) + 14, y, 20, t.dim); };
            row(264, vName, G.isNum(x.valve) ? pct(x.valve) : pct(x.kft));
            note(264, vName, G.isNum(x.valve) && G.isNum(x.valveSet) && Math.abs(x.valveSet - x.valve) >= 2 && 'moving to ' + Math.round(x.valveSet) + ' %');
            // the two electric pumps: each turns as fast as it is driven, with its own temperature and current
            // (the PWM figure, else the LIN output, else the pump's own speed: whichever this car's DME answers)
            const first = (a, b, c) => (G.isNum(a) ? a : G.isNum(b) ? b : G.isNum(c) ? c : null);
            pumpTile(cv, t, 952, 282, 'Turbo pump', pump.fault ? 'FAULT' : null, first(x.pump, x.pumpLin, x.pumpSpd), x.pumpTemp, x.pumpAmp, x.afterRun, run);
            pumpTile(cv, t, 1258, 282, 'Intercooler pump', null, first(x.icPump, x.icLin, x.icSpd), x.icTemp, x.icAmp, x.icAfter, run);


            // trend: coolant and what leaves the radiator, last minutes
            const gx = 952, gy = 402, gw = 600, gh = 88 + sp.h - 468;
            const now0 = chist.length ? chist[chist.length - 1][0] : mono();
            const span = G.clamp(chist.length ? now0 - chist[0][0] : 0, 300000, 1200000);
            const X = (ts) => gx + gw - ((now0 - ts) / span) * gw, Y = (c) => gy + gh - G.clamp((c - 20) / 110, 0, 1) * gh;
            cv.fillRect(gx + 300, gy - 12, 22, 4, t.oil || t.accent); cv.text('Coolant', gx + 330, gy - 3, 20, t.dim, { font: 'bold' });
            cv.fillRect(gx + 450, gy - 12, 22, 4, t.cold); cv.text('Rad. out', gx + 480, gy - 3, 20, t.dim, { font: 'bold' });
            [[1, t.oil || t.accent], [2, t.cold]].forEach(([i, c]) => {
                const pts = chist.filter((h) => G.isNum(h[i])).map((h) => [X(h[0]), Y(h[i])]).filter((p) => p[0] >= gx);
                if (pts.length > 1) cv.polyline(pts, 3, c);
            });
            cv.fillRect(gx, gy + gh, gw, 1, withAlpha(t.tick, 0.5));
        }

        /* ---------- cluster page: the slots, and what the icon does to them ---------- */
        let probe = null, labAt = -1e9;
        function labTick() {
            const m = mono();
            if (m - labAt < LAB_READ_MS) return;
            labAt = m;
            lab.refresh();
            if (!probe && ClusterRender) {
                probe = new ClusterRender('warmup-lab');
                probe.on('status', (text) => { lab.status = parseStatus(text); });
                probe.connect();
            }
            if (probe) probe.status();
        }
        function startTest() {
            if (test) return null;
            lab.refresh();
            test = { at: mono(), before: snapshot(lab.slots) };
            lab.finding = 'Icon is up: watch the widget...';
            badgeApply();
            return render();
        }
        function nextSlot() {
            const c = lab.next(parked(car.data()));
            if (c) { lastKeep = mono(); labAt = -1e9; }
            badgeApply();
            return render();
        }
        function keepSlot() {
            const slot = lab.trial && lab.trial.slot;
            if (lab.keep() && slot !== null) {
                // the trial proved this slot takes the icon: it no longer has to be brief
                settings.set('clusterHold', 'always');
                settings.set('clusterBadge', true);
            }
            badgeApply();
            return render();
        }

        function drawCluster(cv, t, d) {
            labTick();
            const sp = G.panel(cv, t, 24, 44, 880, 468, 'Display slots the KOMBI reports');
            const rows = lab.rows(), fit = Math.floor((sp.h - 92) / 32);
            const stateCol = { disabled: 'dim', free: GO, shown: 'text', parked: 'warn' };
            G.table(cv, t, 48, 92, 832, [{ label: 'Slot', w: 110 }, { label: 'State', w: 150 }, { label: 'Content', w: 460 }, { label: 'Class', w: 112, align: 'right' }],
                rows.slice(0, fit).map((r) => [hex(r.slot), { text: r.state, color: stateCol[r.state] }, r.name, r.cls === null ? '' : String(r.cls)]),
                { rowH: 32, size: 22, empty: 'No slot table yet: cluster-render logs it, and an app may not be able to read that' });
            if (rows.length > fit) cv.text('+' + (rows.length - fit) + ' more', 880, 74, 20, t.dim, { align: 'right' });

            const rp = G.panel(cv, t, 928, 44, 648, 468, null);
            const panel = lab.status.targets.panel;
            cv.text('Oil icon', 952, 86, 22, t.dim, { font: 'bold', spacing: 0.3 });
            cv.text(iconStatus(panel, lab.status.targets), 952, 116, 22, panel ? t.text : t.warn, { font: 'bold' });
            // long lines go over two rows
            const wrap = (s, y, size, c) => {
                const words = String(s).split(' ');
                let line = '', n = 0;
                words.forEach((w) => {
                    if (cv.textWidth(line + ' ' + w, size) > 600 && n < 2) { cv.text(line, 952, y + n * (size + 8), size, c); line = w; n++; } else line = line ? line + ' ' + w : w;
                });
                if (line) cv.text(line, 952, y + n * (size + 8), size, c);
            };
            cv.text('What the icon does', 952, 158, 22, t.dim, { font: 'bold', spacing: 0.3 });
            wrap(lab.finding || 'Play music so the widget is up, then press Test icon.', 192, 24, lab.finding ? t.text : t.dim);

            cv.text('Slot Lab', 952, 262, 22, t.dim, { font: 'bold', spacing: 0.3 });
            let lines;
            if (!lab.tool) lines = 'Trying another slot needs the Cluster Slot Lab tool from the Store, then one head unit restart.';
            else if (lab.trial) lines = 'Trying ' + hex(lab.trial.slot) + ': ' + lab.trial.why + '. Is the grid on the cluster, and is the widget still there?';
            else if (lab.tool.mode === 'kept') lines = 'Keeping slot ' + lab.tool.slot + '. Next slot tries others, Stock goes back.';
            else lines = 'Stock settings. Parked, press Next slot and watch the cluster.';
            wrap(lab.note || lines, 298, 24, lab.note ? t.warn : t.text);

            const by = 44 + rp.h - 76, busy = !!test;
            G.button(cv, t, 952, by, 186, 52, busy ? 'Watching' : 'Test icon', startTest, { key: 'test', busy, primary: true });
            G.button(cv, t, 1150, by, 186, 52, 'Next slot', nextSlot, { key: 'next', busy: !parked(d) || !lab.tool });
            G.button(cv, t, 1348, by, 204, 52, lab.trial ? 'Keep this' : 'Stock', lab.trial ? keepSlot : () => { lab.stock(); badgeApply(); return render(); }, { key: 'keep', busy: !lab.tool });
        }

        /**
         * The panel target's state as cluster-render gives it, and, when it waits because its scene id is
         * taken, which target has it: panel and hud share 0x01000400 by default, so an app drawing on the
         * HUD (Redline's HUD, Waze on the HUD) keeps the icon off the cluster.
         */
        function iconStatus(panel, targets) {
            if (!panel) return 'cluster-render not answering';
            let s = 'slot ' + hex(panel.slot) + ': ' + panel.state.split(';')[0];
            if (/scene id in use/.test(panel.state)) {
                const by = Object.keys(targets).find((n) => n !== 'panel' && targets[n].scene === panel.scene && !/^(idle|unavailable)/.test(targets[n].state));
                s = 'waiting: the ' + (by || 'another') + ' target has its scene id' + (by ? ' (' + targets[by].state.split(';')[0] + ')' : '');
            }
            return s.length > 52 ? s.slice(0, 51) + '...' : s;
        }

        /*
         * Home-screen widget, as eDrive's: the big one is a picture (the HMI crops a share of every edge and fades them:
         * startWidget.safe, and the setting widgetFit keeps everything further in), the small one shows the layout's text
         * lines and progress bar (it shows no picture at that size).
         */
        const WIDGET_FIT = { large: [0, 0, 0, 0], medium: [0.06, 0.04, 0.06, 0.02], small: [0.11, 0.09, 0.11, 0.05] };
        const wcan = {}, wtext = {}, wshown = {};
        /** The state in a word or two and its colour, as the page's status line decides it (no gearbox-only states). */
        function widgetState(t, d) {
            const warm = settings.get('warmOil');
            if (!G.isNum(d.oil)) return ['No oil temp', t.dim];
            if (d.oil > 125) return ['Oil hot', t.crit];
            if (soaked()) return ['Turbo cool-down', t.warn];
            if (!turbo.running && pumpOn()) return ['Turbo pump running on', t.cold];
            if (d.oil >= warm) return ['Ready', GO];
            return d.oil >= warm - 20 ? ['Warming up', t.warn] : ['Cold', t.cold];
        }
        function readyText(d) {
            const e = eta('oil', d.oil, settings.get('warmOil'), d);
            return e.state === 'ready' ? 'oil warm' : e.state === 'warming' ? 'ready in ~' + Math.max(1, Math.round(e.min)) + ' min'
                : e.state === 'off' ? 'engine off' : e.state === 'stalled' ? 'not warming' : '';
        }
        function widgetCells(inst) {
            const t = ctx.theme(), d = car.data(), on = !inst.big, st = widgetState(t, d), warm = settings.get('warmOil');
            const deg = (c) => (G.isNum(c) ? Math.round(T(c)) + tU() : '--');
            const cells = {
                Title: [on ? 'Warm-Up' : '', 'Text'],
                TextRecordings: [on ? st[0] + '  oil ' + deg(d.oil) : '', 'Text'],
                TextCam: [on ? readyText(d) : '', 'Text'],
                ProgressbarVisible: [on, 'Bool'],
                Progress: [on && G.isNum(d.oil) ? Math.round(G.clamp((d.oil - 20) / Math.max(1, warm - 20), 0, 1) * 100) / 100 : 0, 'Float'],
                TimeElapsed: [on ? 'Coolant ' + deg(d.coolant) : '', 'Text'],
                TimeRemaining: [on && G.isNum(gearT(d)) ? 'Gearbox ' + deg(gearT(d)) : '', 'Text'],
            };
            const prev = wtext[inst.spawnId] || (wtext[inst.spawnId] = {});
            Object.keys(cells).forEach((k) => {
                const v = JSON.stringify(cells[k][0]);
                if (prev[k] === v) return;
                prev[k] = v;
                ctx.widget.set(inst.spawnId, k, cells[k][0], cells[k][1]);
            });
        }
        function renderWidget(inst) {
            if (inst) widgetCells(inst);
            const sw0 = ctx.spec.startWidget || {};
            const [w, h] = sw0.size || [384, 256], key = w + 'x' + h;
            const t = ctx.theme(), d = car.data(), warm = settings.get('warmOil'), st = widgetState(t, d);
            const fit = settings.get('widgetFit'), gb = gearT(d), lim = limit(d.oil), ready = readyText(d);
            // The picture is drawn in software, pixel by pixel: by far the costliest thing this app does, four times a
            // second for as long as the widget is on the home screen. So only when it would come out different: all
            // it is drawn from is in this line, and while the line stands the last picture is handed back as it is.
            const sig = [settings.get('theme'), getLanguage(), fit, tU(), st[0], d.demo, d.oil, warm, ready, d.coolant, gb, lim].join('|');
            if (wcan[key] && wshown[key] === sig) return wcan[key].canvas;
            wshown[key] = sig;
            const cv = (wcan[key] = wcan[key] || new ScaledCanvas(w, h, sw0.scale || 1)).clear([0, 0, 0, 0]);
            const safe = sw0.safe || [0.09, 0.1], sf = safe.length === 4 ? safe : [safe[0], safe[1], safe[0], safe[1]];
            const f = WIDGET_FIT[fit] || WIDGET_FIT.large;
            const x0 = Math.round(w * (sf[0] + f[0])), x1 = w - Math.round(w * (sf[2] + f[2]));
            const y0 = Math.round(h * (sf[1] + f[1])), y1 = h - Math.round(h * (sf[3] + f[3])), iw = x1 - x0;
            // the layout (314 x 168 at full size), scaled into the room and centred
            const s = Math.min(1, iw / 314, (y1 - y0) / 168), top = y0 + Math.round((y1 - y0 - 168 * s) / 2);
            const Y = (v) => top + v * s, F = (v) => v * s;
            cv.text(st[0], x0, Y(18), F(18), st[1], { font: 'bold', spacing: F(0.3) });
            if (d.demo) cv.text('DEMO', x1, Y(18), F(13), t.warn, { font: 'bold', spacing: F(0.3), align: 'right' });
            // the oil, large, and how long until it is warm
            const ky = Y(88), ov = G.isNum(d.oil) ? String(Math.round(T(d.oil))) : '--';
            const vw = cv.text(ov, x0, ky, F(66), G.isNum(d.oil) ? (d.oil >= warm ? GO : t.text) : t.dim, { font: 'num' });
            cv.text(tU() + ' Oil', x0 + F(8) + vw, ky, F(20), t.dim, { font: 'bold' });
            cv.text(ready, x1, ky, F(20), t.text, { font: 'bold', align: 'right' });
            // a bar from 20 deg C to warm, the warm mark at its end
            const by = ky + F(14), bh = F(10);
            cv.roundRect(x0, by, iw, bh, bh / 2, t.track);
            if (G.isNum(d.oil)) cv.roundRect(x0, by, Math.max(bh, iw * G.clamp((d.oil - 20) / Math.max(1, warm - 20), 0, 1)), bh, bh / 2, d.oil >= warm ? GO : st[1]);
            // bottom row: coolant, gearbox oil (where the car has it), safe rev limit
            const yb = Y(168 - 26);
            const colm = (x, label, v, c, align) => {
                cv.text(label, x, yb, F(13), t.dim, { font: 'bold', spacing: F(0.3), align });
                cv.text(v, x, yb + F(24), F(21), c, { font: 'bold', align });
            };
            colm(x0, 'Coolant', G.isNum(d.coolant) ? Math.round(T(d.coolant)) + tU() : '--', G.isNum(d.coolant) ? t.text : t.dim);
            if (G.isNum(gb)) colm((x0 + x1) / 2, 'Gearbox', Math.round(T(gb)) + tU(), gb > GEAR_HOT ? t.crit : t.text, 'center');
            colm(x1, 'Rev limit', lim ? lim + ' rpm' : '--', t.text, 'right');
            return cv.canvas;
        }
        if (ctx.widget) {
            ctx.widget.loop(4, renderWidget);
            ctx.widget.onChange((why) => { if (why === 'resized' || why === 'placed') Object.keys(wtext).forEach((k) => delete wtext[k]); });
        }

        const go = (i) => { page = (i + TABS.length) % TABS.length; return render(); };
        ui.onClick('BTN_PAGE', () => go(page + 1));
        if (ctx.onTab) ctx.onTab((i) => go(i));

        /* ---------- Drives (drives.js) ---------- */
        const demoDrives = makeDemo();
        // the car's own drives, as trips; in the demo (no car, nothing recorded yet) a made-up set, never saved
        function tripList(d) {
            const real = drives ? drives.drives() : [];
            if (!real.length && d.demo) return demoDrives.trips;
            return real.map((r) => Drives.trip(r, drives.trace(r.at)));
        }
        const markList = (d) => (drives && drives.drives().length || !d.demo ? (drives ? drives.marks() : []) : demoDrives.marks);
        function renderDrives(cv, t, d) {
            const list = tripList(d), mk = markList(d);
            if (sel >= list.length) sel = Math.max(0, list.length - 1);
            if (armed && Date.now() - armed > CONFIRM_MS) armed = 0;
            Drives.draw(cv, t, { view: dview, list, sel, compareWith: settings.get('compareWith'), kind: settings.get('compareKind') || 'all',
                marks: mk, markSel: mk.length ? mk.length - 1 - Math.min(markSel, mk.length - 1) : null, armed: !!armed, now: Date.now(),
                T, tU, csv: settings.get('driveCsv'), own: cv.own, onView: (i) => { dview = i; return render(); } });
            if (cv.own) drivesButtons(cv, t);
            if (drives && dview === 1 && drives.drives().length) {
                G.button(cv, t, 1336, 438, 216, 50, 'Reset', () => { drives.reset(); return render(); }, { key: 'resetDrives', confirm: true });
            }
        }
        // Previous / Next: a drive, or on Before / After a mark (newest first); Drives view cycles the four views
        const prevDrive = () => {
            page = P.drives;
            if (dview === 3) markSel = Math.min(Math.max(0, markList(car.data()).length - 1), markSel + 1);
            else sel = Math.max(0, sel - 1);
            return render();
        };
        const nextDrive = () => {
            page = P.drives;
            if (dview === 3) markSel = Math.max(0, markSel - 1);
            else sel = Math.min(Math.max(0, tripList(car.data()).length - 1), sel + 1);
            return render();
        };
        // Mark a change, pressed twice: noted now with the odometer, for Before / After
        const markChange = () => {
            page = P.drives; dview = 3;
            if (!armed || Date.now() - armed > CONFIRM_MS) { armed = Date.now(); return render(); }
            armed = 0;
            const label = settings.get('markLabel') || 'Other', d = car.data();
            if (!drives.drives().length && d.demo) demoDrives.marks.push({ at: Date.now(), label, odo: null });
            else { drives.mark(label, bgd.v ? bgd.v.odo : null); ctx.log.info('warm-up: marked ' + label); }
            markSel = 0;
            return render();
        };
        ui.onClick('BTN_PREV_DRIVE', prevDrive);       // (not BTN_PREV: the kit leaves that page-turning id off its own bar)
        // Next: the next slot on the Cluster tab, the next drive anywhere else (which opens Drives)
        ui.onClick('BTN_NEXT', () => (page === P.cluster ? nextSlot() : nextDrive()));
        ui.onClick('BTN_VIEW', () => { page = P.drives; dview = (dview + 1) % Drives.VIEWS.length; return render(); });
        ui.onClick('BTN_MARK', markChange);
        // where the kit runs the screen they are on the Drives page (drivesButtons), its views its tabs
        if (ctx.hideButton) ['BTN_PREV_DRIVE', 'BTN_NEXT', 'BTN_VIEW', 'BTN_MARK'].forEach((id) => ctx.hideButton(id));
        function drivesButtons(cv, t) {
            const h = 42, bw = (l) => Math.max(h * 2.4, cv.textWidth(l, h * 0.36, { font: 'bold', spacing: 0.3 }) + h * 0.9);
            let x = 1552;
            [{ label: armed ? 'Press again to mark' : 'Mark a change', run: markChange, key: 'dmark' },
                { label: 'Next', run: nextDrive, key: 'dnext' }, { label: 'Previous', run: prevDrive, key: 'dprev' }]
                .forEach((b) => { const w = bw(b.label); x -= w; G.button(cv, t, x, 52, w, h, b.label, b.run, b); x -= 12; });
        }

        /* ---------- Ready? (ready.js) ---------- */
        function tyres() {
            let lowest = null, which = '';
            TYRES.forEach(([k, name]) => {
                if (!G.isNum(x.p[k]) || !G.isNum(x.pt[k])) return;
                const r = x.p[k] / x.pt[k];
                if (r < 0.3 || r > 1.6) return;                 // not a pair of real values
                if (lowest === null || r < lowest) { lowest = r; which = name; }
            });
            return { lowest, which };
        }
        function renderReady(cv, t, d, now) {
            const set = { warmOil: settings.get('warmOil'), warmCoolant: settings.get('warmCoolant'), warmGearbox: settings.get('warmGearbox') };
            const s = d.demo ? { oil: d.oil, coolant: d.coolant, gearbox: gearT(d), soc12: 66, range: 412, fuel: 38, tyres: { lowest: 0.96, which: 'rear left' } }
                : { oil: d.oil, coolant: d.coolant, gearbox: gearT(d), soc12: x.soc12, range: x.range, fuel: x.fuel, tyres: tyres() };
            const list = Ready.checks(s, set);
            // ready in: the slowest of the cold ones, each from this page's own warm-up estimate
            const keys = { oil: [d.oil, set.warmOil], coolant: [d.coolant, set.warmCoolant], gearbox: [gearT(d), set.warmGearbox] };
            const etas = list.filter((c) => c.temp && c.state === 'cold').map((c) => eta(c.key, keys[c.key][0], keys[c.key][1], d)).filter((e) => e.state === 'warming').map((e) => e.min);
            Ready.draw(cv, t, { list, verdict: Ready.verdict(list), eta: etas.length ? Math.max.apply(null, etas) : null,
                outside: d.demo ? 4 : d.ambient, now, T, tU, power, cool: coolFor(d) });
        }

        /* ---------- Cluster: on the page where the kit runs the screen; elsewhere the bar has them, and they open the page ---------- */
        const onCluster = (fn) => () => { if (page !== P.cluster) { page = P.cluster; lab.refresh(); } return fn(); };
        ui.onClick('BTN_TEST', onCluster(startTest));
        ui.onClick('BTN_KEEP', onCluster(keepSlot));
        if (ctx.hideButton) ['BTN_TEST', 'BTN_KEEP'].forEach((b) => ctx.hideButton(b));

        // every screen refresh (60 fps) with the GPU renderer; 4 fps in software (PNG frames)
        const loop = ctx.loop('MAIN', 4, frame);
        const news = () => { events++; if (loop && loop.kick) loop.kick(); };
        settings.onChange(news);
        if (ctx.onLayout) ctx.onLayout(news);            // (it draws only on changes: a new layout is one)
        // a button pressed on the page lights up for a moment, and one that asks to be pressed again says so and
        // runs out by itself (kit/gauges.js): drawn at once, and every frame while it is lit
        G.onConfirm(() => { const m = mono(); flashUntil = m + 300; flips.push(m + 5000); if (flips.length > 12) flips.shift(); news(); });
        render().then(() => ctx.log.info('first frame done')).catch((e) => ctx.log.warn('first render: ' + e));
    },
});

/* Demo drives (no car, nothing recorded yet): twenty made-up drives and two marks, never saved. After the Service
   mark the oil runs cooler (better) and the most power is a little up (shown as changed only); after the Tyres mark
   the car corners harder. */
function makeDemo() {
    const out = [], H = 3600000, now = Date.now();
    const base = new Date(now); base.setHours(18, 10, 0, 0);
    if (base.getTime() > now - H) base.setTime(base.getTime() - 24 * H);     // the newest drive is always in the past
    const kms = [23.4, 8.1, 41.7, 12.9, 6.3, 87.2, 15.5, 9.8, 33.1, 18.6, 5.2, 27.0, 21.3, 11.4, 36.8, 14.2, 25.5, 9.1, 19.7, 30.4];
    kms.forEach((km, i) => {
        const fast = km > 30, vAvg = fast ? 74 + (i % 3) * 6 : 38 + (i % 4) * 5, secs = Math.round(km / vAvg * 3600 * 1.12);
        const start = base.getTime() - i * 19 * H - (i % 3) * 2 * H, n = Math.max(3, Math.round(secs / 10)), trace = [];
        for (let k = 0; k < n; k++) {
            const p = k / n, s = Math.min(1, p * 8, (1 - p) * 8);
            trace.push(Math.max(0, Math.round(s * (vAvg * 1.1 + (fast ? 28 : 14) * Math.sin(k / 7 + i) + 6 * Math.sin(k / 2.3)))));
        }
        const serviced = i <= 7, newTyres = i <= 15;
        out.push({ start, end: start + secs * 1000, km, secs, moving: Math.round(secs * 0.88), vAvg, vMax: Math.max.apply(null, trace), summed: true,
            gFwd: 0.28 + (i % 4) * 0.02, gBrake: 0.5 + (i % 5) * 0.03, gSide: (newTyres ? 0.68 : 0.33) + (i % 3) * 0.02, brakes: (i * 7) % 3,
            kwMax: Math.round((150 + ((i * 7) % 9) - 4) * (serviced ? 1.07 : 1)), oilMin: 18 + (i % 6), oilMax: (serviced ? 100 : 104) + (i % 3) - 1,
            coolMin: 20 + (i % 6), coolMax: 91 + (i % 2), gbMin: 14 + (i % 5), gbMax: 78 + (i % 4), warm: 400 + (i * 13) % 50, trace });
    });
    const between = (a, b) => Math.round((out[a].start + out[b].end) / 2);
    return { trips: out, marks: [{ at: between(15, 16), label: 'Tyres', odo: 49280 }, { at: between(7, 8), label: 'Service', odo: 49470 }] };
}
