'use strict';

// Warm-Up's reader for the DME's own exhaust temperatures (apps/warmup/dme_exhaust.js), against a
// fake reader: how often it asks, when it gives up, what counts as fresh. No car needed:
//   node kit/tools/test_dme_exhaust.js

const assert = require('assert');
const path = require('path');
const { DmeExhaust, CAT, AFTER, EXTRA, AFTER_OFF, POLL_MS, RETRY_MS, FRESH_MS, EXTRA_PER_ASK, EXTRA_FRESH_MS, AFTER_OFF_MS, AFTER_OFF_MAX_MS, AFTER_POLL_MS } = require(path.join(__dirname, '..', '..', 'apps', 'warmup', 'dme_exhaust.js'));
const { check } = require(path.join(__dirname, '..', 'runtime', 'readonly-diag.js'));

const tick = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };
const NAMES = Object.keys(EXTRA);
function fake(values) {
    const asked = [];
    return { asked, value: (name, list) => { asked.push(name); return Promise.resolve(values[name] === undefined ? null : values[name]); } };
}

const checks = [
    ['every request it can make passes the read-only check', () => {
        for (const c of CAT.concat(AFTER, ...NAMES.map((n) => EXTRA[n]))) {
            if (c.obd) check(0x12, 0x01, [parseInt(c.obd, 16)], false);
            else check(0x12, 0x22, [parseInt(c.did.slice(0, 2), 16), parseInt(c.did.slice(2), 16)], false);
        }
    }],
    ['decodes like Live Data: catalyst 0.1 C -40, after-catalyst signed 0.1 K', () => {
        const dec = (c, bytes) => { let raw = 0; bytes.forEach((b) => { raw = raw * 256 + b; }); if (c.signed && raw >= 32768) raw -= 65536; return raw * c.factor + c.offset; };
        assert(Math.abs(dec(CAT[0], [0x1F, 0x40]) - 760) < 0.01);              // 8000 * 0.1 - 40
        assert(Math.abs(dec(AFTER[0], [0x2A, 0x30]) - 806.86) < 0.01);         // 10800 * 0.1 - 273.14
        assert(Math.abs(dec(AFTER[0], [0xFF, 0x9C]) - -283.14) < 0.01);        // signed: -100 * 0.1 - 273.14
    }],
    ['asks about once a second while the engine runs, never twice at once, not at all when off', async () => {
        const rd = fake({ cat: 640, after: 600 }), dme = new DmeExhaust({ reader: rd });
        dme.tick(false, 0); await tick();
        assert.strictEqual(rd.asked.length, 0);
        dme.tick(true, 0); dme.tick(true, 10); await tick(); await tick();
        assert.deepStrictEqual(rd.asked, ['cat', 'after'].concat(NAMES.slice(0, EXTRA_PER_ASK)));
        dme.tick(true, POLL_MS - 1); await tick();
        assert.strictEqual(rd.asked.length, 2 + EXTRA_PER_ASK);
        dme.tick(true, POLL_MS); await tick(); await tick();
        assert.strictEqual(rd.asked.length, 2 * (2 + EXTRA_PER_ASK));
        assert.strictEqual(dme.state, 'reading');
    }],
    ['fresh only for a few seconds', async () => {
        const dme = new DmeExhaust({ reader: fake({ cat: 640 }) });
        dme.tick(true, 1000); await tick(); await tick();
        assert.deepStrictEqual(dme.fresh(1000 + FRESH_MS), { cat: 640, after: null });
        assert.deepStrictEqual(dme.fresh(1001 + FRESH_MS), { cat: null, after: null });
    }],
    ['the other readings take turns, two a second, and one that never answers is dropped', async () => {
        const rd = fake({ cat: 640, flap: 35, afterRun: 120, pump: 0 }), dme = new DmeExhaust({ reader: rd });
        let t = 0;
        const rounds = Math.ceil(NAMES.length / EXTRA_PER_ASK);
        for (let i = 0; i < rounds; i++) { dme.tick(true, t); await tick(); t += POLL_MS; }
        const x = dme.extra(t);
        assert.strictEqual(x.flap, 35); assert.strictEqual(x.afterRun, 120); assert.strictEqual(x.pump, 0);
        assert.strictEqual(x.air, null, 'a value the car never gave');
        assert.deepStrictEqual(NAMES.filter((n) => rd.asked.indexOf(n) < 0), [], 'every reading was asked for once');
        for (let i = 0; i < 2 * rounds; i++) { dme.tick(true, t); await tick(); t += POLL_MS; }     // three misses each by now
        rd.asked.length = 0;
        for (let i = 0; i < rounds; i++) { dme.tick(true, t); await tick(); t += POLL_MS; }
        const others = rd.asked.filter((n) => n !== 'cat' && n !== 'after');
        assert(others.length > 0 && others.every((n) => ['flap', 'afterRun', 'pump'].indexOf(n) >= 0), 'still asking for values the car does not have: ' + rd.asked);
        assert.strictEqual(dme.extra(t + EXTRA_FRESH_MS + POLL_MS).flap, null, 'old values are not shown as current');
    }],
    ['after the engine stops it watches the pump and fan every 2 s for three minutes, then is silent', async () => {
        const vals = { cat: 640, pump: 0, afterRun: 150 }, rd = fake(vals), dme = new DmeExhaust({ reader: rd });
        dme.tick(true, 0); await tick();
        rd.asked.length = 0;
        dme.tick(false, 1000); await tick(); dme.tick(false, 2000); await tick(); dme.tick(false, 3000); await tick(); dme.tick(false, 5000); await tick();
        assert.strictEqual(dme.state, 'after-run');
        assert(rd.asked.length > 0 && rd.asked.every((n) => AFTER_OFF.indexOf(n) >= 0), 'asked for more than the pump and fan with the engine off: ' + rd.asked);
        assert.strictEqual(rd.asked.length, 2 * EXTRA_PER_ASK, 'asks every ' + AFTER_POLL_MS + ' ms once stopped: ' + rd.asked);
        assert.strictEqual(dme.extra(5000).pump, 0);
        rd.asked.length = 0;
        dme.tick(false, AFTER_OFF_MS + 1); await tick();
        assert.strictEqual(rd.asked.length, 0, 'still asking after three minutes with the pump off');
        assert.strictEqual(dme.state, 'off');
    }],
    ['while the pump is seen running on it keeps watching, to eleven minutes at most, and stops once the pump does', async () => {
        const run = async (pumpOffAt) => {
            const vals = { cat: 640, pump: 60 }, rd = fake(vals), dme = new DmeExhaust({ reader: rd });
            dme.tick(true, 0); await tick();
            let last = 0;
            for (let t = 1000; t <= AFTER_OFF_MAX_MS + 60000; t += 1000) {
                if (t >= pumpOffAt) vals.pump = 0;
                const n = rd.asked.length;
                dme.tick(false, t); await tick();
                if (rd.asked.length > n) last = t;
            }
            return { last, state: dme.state };
        };
        const whole = await run(Infinity);
        assert(whole.last > AFTER_OFF_MAX_MS - 2 * AFTER_POLL_MS && whole.last <= AFTER_OFF_MAX_MS, 'a pump that never stops: last asked at ' + whole.last);
        assert.strictEqual(whole.state, 'off');
        const five = await run(300000);
        assert(five.last >= 300000 && five.last < 300000 + 10000, 'a pump that stops after five minutes: last asked at ' + five.last);
        // a reading from before the stop does not count as "seen running": only what is read after it
        const vals = { cat: 640, pump: 60 }, rd = fake(vals), dme = new DmeExhaust({ reader: rd });
        for (let t = 0; t < 8000; t += 1000) { dme.tick(true, t); await tick(); }
        assert.strictEqual(dme.extra(8000).pump, 60);
        delete vals.pump;                                   // (stopped, the car says nothing more about it)
        let t = 8000;
        for (; t <= AFTER_OFF_MS + 12000; t += 1000) { dme.tick(false, t); await tick(); }
        assert.strictEqual(dme.state, 'off', 'the watch ran on for a pump only seen before the stop');
    }],
    ['a value that has answered is never dropped; one out of range is odd, not missing', async () => {
        const vals = { cat: 640, pump: 60, afterRun: 65535, lambda: 15.99, pumpFault: 4 }, rd = fake(vals), dme = new DmeExhaust({ reader: rd });
        const rounds = Math.ceil(NAMES.length / EXTRA_PER_ASK);
        let t = 0;
        for (let i = 0; i < rounds; i++) { dme.tick(true, t); await tick(); t += POLL_MS; }
        assert.strictEqual(dme.extra(t).lambda, 15.99, 'lambda at fuel cut-off is a real reading');
        assert.strictEqual(dme.extra(t).pumpFault, 4, 'a status number is taken as it comes');
        assert.strictEqual(dme.extra(t).afterRun, null, 'a time of 65535 s is not used');
        const ans = dme.answers();
        assert.strictEqual(ans.afterRun, 'odd'); assert.strictEqual(ans.pump, 'y'); assert.strictEqual(ans.lambda, 'y');
        assert.strictEqual(dme.times().pump !== null && dme.times().afterRun === null, true);
        // the DME goes quiet for a while (asleep after the stop), then answers again
        delete vals.pump; delete vals.afterRun;
        for (let i = 0; i < 3 * rounds; i++) { dme.tick(true, t); await tick(); t += POLL_MS; }
        assert.strictEqual(dme.answers().air, 'n');
        vals.pump = 40;
        rd.asked.length = 0;
        for (let i = 0; i < rounds; i++) { dme.tick(true, t); await tick(); t += POLL_MS; }
        assert(rd.asked.indexOf('pump') >= 0 && rd.asked.indexOf('afterRun') >= 0, 'values that had answered lost their turn: ' + rd.asked);
        assert(rd.asked.indexOf('air') < 0, 'a value the car never had is still asked: ' + rd.asked);
        assert.strictEqual(dme.extra(t).pump, 40);
    }],
    ['a DME that never answers is asked only every 30 s', async () => {
        const rd = fake({}), dme = new DmeExhaust({ reader: rd });
        let t = 0;
        for (let i = 0; i < 5; i++) { dme.tick(true, t); await tick(); await tick(); t += POLL_MS; }
        assert.strictEqual(dme.state, 'no answer');
        const n = rd.asked.length;
        dme.tick(true, t); await tick();
        assert.strictEqual(rd.asked.length, n, 'asked again after a second');
        dme.tick(true, t - POLL_MS + RETRY_MS); await tick(); await tick();
        assert.strictEqual(rd.asked.length, n + 2);
    }],
    ['a link that skips the DME after five silent requests is woken each round, so the reader gets going again', async () => {
        // the link as kit/readonly-diag.js is: silent after 5 misses in a row, answering nothing until woken
        const link = { n: 0, woke: 0, silent() { return this.n >= 5; }, wake() { this.n = 0; this.woke++; } };
        let up = false;
        const rd = { value: (name) => { if (link.silent()) return Promise.resolve(null); if (!up) { link.n++; return Promise.resolve(null); } link.n = 0; return Promise.resolve(name === 'cat' ? 640 : name === 'after' ? 520 : 10); } };
        const dme = new DmeExhaust({ reader: rd, link });
        let t = 0;
        for (let i = 0; i < 8; i++) { dme.tick(true, t); await tick(); await tick(); t += POLL_MS; }
        assert.strictEqual(dme.state, 'no answer');
        up = true;                                   // the DME is awake now
        t += RETRY_MS; dme.tick(true, t); await tick(); await tick(); await tick();
        assert(link.woke >= 1, 'never woken');
        assert.strictEqual(dme.state, 'reading');
        assert.strictEqual(dme.fresh(t).cat, 640);
    }],
    ['a value that got no reply at all is tried again within a minute; only a refusal leaves it for ten', async () => {
        const raws = {};
        const rd = { raws, value: (name, list) => { if (name === 'cat') return Promise.resolve(640); if (name === 'after') return Promise.resolve(520); raws[18 + ':' + list[0].did] = { why: name === 'fan' ? 'NRC 31' : 'no reply' }; return Promise.resolve(null); } };
        const dme = new DmeExhaust({ reader: rd });
        let t = 0;
        for (let i = 0; i < 80; i++) { dme.tick(true, t); await tick(); await tick(); t += POLL_MS; }
        const a = dme.answers();
        assert.strictEqual(a.fan, 'n', 'refused: this car does not have it');
        assert.strictEqual(a.flap, '?', 'silence is not a no');
        assert(dme.x.flap.next - t < 61000, 'asked again within a minute');
    }],
];

(async () => {
    let failed = 0;
    for (const [name, fn] of checks) {
        try { await fn(); console.log('ok   ' + name); } catch (e) { failed++; console.error('FAIL ' + name + '\n     ' + e.message); }
    }
    if (failed) { console.error(failed + ' of ' + checks.length + ' failed'); process.exit(1); }
    console.log('DME exhaust reader checks passed (' + checks.length + ').');
})();
