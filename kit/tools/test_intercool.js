'use strict';
/* apps/live_adjustments/intercool.js (this fork): flaps open, the charge air cooler's pump and the fan at their top
 * speed, only more cooling, only what the DME has, only with the engine running, handed back when it stops. */
const assert = require('assert');
const path = require('path');
const { Intercool, HOLD_MS, RPM_GRACE_MS } = require(path.join(__dirname, '..', '..', 'apps', 'live_adjustments', 'intercool.js'));

const hx = (a) => a.map((x) => (x < 16 ? '0' : '') + x.toString(16).toUpperCase()).join('');
function rig(has, refuse) {
    const r = { sent: [], reads: [], clock: 100000, rpm: 800, set: { intercool: 'on' } };
    r.link = {
        available: true,
        readDid(d) { r.reads.push(hx(d)); return Promise.resolve(has.indexOf(hx(d)) >= 0 ? { ok: true, data: [0x00, 0x50] } : { ok: false, reason: 'requestOutOfRange' }); },
        sendToDme(sid, data) { const s = hx([sid].concat(data)); r.sent.push(s); return Promise.resolve((refuse || []).indexOf(s.slice(2, 6)) >= 0 ? { ok: false, reason: 'conditionsNotCorrect' } : { ok: true }); },
    };
    r.ic = new Intercool({ settings: { get: (k) => r.set[k] }, log: { info() {}, error() {} } }, { rpm: () => r.rpm, now: () => r.clock });
    return r;
}
const checks = [
    ['Off (as it ships): nothing is read, nothing is sent, the button does nothing', async () => {
        const r = rig(['630C', '6306', '6309']); r.set.intercool = 'off';
        await r.ic.start(r.link); await r.ic.on();
        assert.deepStrictEqual([r.reads, r.sent], [[], []]);
        assert.strictEqual(r.ic.read(), null);
    }],
    ['MAX: flaps 100 = open, pump 93 %, fan flat out, each with 03 (shortTermAdjustment); OEM hands each back with 00', async () => {
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link); await r.ic.on();
        assert.deepStrictEqual(r.sent, ['2F610C030064', '2F6106031DC3', '2F61090300FF']);
        assert(r.ic.view().active && r.ic.view().parts.every((p) => p.state === 'accepted'));
        r.sent.length = 0; await r.ic.off();
        assert.deepStrictEqual(r.sent, ['2F610C00', '2F610600', '2F610900']);
        assert(!r.ic.view().active);
    }],
    ['a car with the two LIN flaps, the LIN pump and another fan gets those instead; both pump controls where both answer', async () => {
        const r = rig(['6213', '6214', '6511', '64DA']);
        await r.ic.start(r.link); await r.ic.on();
        assert.deepStrictEqual(r.sent, ['2F6013030064', '2F6014030064', '2F61110300FA', '2F60DA03FFFF']);
        const b = rig(['630C', '6306', '6311', '6518']);
        await b.ic.start(b.link); await b.ic.on();
        assert.deepStrictEqual(b.sent, ['2F610C030064', '2F6106031DC3', '2F61110300FA', '2F6118032710']);
    }],
    ['a fan whose reads do not answer (a G20 330i): the three controls are tried once, the one the DME takes is kept and handed back', async () => {
        const r = rig(['630C', '6306'], ['6109', '60DA']);
        await r.ic.start(r.link);
        assert(r.ic.view().parts[2].willTry);
        await r.ic.on();
        assert.deepStrictEqual(r.sent, ['2F610C030064', '2F6106031DC3', '2F61090300FF', '2F6118032710']);
        assert.strictEqual(r.ic.view().parts[2].state, 'accepted');
        r.sent.length = 0; r.clock += HOLD_MS; await r.ic.tick();
        assert.deepStrictEqual(r.sent, ['2F610C030064', '2F6106031DC3', '2F6118032710'], 'held with the one that worked');
        r.sent.length = 0; await r.ic.off();
        assert.deepStrictEqual(r.sent, ['2F610C00', '2F610600', '2F611800']);
        const n = rig(['630C', '6306'], ['6109', '6118', '60DA']);
        await n.ic.start(n.link); await n.ic.on(); n.sent.length = 0; n.clock += HOLD_MS; await n.ic.tick();
        assert.deepStrictEqual(n.sent, ['2F610C030064', '2F6106031DC3'], 'all three refused: not tried again');
        assert.strictEqual(n.ic.view().parts[2].state, 'not on this car');
    }],
    ['only what the DME has is sent to; with none of them, nothing', async () => {
        const r = rig(['6306', '6309']);
        await r.ic.start(r.link); await r.ic.on();
        assert.deepStrictEqual(r.sent, ['2F6106031DC3', '2F61090300FF']);
        assert.deepStrictEqual(r.ic.view().parts.map((p) => p.state), ['not on this car', 'accepted', 'accepted']);
        const n = rig([], ['6109', '6118', '60DA']);
        await n.ic.start(n.link); await n.ic.on();
        assert.deepStrictEqual(n.sent, ['2F61090300FF', '2F6118032710', '2F60DA03FFFF'], 'only the fan is tried unasked, never a flap or a pump');
        assert(!n.ic.view().active);
    }],
    ['never anything but more cooling: every command is one of the known ones at its top value, or a hand-back', async () => {
        const r = rig(['630C', '6213', '6214', '6306', '6311', '6309', '62DA']);
        await r.ic.start(r.link); await r.ic.on(); r.clock += HOLD_MS; await r.ic.tick(); await r.ic.off();
        const ok = ['2F610C030064', '2F6106031DC3', '2F61110300FA', '2F61090300FF', '2F610C00', '2F610600', '2F611100', '2F610900'];
        r.sent.forEach((s) => assert(ok.indexOf(s) >= 0, s));
    }],
    ['engine not running: nothing goes out; running, it is held every 15 s; the engine stops: handed back by itself', async () => {
        const r = rig(['630C', '6306', '6309']); r.rpm = 0;
        await r.ic.start(r.link); await r.ic.on();
        assert.deepStrictEqual(r.sent, []); assert(/engine running/.test(r.ic.view().note));
        r.rpm = null; await r.ic.on(); assert.deepStrictEqual(r.sent, []);
        r.rpm = 900; await r.ic.on(); assert.strictEqual(r.sent.length, 3);
        r.clock += HOLD_MS - 1000; assert.strictEqual(r.ic.tick(), null);
        r.clock += 1000; await r.ic.tick(); assert.strictEqual(r.sent.length, 6);
        r.rpm = 0; r.clock += RPM_GRACE_MS - 500; assert.strictEqual(r.ic.tick(), null, 'a moment without an engine speed is not a stop');
        r.clock += 1000; await r.ic.tick();
        assert.deepStrictEqual(r.sent.slice(6), ['2F610C00', '2F610600', '2F610900']);
        assert(!r.ic.view().active && /engine stopped/.test(r.ic.view().note));
        r.clock += HOLD_MS; assert.strictEqual(r.ic.tick(), null);
    }],
    ['a refusal is shown for that part and the rest still goes; all refused: not active', async () => {
        const r = rig(['630C', '6306', '6309'], ['6109']);
        await r.ic.start(r.link); await r.ic.on();
        assert.deepStrictEqual(r.ic.view().parts.map((p) => p.state), ['accepted', 'accepted', 'conditionsNotCorrect']);
        r.sent.length = 0; await r.ic.off();
        assert.deepStrictEqual(r.sent, ['2F610C00', '2F610600'], 'only what was taken is handed back');
        const n = rig(['630C', '6306', '6309'], ['610C', '6106', '6109']);
        await n.ic.start(n.link); await n.ic.on();
        assert(!n.ic.view().active && n.ic.view().noteType === 'warn');
    }],
    ['Stop all hands back at once and blocks MAX until it ends; switching the setting off hands back too', async () => {
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link); await r.ic.on(); r.sent.length = 0;
        await r.ic.panic(true);
        assert.deepStrictEqual(r.sent, ['2F610C00', '2F610600', '2F610900']);
        r.sent.length = 0; await r.ic.on(); assert.deepStrictEqual(r.sent, []);
        r.ic.panic(false); await r.ic.on(); assert.strictEqual(r.sent.length, 3);
        r.sent.length = 0; r.set.intercool = 'off'; await r.ic.refresh();
        assert.deepStrictEqual(r.sent, ['2F610C00', '2F610600', '2F610900']);
    }],
];
(async () => {
    for (const [name, fn] of checks) { try { await fn(); } catch (e) { console.error('FAIL ' + name + ': ' + (e && e.message)); process.exit(1); } }
    console.log('Intercooler checks passed (' + checks.length + ')');
})();
