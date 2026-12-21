'use strict';
/**
 * readings.js - what the engine unit says of the cooling system, read live (22 ReadDataByIdentifier, read only)
 * for the Cooling tab, and the few of them the Intercooler tab shows next to its buttons.
 *
 * The identifiers and their scalings are BMW's own, from the DME8FF_R description (Bosch MG1 / DME8: B38, B48,
 * B58), as Warm-Up's Cooling tab read them before this app took it over. Which of them a given car answers shows
 * on the page: a value its unit has not got stays "--".
 *
 *   const r = new Readings(link, { now });      link: link.js (readDid); now: a steady clock in ms
 *   r.want('all' | ['fan', 'charge', ...] | null)   what the page on screen shows (null: nothing is asked)
 *   r.tick(now)                                 call often (every frame): starts the next read when it is time and
 *                                               none is out. A promise while one is out, else null
 *   r.values(now)                               { flap: 35, fan: 40, ... }, null where not known or no longer fresh.
 *                                               The SAME object until something changed: do not write to it
 *   r.ver                                       counts up whenever a value changed (the page draws again then)
 *
 * One read an identifier, however many figures it carries (40E6 / 40E7: a pump's speed and its current). The ones
 * that move while you watch (flaps, fan, pumps, the air and radiator temperatures) come round every FAST_MS, the
 * rest every SLOW_MS; one request at a time, a short breath between two.
 *
 * An identifier the unit refuses is one this car has not got: after two refusals in a row (one alone may be the
 * unit's answer to another app's read: a refusal names no identifier) it is left for BENCH_MS. One that gets no
 * answer at all (the link busy, the unit asleep) keeps its turn, a little slower after a few in a row. A value
 * outside what is believable is not shown.
 */
const FAST_MS = 2500, SLOW_MS = 10000, GAP_MS = 60, READ_MS = 1500;
const FRESH_MS = 30000;              // a figure is shown this long after its read (a slow link takes a while to come round)
const BENCH_MS = 600000, QUIET_N = 4, QUIET_MS = 15000;
const REFUSED = [0x11, 0x12, 0x31, 0x7E, 0x7F];

const fld = (k, o) => Object.assign({ k, bytes: 2, at: 0, factor: 1, offset: 0, signed: false, min: null, max: null }, o);
const row = (did, fast, f) => ({ did, id: [did >> 8, did & 0xFF], fast, f });
const LIST = [
    // the grille air flaps
    row(0x58D3, true, [fld('flap', { factor: 0.5, min: 0, max: 360 })]),                              // now, degrees
    row(0x58D2, false, [fld('flapSet', { factor: 0.5, min: 0, max: 360 })]),                          // where the DME wants them
    row(0x4AD2, false, [fld('flapUpper', { bytes: 1 })]),                                             // status of the upper flap
    row(0x4AD3, false, [fld('flapLower', { bytes: 1 })]),                                             // ... and of the lower
    // the radiator and the fan
    row(0x5890, true, [fld('radOut', { bytes: 1, factor: 0.75, offset: -48, min: -40, max: 140 })]),  // coolant leaving the radiator, C
    row(0x4310, false, [fld('coolSet', { signed: true, factor: 0.01, min: 20, max: 130 })]),          // the coolant temperature the DME aims for
    row(0x5594, true, [fld('fan', { signed: true, factor: 0.01, min: -1, max: 101 })]),               // electric fan asked for, %
    row(0x6509, false, [fld('fanRpm', { bytes: 1, factor: 20, min: 0, max: 5100 })]),                 // fan speed asked for over LIN, rpm
    row(0x5950, false, [fld('fanAmp', { bytes: 1, offset: -55, min: -5, max: 120 })]),                // fan current, A
    row(0x5952, false, [fld('fanTemp', { bytes: 1, offset: -55, min: -40, max: 150 })]),              // the fan's own electronics, C
    // the heat management valve (B48TU, B58TU) or the map thermostat's heater (engines with one)
    row(0x595A, true, [fld('valve', { signed: true, factor: 0.01220703125, min: -5, max: 105 })]),
    row(0x57C6, false, [fld('valveSet', { signed: true, factor: 0.01220703125, min: -5, max: 105 })]),
    row(0x64C9, false, [fld('kft', { signed: true, factor: 0.01, min: -1, max: 101 })]),
    // the electric turbo coolant pump: PWM drive, else its LIN output (of 250), else its own speed figure
    row(0x6504, true, [fld('pump', { signed: true, factor: 0.01, min: -1, max: 101 })]),
    row(0x6510, true, [fld('pumpLin', { bytes: 1, factor: 0.4, min: 0, max: 100 })]),
    row(0x40E6, true, [fld('pumpSpd', { bytes: 1, at: 5, factor: 0.4, min: 0, max: 102 }), fld('pumpAmp', { bytes: 1, at: 2, factor: 0.2, min: 0, max: 40 })]),
    row(0x560A, false, [fld('pumpTemp', { signed: true, offset: -50, min: -40, max: 160 })]),         // its electronics, which sit in its coolant, C
    row(0x59DB, false, [fld('afterRun', { min: 0, max: 3600 })]),                                     // s it is to run on after a stop
    row(0x555B, false, [fld('pumpFault', { bytes: 1 })]),                                             // 0 = pump OK, 3 = not OK
    // the charge air cooler's (intercooler's) pump, the same way
    row(0x6506, true, [fld('icPump', { signed: true, factor: 0.01, min: -1, max: 101 })]),
    row(0x6511, true, [fld('icLin', { bytes: 1, factor: 0.4, min: 0, max: 100 })]),
    row(0x40E7, true, [fld('icSpd', { bytes: 1, at: 5, factor: 0.4, min: 0, max: 102 }), fld('icAmp', { bytes: 1, at: 2, factor: 0.2, min: 0, max: 40 })]),
    row(0x560F, false, [fld('icTemp', { signed: true, offset: -50, min: -40, max: 160 })]),           // the nearest thing to the low temperature circuit's coolant
    row(0x59DC, false, [fld('icAfter', { min: 0, max: 3600 })]),
    // the air
    row(0x580F, true, [fld('intake', { bytes: 1, factor: 0.75, offset: -48, min: -40, max: 150 })]),  // intake air, C
    row(0x59D4, true, [fld('charge', { factor: 0.0234375, offset: -273.15, min: -40, max: 200 })]),   // charge air before the throttle, C
    row(0x5564, false, [fld('condWater', { factor: 0.015625, min: 0, max: 1024 })]),                  // g of water that can have condensed in the cooler
    row(0x5563, false, [fld('condLimit', { factor: 0.00003052, min: 0, max: 2.01 })]),                // its blend factor towards the filling limit
    row(0x4201, false, [fld('airPress', { factor: 0.0390625, min: 500, max: 1100 })]),                // ambient pressure, hPa
    // the fuel the engine burns, kg/h: what the heat going into coolant and oil is worked out from
    row(0x4521, false, [fld('fuel', { factor: 0.1, min: 0, max: 400 })]),
];
const KEYS = [].concat.apply([], LIST.map((r) => r.f.map((f) => f.k)));

/** One figure out of a reply's data bytes, or null: too short, or not believable. */
function decode(f, data) {
    if (!data || data.length < f.at + f.bytes) return null;
    let raw = f.bytes === 1 ? data[f.at] : (data[f.at] << 8) | data[f.at + 1];
    if (f.signed && f.bytes === 2 && raw >= 0x8000) raw -= 0x10000;
    const v = raw * f.factor + f.offset;
    if ((f.min !== null && v < f.min) || (f.max !== null && v > f.max)) return null;
    return v;
}

class Readings {
    constructor(link, opts) {
        opts = opts || {};
        this.link = link;
        this.now = opts.now || Date.now;
        this.rows = LIST.map((r) => ({ r, due: 0, bench: 0, refused: 0, quiet: 0, wanted: false }));
        this.val = {}; this.at = {};
        KEYS.forEach((k) => { this.val[k] = null; this.at[k] = -1e12; });
        this.ver = 0;
        this.out = false;                  // a read is out
        this.nextAt = 0;                   // not before this (the breath between two)
        this.any = false;                  // something is wanted
        this._view = null; this._expire = 0;
    }

    /** What the page on screen shows: 'all', a list of value names, or null. */
    want(what) {
        if (what === this._want) return;
        this._want = what;
        const all = what === 'all', list = Array.isArray(what) ? what : [];
        this.any = false;
        for (const e of this.rows) {
            e.wanted = all || e.r.f.some((f) => list.indexOf(f.k) >= 0);
            if (e.wanted) this.any = true;
        }
    }

    /** Start the next read when it is time. A promise while one is out, else null. */
    tick(now) {
        if (this.out) return this._p;
        if (!this.any || now < this.nextAt || !this.link || !this.link.available) return null;
        let pick = null;
        for (const e of this.rows) {
            if (!e.wanted || now < e.due || now < e.bench) continue;
            if (!pick || e.due < pick.due) pick = e;
        }
        if (!pick) return null;
        this.out = true;
        pick.due = now + (pick.r.fast ? FAST_MS : SLOW_MS);
        const done = () => { this.out = false; this._p = null; this.nextAt = this.now() + GAP_MS; };
        this._p = this.link.readDid(pick.r.id, READ_MS).then((res) => { this._take(pick, res); done(); }, () => { done(); });
        return this._p;
    }

    _take(e, res) {
        const now = this.now();
        if (res && res.ok) {
            e.refused = 0; e.quiet = 0;
            for (const f of e.r.f) {
                const v = decode(f, res.data);
                if (v === null) continue;                          // (short or not believable: the last good one runs out by itself)
                if (this.val[f.k] !== v || this.at[f.k] < 0) this._changed();
                this.val[f.k] = v; this.at[f.k] = now;
            }
            // (a figure that came back fresh moves the time the view has to be looked at again)
            this._expire = 0;
            return;
        }
        if (res && REFUSED.indexOf(res.nrc) >= 0) {
            e.quiet = 0;
            if (++e.refused >= 2) { e.refused = 0; e.bench = now + BENCH_MS; }
            return;
        }
        e.refused = 0;
        if (++e.quiet >= QUIET_N) { e.quiet = 0; e.due = now + QUIET_MS; }
    }

    _changed() { this.ver++; this._view = null; }

    /** The values by name, null where not known or no longer fresh. The same object until something changed. */
    values(now) {
        if (this._view && now < this._expire) return this._view;
        const out = {};
        let expire = Infinity, same = !!this._view;
        for (const e of this.rows) {
            for (const f of e.r.f) {
                const until = this.at[f.k] + FRESH_MS, v = now < until ? this.val[f.k] : null;
                out[f.k] = v;
                if (v !== null && until < expire) expire = until;
                if (same && this._view[f.k] !== v) same = false;
            }
        }
        this._expire = expire;
        if (same) return this._view;                               // (looked at again, nothing ran out)
        if (this._view) this.ver++;                                // a value ran out
        this._view = out;
        return out;
    }
}

module.exports = { Readings, LIST, KEYS, decode, FAST_MS, SLOW_MS, GAP_MS, BENCH_MS, FRESH_MS };
