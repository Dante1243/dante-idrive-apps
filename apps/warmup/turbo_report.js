'use strict';
/*
 * turbo_report.js - what the car's own readings said over the drives, as a few lines of text.
 *
 * The heat model (turbo_thermal.js) has constants no paper gives for this car: how much air reaches
 * the turbo with the grille flaps shut or open, how long the electric pump runs on, how far the
 * estimated exhaust flow is from the measured one. The DME knows (dme_exhaust.js EXTRA); this adds
 * its readings up while driving, in bands of road speed and exhaust flow, and gives them back as
 * text short enough for one QR code (Settings > Turbo report as QR), so nobody needs SSH to send it.
 *
 *   const rep = new TurboReport({ version: '1.13.2', file: '<data>/turbo_report.json' });
 *   rep.sample(d, turbo, dme.extra(now), dt, dme.times());   // every sample: d = the car's data, dt in s
 *   rep.save();                             // now and then
 *   rep.text({ answers, learn, dme })       // the report
 *
 * A DME reading is some seconds old by the time its turn comes round again, so each is counted once,
 * when it arrives, against the speed and the model's flow of that moment: never a reading from before
 * a pull against the pull. (The counts in the text are readings, not seconds.) What needs time, the
 * model's own figures and the seconds after a stop, runs on dt.
 *
 * It starts again when the app's version changes: a new version has a new model to check.
 * Nothing here is used by the model.
 */
const fs = require('fs');

const FORMAT = 2;
const SPEEDS = [5, 40, 70, 100];            // km/h: stopped, town, 40-70, 70-100, faster
const FLOWS = [5, 15, 40, 100];             // g/s of exhaust, as the model works it out: idle ... full load
const SPEED_NAMES = ['stop', '5-40', '40-70', '70-100', '100+'], FLOW_NAMES = ['<5', '5-15', '15-40', '40-100', '100+'];
const AFTER_AT = [10, 60, 120];             // s after the stop: what the after-run time reads then (does it count down?)
const HOUSE_AT = [60, 120, 300];            // s after the stop: the model's housing then, to hold an infrared reading against
const OPEN_DEG = 5;                         // a flap past this is open
const STOP_S = 30;                          // a stop shorter than this is the auto start-stop, not a stop
const WATCH_S = 720;                        // how long after a stop it follows the pump
const FLOW_TAU = 1.5, STEADY = 0.25;        // the model's flow, smoothed (s); a reading counts while it is within 25% of that
const PAIR_MS = 1500;                       // air and fuel belong together when read this close
const isNum = (x) => typeof x === 'number' && isFinite(x);
const band = (edges, x) => { let i = 0; while (i < edges.length && x >= edges[i]) i++; return i; };
const avg = (p) => (p[0] > 0 ? p[1] / p[0] : null);
const r0 = (x) => (isNum(x) ? String(Math.round(x)) : '-');
const r2 = (x) => (isNum(x) ? (Math.round(x * 100) / 100).toString() : '-');

class TurboReport {
    constructor(opts) {
        opts = opts || {};
        this.version = String(opts.version || '');
        this.file = opts.file || null;
        this.s = this._load() || this._fresh();
        this.seen = {};                 // name -> when the reading last counted was read
        this.wasRunning = null; this.offS = null; this.stopT = null; this.plan = null; this.flowAvg = null;
        this.wantStood = false; this.wantCool = false;
    }

    _fresh() {
        const each = (edges, make) => edges.concat(0).map(make);
        return {
            v: this.version, f: FORMAT, secs: 0, stops: 0, stood: null, cool0: null,
            flap: each(SPEEDS, () => ({ n: 0, sum: 0, max: 0, open: 0 })),       // per speed band, in readings
            states: {},                                                          // flap state number -> [readings, sum of degrees]
            coolShut: [0, 0], coolOpen: [0, 0],                                  // coolant while the flaps are shut / open
            flow: each(FLOWS, () => [0, 0]),                                     // DME flow / model flow, per model flow band
            lamMin: null, lamLoad: [0, 0],
            pump: [0, 0, 0],                                                     // readings while running, of those on, sum of % while on
            afterRunMax: null, stop: null, ranMax: 0,
            fan: [[0, 0], [0, 0], [0, 0]],                                       // idling, moving, engine off
            model: { Th: 0, soak: 0, wheel: 0, band: each(SPEEDS, () => [0, 0]) },   // (by time)
        };
    }

    _load() {
        if (!this.file) return null;
        try {
            const s = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            return s && s.v === this.version && s.f === FORMAT && Array.isArray(s.flap) && s.flap.length === SPEEDS.length + 1 && s.model ? s : null;
        } catch (e) { return null; }
    }

    save() {
        if (!this.file) return;
        try { fs.writeFileSync(this.file, JSON.stringify(this.s)); } catch (e) { /* a report is not worth an error */ }
    }

    /**
     * One sample: d the car's data, tt the heat model, x the DME's extra readings (null where unknown), dt in s,
     * at when each of x was read (dme.times()): a reading counts once, the first time its time is seen.
     */
    sample(d, tt, x, dt, at) {
        if (!d || d.demo) return;
        x = x || {}; at = at || {}; dt = dt > 0 ? dt : 0;
        const nw = {};
        for (const k of Object.keys(x)) { nw[k] = isNum(x[k]) && at[k] != null && at[k] !== this.seen[k]; if (nw[k]) this.seen[k] = at[k]; }
        const s = this.s, run = !!tt.running, v = isNum(d.speed) ? d.speed : 0, b = band(SPEEDS, v);
        if (run) {
            if (this.wasRunning !== true && (this.offS === null || this.offS > STOP_S)) {      // a drive begins
                s.cool0 = null; s.stood = null; this.wantCool = true; this.wantStood = true;
            }
            this.offS = 0; this.stopT = null;
            s.secs += dt;
            if (this.wantCool && isNum(d.coolant)) { s.cool0 = Math.round(d.coolant); this.wantCool = false; }
            if (this.wantStood && nw.stood) { s.stood = Math.round(x.stood); this.wantStood = false; }
            const flow = isNum(tt.flow) ? tt.flow : 0;
            this.flowAvg = this.flowAvg === null ? flow : this.flowAvg + (flow - this.flowAvg) * (1 - Math.exp(-dt / FLOW_TAU));
            const steady = this.flowAvg > 0.5 && Math.abs(flow - this.flowAvg) <= STEADY * this.flowAvg && !tt.fuelCut;
            if (nw.flap) {
                const f = s.flap[b], open = x.flap > OPEN_DEG;
                f.n++; f.sum += x.flap; f.max = Math.max(f.max, x.flap); if (open) f.open++;
                if (isNum(d.coolant)) { const c = open ? s.coolOpen : s.coolShut; c[0]++; c[1] += d.coolant; }
                if (isNum(x.flapState)) {
                    const k = String(Math.round(x.flapState));
                    const e = s.states[k] || (Object.keys(s.states).length < 8 ? (s.states[k] = [0, 0]) : null);
                    if (e) { e[0]++; e[1] += x.flap; }
                }
            }
            if (nw.air && steady) {
                // what the DME measures going through: air, plus the fuel (its own figure read with it, else from lambda)
                const near = (k, ms) => isNum(x[k]) && at[k] != null && Math.abs(at[k] - at.air) <= ms;
                const fuel = near('fuel', PAIR_MS) ? x.fuel : x.air / 14.7 / (near('lambda', 2 * PAIR_MS) && x.lambda < 2 ? x.lambda : 1);
                const f = s.flow[band(FLOWS, this.flowAvg)];
                f[0]++; f[1] += (x.air + fuel) / 3.6 / this.flowAvg;
            }
            if (nw.lambda && steady) {
                s.lamMin = s.lamMin === null ? x.lambda : Math.min(s.lamMin, x.lambda);
                if (this.flowAvg >= FLOWS[FLOWS.length - 1]) { s.lamLoad[0]++; s.lamLoad[1] += x.lambda; }
            }
            if (nw.pump) { s.pump[0]++; if (x.pump > 5) { s.pump[1]++; s.pump[2] += x.pump; } }
            if (nw.afterRun) { s.afterRunMax = Math.max(s.afterRunMax || 0, x.afterRun); this.plan = x.afterRun; }
            if (isNum(tt.Th)) {
                const m = s.model;
                m.Th = Math.max(m.Th, tt.Th); if (isNum(tt.soak)) m.soak = Math.max(m.soak, tt.soak); if (isNum(tt.Tw)) m.wheel = Math.max(m.wheel, tt.Tw);
                m.band[b][0] += dt; m.band[b][1] += tt.Th * dt;
            }
        } else {
            this.flowAvg = null;
            // the stop: what was planned, how long the pump was then seen running, what the plan read later,
            // and the model's housing as it cools (for an infrared reading taken with the bonnet up)
            if (this.wasRunning === true) {
                this.stopT = 0; this.offS = 0;
                const r = (y) => (isNum(y) ? Math.round(y) : null);
                s.stop = { plan: r(this.plan), ran: 0, seen: {}, counted: false, Th: r(tt.Th), Tb: r(tt.Tb), soak: r(tt.soak), wheel: r(tt.Tw), h: {} };
            } else if (this.offS !== null) this.offS += dt;
            if (this.stopT !== null && s.stop) {
                this.stopT += dt;
                if (!s.stop.counted && this.stopT >= STOP_S) { s.stop.counted = true; s.stops++; }
                if (nw.pump && x.pump > 5) { s.stop.ran = Math.round(this.stopT); s.ranMax = Math.max(s.ranMax, s.stop.ran); }
                for (const t of AFTER_AT) if (this.stopT >= t && s.stop.seen[t] === undefined && nw.afterRun) s.stop.seen[t] = Math.round(x.afterRun);
                for (const t of HOUSE_AT) if (this.stopT >= t && s.stop.h[t] === undefined && isNum(tt.Th)) s.stop.h[t] = Math.round(tt.Th);
                if (this.stopT > WATCH_S) this.stopT = null;
            }
        }
        if (nw.fan) { const f = s.fan[!run ? 2 : v < SPEEDS[0] ? 0 : 1]; f[0]++; f[1] += x.fan; }
        this.wasRunning = run;
    }

    /** The report. o.answers: { name: 'y' | 'n' | 'odd' | '?' } (dme.answers()), o.learn: the gas corrections, o.dme: the reader's state. */
    text(o) {
        o = o || {};
        const s = this.s, out = [];
        out.push('Warm-Up ' + this.version + ' turbo report: ' + (s.secs / 3600).toFixed(2) + ' h running, ' + s.stops + ' stops');
        if (o.answers) out.push('answers: ' + Object.keys(o.answers).map((k) => k + ' ' + o.answers[k]).join(', '));
        out.push('flaps by km/h (avg deg/max/% open, readings): ' + s.flap.map((f, i) => SPEED_NAMES[i] + ' ' + (f.n > 0 ? r0(f.sum / f.n) + '/' + r0(f.max) + '/' + r0(100 * f.open / f.n) + '% ' + f.n : '-')).join(', '));
        const st = Object.keys(s.states);
        if (st.length) out.push('flap state -> avg deg: ' + st.map((k) => k + ' -> ' + r0(avg(s.states[k])) + ' (' + s.states[k][0] + ')').join(', '));
        out.push('coolant while flaps shut ' + r0(avg(s.coolShut)) + ' C, open ' + r0(avg(s.coolOpen)) + ' C');
        out.push('flow, DME / model by model g/s (steady only): ' + s.flow.map((f, i) => FLOW_NAMES[i] + ' ' + (f[0] > 0 ? r2(f[1] / f[0]) + ' ' + f[0] : '-')).join(', '));
        out.push('lambda min ' + r2(s.lamMin) + ', at full load ' + r2(avg(s.lamLoad)));
        out.push('pump on ' + (s.pump[0] > 0 ? r0(100 * s.pump[1] / s.pump[0]) + '% of running' + (s.pump[1] > 0 ? ' at ' + r0(s.pump[2] / s.pump[1]) + '%' : '') : '-') + ', after-run max ' + r0(s.afterRunMax) + ' s');
        if (s.stop) {
            out.push('last stop: planned ' + r0(s.stop.plan) + ' s, pump seen running ' + r0(s.stop.ran) + ' s (most ' + r0(s.ranMax) + '), plan read ' + AFTER_AT.map((t) => '+' + t + 's ' + r0(s.stop.seen[t])).join(' '));
            out.push('model at that stop: housing ' + r0(s.stop.Th) + ', bearing ' + r0(s.stop.Tb) + ', soak ' + r0(s.stop.soak) + ', wheel ' + r0(s.stop.wheel)
                + '; housing ' + HOUSE_AT.map((t) => '+' + t + 's ' + r0(s.stop.h[t])).join(' '));
        }
        out.push('fan avg idling ' + r0(avg(s.fan[0])) + '%, moving ' + r0(avg(s.fan[1])) + '%, engine off ' + r0(avg(s.fan[2])) + '%');
        if (o.learn) out.push('gas correction learned ' + o.learn.map((x) => r0(x)).join('/') + ' C, DME ' + (o.dme || '-'));
        out.push('this drive: stood ' + r0(s.stood) + ' s, coolant at start ' + r0(s.cool0) + ' C');
        out.push('model: housing max ' + r0(s.model.Th) + ', soak max ' + r0(s.model.soak) + ', wheel max ' + r0(s.model.wheel) + '; housing avg by km/h ' + s.model.band.map((p, i) => SPEED_NAMES[i] + ' ' + r0(avg(p))).join(', '));
        return out.join('\n');
    }
}

module.exports = { TurboReport, SPEEDS, FLOWS, AFTER_AT, HOUSE_AT, STOP_S };
