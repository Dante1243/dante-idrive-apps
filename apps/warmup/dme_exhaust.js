'use strict';
/*
 * dme_exhaust.js - the engine unit's own exhaust temperatures, read live.
 *
 * The DME runs a thermal model of the exhaust for this exact engine (it protects the catalyst and
 * the turbo with it), and reports two of its results over diagnostics:
 *
 *   catalyst temperature, bank 1 sensor 1   OBD-II PID 3C (or UDS F43C), 0.1 C, -40 C
 *   exhaust after the catalyst (model)      UDS 5896 or 582F, signed, 0.1 K
 *
 * Live Data reads the same values. This only READS: it goes through kit/readonly-diag.js, which
 * refuses every service but 22 and OBD 01/09 before anything reaches the car.
 *
 *   const dme = new DmeExhaust({ signals: ctx.signals, log: ctx.log });
 *   dme.tick(engineRunning, Date.now());   // call often: it asks about once a second, one at a time
 *   dme.fresh(Date.now())                  // { cat, after } in deg C, each null when not fresh
 *   dme.state                              // 'off' | 'reading' | 'after-run' | 'no answer' | 'unavailable'
 *
 * A DME that answers neither is asked again only every 30 s, so it costs the car next to nothing.
 *
 * It also reads what else the DME knows that the heat model would want, two values a second in turn
 * (EXTRA below): the grille air flaps, the electric turbo coolant pump and how long the DME means to
 * run it on after the engine stops, the fan, the measured air and fuel flow, lambda, and how long the
 * engine had stood. These are for the log and the Turbo page: only the pump's after-run time is
 * used in the maths so far, and only when the setting says to count on the pump. The identifiers
 * are from the DME8FF_R description; which of them a given car answers is what the log is for.
 *
 *   dme.extra(Date.now())                  // { flap: 35, afterRun: 120, ... }, null when not known
 *   dme.times()                            // { flap: <the 'now' it was read at>, ... }: to use a reading once
 *   dme.answers()                          // { flap: 'y' | 'n' | 'odd' | '?' }: what this car has
 *
 * For AFTER_OFF_MS after the engine stops it keeps asking about the pump and fan only, every 2 s, to
 * see the after-run happen; while the pump is reported running it goes on, to AFTER_OFF_MAX_MS at
 * most. Then it is silent until the engine runs again.
 *
 * The link underneath (kit/readonly-diag.js) stops asking a unit that did not answer five requests in
 * a row until it is woken: a DME still starting up, or a transport busy with another app, would
 * otherwise leave this reader with nothing for the rest of the drive. So each round wakes it first.
 * And a value that got no reply at all (the DME busy) is not taken for one the DME does not have: only
 * a refusal counts towards leaving it for 10 minutes; silence is tried again within a minute.
 *
 * The Cooling tab's own values (COOL below: radiator outlet, the coolant's target, the heat management
 * valve or map thermostat, the fan's speed and current, the charge air cooler's pump, intake air) are
 * asked only while that tab shows, dme.want(true): two more a second, on top of the two above, whose
 * pace stays as it was. extra() and times() give them like the rest; answers() is EXTRA only.
 *
 * A value outside what its EXTRA entry allows is not used, but it is not "no answer" either: the log
 * says what came, and answers() says 'odd'. A value that has answered once is never given up on.
 */
const DME = 0x12;
const POLL_MS = 1000, RETRY_MS = 30000, FRESH_MS = 5000, GIVE_UP = 5;
const EXTRA_PER_ASK = 2, EXTRA_FRESH_MS = 30000, EXTRA_GIVE_UP = 3, EXTRA_RETRY_MS = 600000;
const EXTRA_QUIET = 6, EXTRA_QUIET_MS = 60000;     // no reply at all this often in a row: left for a minute
const AFTER_OFF_MS = 180000, AFTER_OFF_MAX_MS = 660000, AFTER_POLL_MS = 2000;

const CAT = [
    { ecu: DME, obd: '3C', bytes: 2, factor: 0.1, offset: -40, min: -40, max: 1200, timeoutMs: 1500 },
    { ecu: DME, did: 'F43C', bytes: 2, factor: 0.1, offset: -40, min: -40, max: 1200, timeoutMs: 1500 },
];
const AFTER = [
    { ecu: DME, did: '5896', bytes: 2, signed: true, factor: 0.1, offset: -273.14, min: -40, max: 1200, timeoutMs: 1500 },
    { ecu: DME, did: '582F', bytes: 2, signed: true, factor: 0.1, offset: -273.14, min: -40, max: 1200, timeoutMs: 1500 },
];

// (size, sign and factor of each as the DME8FF_R description gives them; ok = what is believable, checked here)
const one = (did, o) => { const c = Object.assign({ ecu: DME, did, bytes: 2, timeoutMs: 1500 }, o), ok = [c.min, c.max]; delete c.min; delete c.max; const l = [c]; l.ok = ok; return l; };
const EXTRA = {
    flap: one('58D3', { factor: 0.5, min: 0, max: 360 }),                     // grille air flap now, degrees
    flapSet: one('58D2', { factor: 0.5, min: 0, max: 360 }),                  // ... and where the DME wants it
    flapState: one('59F9', { bytes: 1 }),                                     // how open the flap control is (a state number)
    flapUpper: one('4AD2', { bytes: 1 }),                                     // status of the upper flap
    flapLower: one('4AD3', { bytes: 1 }),                                     // status of the lower flap
    afterRun: one('59DB', { min: 0, max: 3600 }),                             // s the turbo coolant pump is to run on
    pump: one('6504', { signed: true, factor: 0.01, min: -1, max: 101 }),     // turbo coolant pump drive, %
    pumpRpm: one('5910', { bytes: 1 }),                                       // ... its speed asked for
    pumpFault: one('555B', { bytes: 1 }),                                     // 0 = pump OK, 3 = not OK
    fan: one('5594', { signed: true, factor: 0.01, min: -1, max: 101 }),      // electric fan asked for, %
    air: one('5812', { factor: 0.1, min: 0, max: 2000 }),                     // kg/h through the air mass meter
    fuel: one('4521', { factor: 0.1, min: 0, max: 400 }),                     // kg/h of fuel
    lambda: one('5889', { factor: 0.000244140625, min: 0.4, max: 16.1 }),     // measured lambda (16 = fuel cut off)
    stood: one('5823', {}),                                                   // s the engine had stood
};
// the Cooling tab's own (dme.want): the same description; which of them a given car answers shows on the tab
const COOL = {
    radOut: one('5890', { bytes: 1, factor: 0.75, offset: -48, min: -40, max: 140 }),        // coolant leaving the radiator, C
    coolSet: one('4310', { signed: true, factor: 0.01, min: 20, max: 130 }),                 // the coolant temperature the DME aims for
    valve: one('595A', { signed: true, factor: 0.01220703125, min: -5, max: 105 }),          // heat management valve, % (B48TU, B58TU)
    valveSet: one('57C6', { signed: true, factor: 0.01220703125, min: -5, max: 105 }),       // ... and where the DME wants it
    kft: one('64C9', { signed: true, factor: 0.01, min: -1, max: 101 }),                     // map thermostat heater, % (engines with one)
    fanRpm: one('6509', { bytes: 1, factor: 20, min: 0, max: 5100 }),                        // fan speed asked for over LIN, rpm
    fanAmp: one('5950', { bytes: 1, offset: -55, min: -5, max: 120 }),                       // fan current, A
    fanTemp: one('5952', { bytes: 1, offset: -55, min: -40, max: 150 }),                     // the fan's own electronics, C
    icPump: one('6506', { signed: true, factor: 0.01, min: -1, max: 101 }),                  // charge air cooler pump, %
    icAfter: one('59DC', { min: 0, max: 3600 }),                                             // s it is to run on
    // each electric pump's own electronics, which sit in its coolant: the nearest thing to a temperature of
    // the low temperature circuit, which has no coolant sensor of its own (a little above the coolant itself)
    pumpTemp: one('560A', { signed: true, offset: -50, min: -40, max: 160 }),                // turbo coolant pump, C
    icTemp: one('560F', { signed: true, offset: -50, min: -40, max: 160 }),                  // charge air cooler pump, C
    // a car with LIN pumps answers neither 6504 nor 6506 (a G20 330i, 2026-12-22): the LIN output, of 250, as %,
    // and the pump's own speed figure the same way. For the Cooling tab only: the heat model keeps to 6504
    pumpLin: one('6510', { bytes: 1, factor: 0.4, min: 0, max: 100 }),                       // turbo coolant pump, LIN output, %
    icLin: one('6511', { bytes: 1, factor: 0.4, min: 0, max: 100 }),                         // charge air cooler pump, LIN output, %
    pumpSpd: one('40E6', { bytes: 1, at: 5, factor: 0.4, min: 0, max: 102 }),                // turbo coolant pump's own speed, %
    icSpd: one('40E7', { bytes: 1, at: 5, factor: 0.4, min: 0, max: 102 }),                  // charge air cooler pump's own speed, %
    pumpAmp: one('40E6', { bytes: 1, at: 2, factor: 0.2, min: 0, max: 40 }),                 // turbo coolant pump current, A
    icAmp: one('40E7', { bytes: 1, at: 2, factor: 0.2, min: 0, max: 40 }),                   // charge air cooler pump current, A
    intake: one('580F', { bytes: 1, factor: 0.75, offset: -48, min: -40, max: 150 }),        // intake air, C
    charge: one('59D4', { factor: 0.0234375, offset: -273.15, min: -40, max: 200 }),         // charge air before the throttle, C
    // water in the charge air cooler: compressed humid air condenses on a cooler that is colder than its dew
    // point, and the DME holds the filling back while it thinks there is some to draw through
    condWater: one('5564', { factor: 0.015625, min: 0, max: 1024 }),                         // g that can have condensed there
    condLimit: one('5563', { factor: 0.00003052, min: 0, max: 2.01 }),                       // its blend factor towards the filling limit
    airPress: one('4201', { factor: 0.0390625, min: 500, max: 1100 }),                       // ambient pressure, hPa
    // petrol and alcohol the DME reckons is in the engine oil (cold starts and short trips put it there, a long
    // hot drive boils it off): for the Cold starts tab, which asks with want() too
    oilFuel: one('593A', { factor: 0.02133333, min: 0, max: 1400 }),                         // g
    flap1: one('6413', {}),                                                                  // drive of air flap 1 (raw: not yet understood)
    flap2: one('6414', {}),                                                                  // ... and of air flap 2
};
const ALL = Object.assign({}, EXTRA, COOL);
const AFTER_OFF = ['pump', 'pumpRpm', 'afterRun', 'pumpFault', 'fan'];

class DmeExhaust {
    /** opts.reader: anything with value(name, candidates) -> Promise<number|null> (tests); else the real link. */
    constructor(opts) {
        opts = opts || {};
        this.log = opts.log || { info() {}, warn() {} };
        this.signals = opts.signals;
        this.reader = opts.reader || null;
        this.link = opts.link || null;                 // (tests: anything with silent(ecu) / wake(ecu))
        this.cat = null; this.after = null;            // { v, at }
        this.misses = 0; this.busy = false; this.lastAsk = -1e12; this.state = 'off';
        this.found = {};                               // which candidate answered, for the log
        this.x = {};                                   // name -> { v, at, miss, next }: the EXTRA values
        this.turn = 0; this.ranAt = null;
        this.turn2 = 0; this.cool = false;             // the Cooling tab's values: asked only while it wants them
    }

    _reader() {
        if (this.reader) return this.reader;
        try {
            const { ReadOnlyDiag } = require('./kit/readonly-diag');
            const { DidReader } = require('./kit/dids');
            const link = new ReadOnlyDiag(this.signals, this.log);
            this._init = link.init().catch(() => {});
            this.link = link;
            this.reader = new DidReader(link, { ecu: DME });
        } catch (e) {
            this.state = 'unavailable';
            this.reader = { value: () => Promise.resolve(null) };
        }
        return this.reader;
    }

    tick(running, now) {
        if (running) this.ranAt = now;
        else {
            // just stopped: watch the pump run on, for a few minutes, longer only while it is seen running
            const watching = this.state === 'reading' || this.state === 'after-run';
            const p = this.x.pump, pumping = !!p && p.v > 5 && p.at > this.ranAt && now - p.at <= EXTRA_FRESH_MS;
            if (!watching || this.ranAt === null || now - this.ranAt > (pumping ? AFTER_OFF_MAX_MS : AFTER_OFF_MS)) { if (watching) this.state = 'off'; return; }
            this.state = 'after-run';
            if (this.busy || now - this.lastAsk < AFTER_POLL_MS) return;
            this.lastAsk = now;
            this.busy = true;
            this.more(now, AFTER_OFF).catch(() => {}).then(() => { this.busy = false; });
            return;
        }
        const every = this.misses >= GIVE_UP ? RETRY_MS : POLL_MS;
        if (this.busy || now - this.lastAsk < every) return;
        this.lastAsk = now;
        this.busy = true;
        this.ask(now).catch(() => {}).then(() => { this.busy = false; });
    }

    /** The Cooling tab shows (or no longer does): ask for its values too, or stop. */
    want(on) { this.cool = !!on; }

    /** The link skips a unit that was silent five times in a row: ask it again. */
    _wake() {
        const l = this.link;
        try { if (l && typeof l.wake === 'function' && (!l.silent || l.silent(DME))) l.wake(DME); } catch (e) { /* never */ }
    }

    /** Did the last request for this value get no reply at all (as against a refusal)? */
    _quiet(rd, c) {
        const r = rd.raws && rd.raws[DME + ':' + c.did];
        return !!r && r.why === 'no reply';
    }

    /** The next EXTRA_PER_ASK of names whose turn it is; one that never answers is left for 10 minutes. */
    async more(now, names, second) {
        const rd = this._reader();
        if (this._init) { await this._init; this._init = null; }
        this._wake();
        for (let n = 0, tried = 0; n < EXTRA_PER_ASK && tried < names.length; tried++) {
            const name = names[(second ? this.turn2++ : this.turn++) % names.length];
            const e = this.x[name] || (this.x[name] = { v: null, at: -1e12, miss: 0, quiet: 0, next: -1e12, odd: null });
            if (now < e.next) continue;
            n++;
            const v = await rd.value(name, ALL[name]), ok = ALL[name].ok, id = 'DME ' + name + ' (' + ALL[name][0].did + '): ';
            if (v === null && this._quiet(rd, ALL[name][0])) {
                // the DME busy, or the transport: not a value this car lacks
                if (++e.quiet >= EXTRA_QUIET) { e.quiet = 0; e.next = now + EXTRA_QUIET_MS; }
                continue;
            }
            e.quiet = 0;
            if (v === null) {
                // one that has answered before is only busy or asleep now: it keeps its turn
                if (++e.miss >= EXTRA_GIVE_UP && e.at < 0 && e.odd === null) { if (e.miss === EXTRA_GIVE_UP) this.log.info(id + 'no answer'); e.next = now + EXTRA_RETRY_MS; }
                continue;
            }
            e.miss = 0;
            if ((ok[0] != null && v < ok[0]) || (ok[1] != null && v > ok[1])) {      // it answers, with something not believable
                if (e.odd === null) this.log.info(id + 'answers, but ' + v + ' is outside ' + ok[0] + '..' + ok[1]);
                e.odd = v;
                continue;
            }
            if (e.at < 0) this.log.info(id + 'answers, ' + v);
            e.v = v; e.at = now;
        }
    }

    async ask(now) {
        const rd = this._reader();
        if (this._init) { await this._init; this._init = null; }
        this._wake();
        const cat = await rd.value('cat', CAT);
        const after = await rd.value('after', AFTER);
        const t = now === undefined ? Date.now() : now;
        if (cat !== null) this.cat = { v: cat, at: t };
        if (after !== null) this.after = { v: after, at: t };
        if (cat === null && after === null) {
            this.misses++;
            if (this.misses === GIVE_UP) this.log.info('DME exhaust temperatures: no answer, asking every ' + RETRY_MS / 1000 + ' s');
            this.state = this.misses >= GIVE_UP ? 'no answer' : this.state;
        } else {
            if (this.state !== 'reading') this.log.info('DME exhaust temperatures: reading (catalyst ' + (cat === null ? '-' : cat.toFixed(0)) + ', after ' + (after === null ? '-' : after.toFixed(0)) + ' C)');
            this.misses = 0; this.state = 'reading';
            await this.more(t, Object.keys(EXTRA));
            if (this.cool) await this.more(t, Object.keys(COOL), true);
        }
    }

    /** Which EXTRA values this car has: 'y' answered, 'odd' answered only with values out of range, 'n' asked and never answered, '?' not settled yet. */
    answers() {
        const out = {};
        for (const name of Object.keys(EXTRA)) { const e = this.x[name]; out[name] = e && e.at > -1e12 ? 'y' : e && e.odd !== null ? 'odd' : e && e.miss >= EXTRA_GIVE_UP ? 'n' : '?'; }
        return out;
    }

    /** When each EXTRA value was last read (the 'now' given to tick), null if never: to count a reading once. */
    times() {
        const out = {};
        for (const name of Object.keys(ALL)) { const e = this.x[name]; out[name] = e && e.at > -1e12 ? e.at : null; }
        return out;
    }

    /** The EXTRA values by name: a number while it is at most 30 s old, else null. */
    extra(now) {
        const out = {};
        for (const name of Object.keys(ALL)) { const e = this.x[name]; out[name] = e && now - e.at <= EXTRA_FRESH_MS ? e.v : null; }
        return out;
    }

    fresh(now) {
        const ok = (x) => (x && now - x.at <= FRESH_MS ? x.v : null);
        return { cat: ok(this.cat), after: ok(this.after) };
    }
}

module.exports = { DmeExhaust, CAT, AFTER, EXTRA, COOL, AFTER_OFF, POLL_MS, RETRY_MS, FRESH_MS, EXTRA_PER_ASK, EXTRA_FRESH_MS, AFTER_OFF_MS, AFTER_OFF_MAX_MS, AFTER_POLL_MS };
