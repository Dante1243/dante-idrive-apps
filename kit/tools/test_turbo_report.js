'use strict';

// Warm-Up's turbo report (apps/warmup/turbo_report.js): what the DME's readings add up to over a drive,
// as text for one QR code. No car needed:
//   node kit/tools/test_turbo_report.js

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const { TurboReport } = require(path.join(ROOT, 'apps', 'warmup', 'turbo_report.js'));
const { plainPages } = require(path.join(ROOT, 'kit', 'runtime', 'qrlog.js'));

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-report-')), 'turbo_report.json');
// the DME's readings come round every 5 s (dme_exhaust.js reads two a second in turn); in between, the
// app still holds the last one. clock: the time the app gives the reader, ms
let clock = 0, held = {}, heldAt = {};
const fresh = () => { clock = 0; held = {}; heldAt = {}; };
/** secs of samples 100 ms apart; x = what the DME would answer now, read every 'every' s */
function feed(rep, d, tt, x, secs, every) {
    every = every || 5;
    for (let i = 0; i < secs * 10; i++) {
        if (Math.round(clock) % (every * 1000) === 0) for (const k of Object.keys(x)) { if (x[k] !== null && x[k] !== undefined) { held[k] = x[k]; heldAt[k] = clock; } else { delete held[k]; delete heldAt[k]; } }
        rep.sample(d, tt, Object.assign({}, held), 0.1, Object.assign({}, heldAt));
        clock += 100;
    }
}
const RUN = { running: true, fuelCut: false, flow: 25, Th: 400, Tb: 120, soak: 150, Tw: 600 };
const OFF = { running: false, fuelCut: false, flow: 0, Th: 380, Tb: 125, soak: 150, Tw: 500 };
/** A drive: town with the flaps shut, a motorway stretch with them open, then a stop with the pump running on. */
function drive(rep) {
    feed(rep, { speed: 50, coolant: 88 }, RUN, { flap: 0, flapState: 0, air: 80, fuel: 5.6, lambda: 1, pump: 0, afterRun: 0, fan: 0, stood: 3400 }, 60);
    feed(rep, { speed: 110, coolant: 102 }, Object.assign({}, RUN, { Th: 500 }), { flap: 60, flapState: 2, air: 90, fuel: 6.1, lambda: 1, pump: 0, afterRun: 150, fan: 0 }, 40);
    feed(rep, { speed: 0, coolant: 100 }, OFF, { pump: 80, afterRun: 140, fan: 60 }, 70);
    feed(rep, { speed: 0, coolant: 100 }, Object.assign({}, OFF, { Th: 300 }), { pump: 0, afterRun: 0, fan: 0 }, 60);
}

const checks = [
    ['flaps by speed, the flap states, and the coolant they open at: each reading counted once', () => {
        fresh();
        const rep = new TurboReport({ version: '1.13.2' });
        drive(rep);
        const t = rep.text();
        assert(/5-40 -, 40-70 0\/0\/0% 12,/.test(t), 'town, flaps shut, 60 s at a reading every 5 s: ' + t);
        assert(/100\+ 60\/60\/100% 8/.test(t), 'motorway, flaps open: ' + t);
        assert(/flap state -> avg deg: 0 -> 0 \(12\), 2 -> 60 \(8\)/.test(t), t);
        assert(/coolant while flaps shut 88 C, open 102 C/.test(t), t);
    }],
    ['the measured flow against the model, per flow band', () => {
        fresh();
        const rep = new TurboReport({ version: '1.13.2' });
        drive(rep);
        // (80 + 5.6) / 3.6 = 23.8 g/s and (90 + 6.1) / 3.6 = 26.7 g/s against the model's 25: 0.95 and 1.07, 12 and 8 readings
        assert(/15-40 1 20,/.test(rep.text()), rep.text());
    }],
    ['a reading from before a pull is not counted against the pull', () => {
        fresh();
        const rep = new TurboReport({ version: '1.13.2' });
        const x = { flap: 0, air: 80, fuel: 5.6, lambda: 1, pump: 0 };
        feed(rep, { speed: 60, coolant: 90 }, RUN, x, 21, 30);                 // read at 0 s, the next due at 30 s
        // a 6 s pull at 130 g/s: the app still holds the cruise's readings all through it
        feed(rep, { speed: 120, coolant: 90 }, Object.assign({}, RUN, { flow: 130 }), { flap: 0, air: 430, fuel: 38, lambda: 0.82, pump: 0 }, 6, 30);
        let t = rep.text();
        assert(/100\+ -$/m.test(t.split('\n').find((l) => /^flow/.test(l))), 'the cruise reading went to the pull\'s band: ' + t);
        assert(/at full load -/.test(t), 'a cruise lambda counted as full load: ' + t);
        assert(/100\+ -$/m.test(t.split('\n').find((l) => /^flaps/.test(l))), 'the cruise flap reading counted at 120 km/h: ' + t);
        // the reading that arrives during a pull held long enough does count
        feed(rep, { speed: 120, coolant: 90 }, Object.assign({}, RUN, { flow: 130 }), { flap: 0, air: 430, fuel: 38, lambda: 0.82, pump: 0 }, 6, 30);
        t = rep.text();
        assert(/100\+ 1 1$/m.test(t.split('\n').find((l) => /^flow/.test(l))), '(430 + 38) / 3.6 = 130 g/s against 130: ' + t);
        assert(/at full load 0\.82/.test(t), t);
        // and a reading that lands while the flow is jumping is left out (it cannot be paired with either)
        feed(rep, { speed: 120, coolant: 90 }, Object.assign({}, RUN, { flow: 130 }), x, 23.9, 30);
        feed(rep, { speed: 120, coolant: 90 }, Object.assign({}, RUN, { flow: 20 }), x, 1, 30);         // (the reading comes 0.1 s into the lift)
        const n = (rep.text().split('\n').find((l) => /^flow/.test(l)).match(/ (\d+)(,|$)/g) || []).length;
        assert.strictEqual(n, 2, 'a reading during a jump was counted: ' + rep.text());
    }],
    ['the stop: what was planned, how long the pump ran, what the plan read later, the housing as it cools', () => {
        fresh();
        const rep = new TurboReport({ version: '1.13.2' });
        drive(rep);
        const t = rep.text();
        assert(/1 stops/.test(t), t);
        assert(/last stop: planned 150 s, pump seen running 65 s \(most 65\), plan read \+10s 140 \+60s 140 \+120s 0/.test(t), t);
        assert(/model at that stop: housing 380, bearing 125, soak 150, wheel 500; housing \+60s 380 \+120s 300 \+300s -/.test(t), t);
        assert(/after-run max 150 s/.test(t), t);
        assert(/fan avg idling -%, moving 0%, engine off 32%/.test(t), t);
        assert(/this drive: stood 3400 s, coolant at start 88 C/.test(t), t);
    }],
    ['the auto start-stop is not a stop, and does not begin a new drive', () => {
        fresh();
        const rep = new TurboReport({ version: '1.13.2' });
        feed(rep, { speed: 50, coolant: 30 }, RUN, { stood: 30000 }, 20);
        feed(rep, { speed: 0, coolant: 80 }, OFF, {}, 15);                      // at the lights
        feed(rep, { speed: 30, coolant: 80 }, RUN, { stood: 15 }, 20);
        let t = rep.text();
        assert(/0 stops/.test(t) && /stood 30000 s, coolant at start 30 C/.test(t), t);
        feed(rep, { speed: 0, coolant: 90 }, OFF, {}, 120);                     // parked
        feed(rep, { speed: 30, coolant: 70 }, RUN, { stood: 120 }, 20);
        t = rep.text();
        assert(/1 stops/.test(t) && /stood 120 s, coolant at start 70 C/.test(t), t);
    }],
    ['what the car never said reads as -, and a demo drive is not counted', () => {
        fresh();
        const rep = new TurboReport({ version: '1.13.2' });
        feed(rep, { speed: 50, coolant: 88, demo: true }, RUN, { flap: 30 }, 10);
        fresh();
        feed(rep, { speed: 50, coolant: 88 }, RUN, { flap: null, air: null, pump: null, afterRun: null }, 10);
        const t = rep.text({ answers: { flap: 'n', pump: '?', afterRun: 'odd' }, learn: [-40, -20.4, 0, 0, 0], dme: 'reading' });
        assert(/0\.00 h running/.test(t) && /stop -, 5-40 -, 40-70 -/.test(t), t);
        assert(/answers: flap n, pump \?, afterRun odd/.test(t) && /gas correction learned -40\/-20\/0\/0\/0 C, DME reading/.test(t), t);
        assert(!/NaN|undefined|null/.test(t), t);
        // readings given without their times are not counted at all (they cannot be told apart from old ones)
        const bare = new TurboReport({ version: '1.13.2' });
        for (let i = 0; i < 100; i++) bare.sample({ speed: 50, coolant: 88 }, RUN, { flap: 30, air: 80 }, 0.1);
        assert(/5-40 -, 40-70 -/.test(bare.text()), bare.text());
    }],
    ['kept across a restart, started again by a new version', () => {
        fresh();
        const file = tmp(), a = new TurboReport({ version: '1.13.2', file });
        drive(a); a.save();
        const b = new TurboReport({ version: '1.13.2', file });
        assert.strictEqual(b.text(), a.text());
        const c = new TurboReport({ version: '1.14.0', file });
        assert(/0\.00 h running, 0 stops/.test(c.text()), c.text());
    }],
    ['a full report fits two QR codes of the medium size', () => {
        fresh();
        const rep = new TurboReport({ version: '1.13.2' });
        for (let i = 0; i < 40; i++) drive(rep);
        const answers = {}; ['flap', 'flapSet', 'flapState', 'flapUpper', 'flapLower', 'afterRun', 'pump', 'pumpRpm', 'pumpFault', 'fan', 'air', 'fuel', 'lambda', 'stood'].forEach((k) => { answers[k] = 'odd'; });
        const t = rep.text({ answers, learn: [-140, -120, -100, -110, -120], dme: 'after-run' });
        const pages = plainPages(t, 'medium', 'Warm-Up 1.13.2');
        console.log('    ' + Buffer.byteLength(t) + ' bytes, ' + pages.length + ' code(s)');
        assert(pages.length <= 2, pages.length + ' codes');
    }],
];

let failed = 0;
for (const [name, fn] of checks) {
    try { fn(); console.log('ok   ' + name); } catch (e) { failed++; console.error('FAIL ' + name + '\n     ' + e.message); }
}
if (failed) { console.error(failed + ' of ' + checks.length + ' failed'); process.exit(1); }
console.log('Turbo report checks passed (' + checks.length + ').');
