'use strict';
/* intercool.js (this fork): flaps open, the charge air cooler's pump and the fan at their top speed, only more cooling,
 * only what the DME has, only with the engine running, handed back when it stops. Engine Config's
 * (apps/live_adjustments), or with INTERCOOL_APP=cooling the Cooling app's copy of it (test_cooling_app.js runs that). */
const assert = require('assert');
const path = require('path');
const { Intercool, READS, HOLD_MS, RPM_GRACE_MS, SPORT_DELAY_MS, SPORT_RETRY_MS, SOFT_RETRY_MS, SOFT_RUNS, HOLD_PROBE_MS } = require(path.join(__dirname, '..', '..', 'apps', process.env.INTERCOOL_APP || 'live_adjustments', 'intercool.js'));
const APPDIR = process.env.INTERCOOL_APP || 'live_adjustments';

const hx = (a) => a.map((x) => (x < 16 ? '0' : '') + x.toString(16).toUpperCase()).join('');
function rig(has, refuse) {
    const r = { sent: [], reads: [], all: [], clock: 100000, rpm: 800, set: { intercool: 'on' } };
    r.link = {
        available: true,
        // (a read the unit does not have: its own refusal, 7F 22 31; r.dead: the link busy, no answer at all)
        readDid(d) { r.reads.push(hx(d)); r.all.push('22' + hx(d)); if (r.onRead) r.onRead(hx(d)); return Promise.resolve(r.dead ? { ok: false, nrc: null, reason: 'timeout' } : has.indexOf(hx(d)) >= 0 ? { ok: true, data: [0x00, 0x50] } : { ok: false, nrc: 0x31, reason: 'requestOutOfRange' }); },
        sendToDme(sid, data) {
            const s = hx([sid].concat(data)); r.sent.push(s); r.all.push(s); if (r.onSend) r.onSend(s);
            if (r.dead || (r.deaf || []).indexOf(s.slice(2, 6)) >= 0) return Promise.resolve({ ok: false, reason: 'timeout' });
            return Promise.resolve((refuse || []).indexOf(s.slice(2, 6)) >= 0 ? { ok: false, nrc: 0x22, reason: 'conditionsNotCorrect' } : { ok: true });
        },
    };
    r.ic = new Intercool({ settings: { get: (k) => r.set[k], set: (k, v) => { r.set[k] = v; } }, log: { info() {}, error() {} } }, { rpm: () => r.rpm, now: () => r.clock });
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
    ['In Sport: nothing until the car is in a Sport mode, then Max a moment later; another mode hands back; saved with the settings', async () => {
        const MAX = ['2F610C030064', '2F6106031DC3', '2F61090300FF'], BACK = ['2F610C00', '2F610600', '2F610900'];
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link);
        r.ic.driveMode(4);                                   // Comfort
        await r.ic.press('SPORT');
        assert.strictEqual(r.set.intercoolSport, 'on'); assert(r.ic.view().follow && r.ic.view().sport === false);
        r.clock += 5000; assert.strictEqual(r.ic.tick(), null); assert.deepStrictEqual(r.sent, []);
        r.ic.driveMode(1);                                   // Sport
        assert.strictEqual(r.ic.tick(), null, 'not at once: the exhaust flap\'s own command goes first');
        r.clock += SPORT_DELAY_MS; await r.ic.tick();
        assert.deepStrictEqual(r.sent, MAX); assert(r.ic.view().active && r.ic.view().drive === 'Sport');
        r.sent.length = 0; r.ic.driveMode(2); r.clock += SPORT_DELAY_MS; assert.strictEqual(r.ic.tick(), null, 'Sport to Sport+: it stays');
        r.clock += HOLD_MS; await r.ic.tick(); assert.deepStrictEqual(r.sent, MAX, 'held as a press of Max is');
        r.sent.length = 0; r.ic.driveMode(7); r.clock += SPORT_DELAY_MS; await r.ic.tick();      // Eco Pro
        assert.deepStrictEqual(r.sent, BACK); assert(!r.ic.view().active && /left Sport mode/.test(r.ic.view().note));
        r.sent.length = 0; r.clock += 60000; assert.strictEqual(r.ic.tick(), null); assert.deepStrictEqual(r.sent, []);
        // pressed while the car is in Sport already: Max now; a restart of the app finds it still on
        const n = rig(['630C', '6306', '6309']);
        await n.ic.start(n.link); n.ic.driveMode('SPORT_DYNAMIC'); await n.ic.press('SPORT');
        assert.deepStrictEqual(n.sent, MAX);
        const again = rig(['630C', '6306', '6309']); again.set.intercoolSport = 'on';
        await again.ic.start(again.link); assert.deepStrictEqual(again.sent, [], 'nothing before the driving mode is known');
        again.clock += 60000; assert.strictEqual(again.ic.tick(), null);
        again.ic.driveMode(3); again.clock += SPORT_DELAY_MS; await again.ic.tick();
        assert.deepStrictEqual(again.sent, MAX);
    }],
    ['In Sport keeps every guard: its setting, the engine running, Stop all; a press of Max or OEM ends it; a refusal is not hammered', async () => {
        const MAX = ['2F610C030064', '2F6106031DC3', '2F61090300FF'], BACK = ['2F610C00', '2F610600', '2F610900'];
        const off = rig(['630C', '6306', '6309']); off.set.intercool = 'off'; off.set.intercoolSport = 'on';
        await off.ic.start(off.link); off.ic.driveMode(1); off.clock += 5000;
        assert.strictEqual(off.ic.tick(), null); await off.ic.press('SPORT'); assert.deepStrictEqual([off.reads, off.sent], [[], []], 'its setting Off: nothing');
        // engine off in Sport: nothing; it starts: Max; it stops: handed back; it starts again: Max again
        const r = rig(['630C', '6306', '6309']); r.rpm = 0;
        await r.ic.start(r.link); r.ic.driveMode(1); await r.ic.press('SPORT');
        r.clock += 5000; assert.strictEqual(r.ic.tick(), null); assert.deepStrictEqual(r.sent, []);
        r.rpm = 850; r.clock += 500; await r.ic.tick(); assert.deepStrictEqual(r.sent, MAX);
        r.sent.length = 0; r.rpm = 0; r.clock += RPM_GRACE_MS + 500; await r.ic.tick(); assert.deepStrictEqual(r.sent, BACK);
        r.sent.length = 0; r.clock += 500; assert.strictEqual(r.ic.tick(), null, 'standing engine: not again');
        r.rpm = 900; r.clock += SPORT_RETRY_MS; await r.ic.tick(); assert.deepStrictEqual(r.sent, MAX);
        // Stop all: handed back, and nothing while it is on; after it, the driving mode is followed again
        r.sent.length = 0; await r.ic.panic(true); assert.deepStrictEqual(r.sent, BACK);
        r.sent.length = 0; r.clock += 60000; assert.strictEqual(r.ic.tick(), null); assert.deepStrictEqual(r.sent, []);
        r.ic.panic(false); await r.ic.tick(); assert.deepStrictEqual(r.sent, MAX);
        // OEM by hand: handed back and no longer followed; Max by hand: stays in any mode
        r.sent.length = 0; await r.ic.press('OEM');
        assert.deepStrictEqual(r.sent, BACK); assert.strictEqual(r.set.intercoolSport, 'off');
        r.sent.length = 0; r.clock += 60000; assert.strictEqual(r.ic.tick(), null); assert.deepStrictEqual(r.sent, []);
        await r.ic.press('SPORT'); await r.ic.press('MAX'); assert.strictEqual(r.set.intercoolSport, 'off'); r.sent.length = 0;
        r.ic.driveMode(4); r.clock += HOLD_MS; await r.ic.tick();
        assert.deepStrictEqual(r.sent, MAX, 'held in Comfort: it was pressed by hand');
        // the engine unit refuses all of it: tried again only after a while
        const n = rig(['630C', '6306', '6309'], ['610C', '6106', '6109']);
        await n.ic.start(n.link); n.ic.driveMode(1); await n.ic.press('SPORT');
        assert.strictEqual(n.sent.length, 3); assert(!n.ic.view().active);
        n.clock += SPORT_DELAY_MS; await n.ic.tick(); assert.strictEqual(n.sent.length, 6, 'one try from the tick');
        n.clock += SPORT_RETRY_MS - 1000; assert.strictEqual(n.ic.tick(), null);
        n.clock += 1000; await n.ic.tick(); assert.strictEqual(n.sent.length, 9);
        // a driving mode that is not one (initialising): nothing either way
        const u = rig(['630C', '6306', '6309']);
        await u.ic.start(u.link); u.ic.driveMode(1); await u.ic.press('SPORT'); u.sent.length = 0;
        u.ic.driveMode(0); u.clock += HOLD_MS - 2000; assert.strictEqual(u.ic.tick(), null, 'not handed back on a mode that says nothing');
        assert(u.ic.view().active && u.ic.view().sport === null);
    }],
    ['a busy link is not "not on this car": a read with no answer is looked for again, and what was found stays found', async () => {
        const MAX = ['2F610C030064', '2F6106031DC3', '2F61090300FF'];
        // the link dead at start-up: nothing known, nothing sent, and said so
        const r = rig(['630C', '6306', '6309']); r.dead = true;
        await r.ic.start(r.link);
        assert(r.ic.view().parts.every((p) => p.open && p.has === null), 'open, not "not on this car"');
        await r.ic.on(); assert.deepStrictEqual(r.sent, []); assert(/did not answer/.test(r.ic.view().note));
        r.dead = false; await r.ic.on();
        assert.deepStrictEqual(r.sent, MAX, 'looked for again on the next press');
        // found, then the link wigs out and the app looks again (the link went and came back): still found
        r.sent.length = 0; await r.ic.off(); r.sent.length = 0;
        r.dead = true; await r.ic.refresh(); await r.ic.probe();
        assert(r.ic.view().parts.every((p) => p.has === true), 'what was found stays found');
        r.dead = false; await r.ic.on(); assert.deepStrictEqual(r.sent, MAX);
        // one part's read gets no answer: the others go, and that part is looked for again at the next send
        const p = rig(['6306', '6309']);
        await p.ic.start(p.link);
        assert.strictEqual(p.ic.view().parts[0].has, false, 'refused by the unit itself: not on this car');
        const q = rig(['630C', '6306', '6309']); q.dead = true; await q.ic.start(q.link); q.dead = false;
        q.ic.plan.pump = q.ic.plan.fan = null; q.ic.plan.flaps = null;
        q.link.readDid = ((rd) => (d) => (hx(d) === '630C' && q.flaky ? Promise.resolve({ ok: false, nrc: null, reason: 'timeout' }) : rd(d)))(q.link.readDid);
        q.flaky = true; await q.ic.on();
        assert.deepStrictEqual(q.sent, MAX.slice(1)); assert.strictEqual(q.ic.view().parts[0].state, 'no answer yet');
        q.sent.length = 0; q.flaky = false; q.clock += SOFT_RETRY_MS - 500; assert.strictEqual(q.ic.tick(), null);
        q.clock += 500; await q.ic.tick();
        assert.deepStrictEqual(q.sent, MAX.slice(1).concat(MAX[0]), 'a few seconds later, not a whole hold later; what is known goes first');
        assert.strictEqual(q.ic.view().parts[0].state, 'accepted');
    }],
    ['what the unit took is saved: after a restart with a busy link the car is still known, and nothing is read for it', async () => {
        const MAX = ['2F610C030064', '2F6106031DC3', '2F6118032710'];
        const r = rig(['630C', '6306'], ['6109', '60DA']);          // a G20 330i: the fan's reads refused, 6118 taken
        await r.ic.start(r.link); await r.ic.on();
        assert.deepStrictEqual(r.sent.filter((s) => MAX.indexOf(s) >= 0), MAX);
        assert.strictEqual(r.set.intercoolPlan, 'fan:6118;flaps:610C;pump:6106');
        const again = rig([]); again.set.intercoolPlan = r.set.intercoolPlan; again.dead = true;
        again.ic = new Intercool({ settings: { get: (k) => again.set[k], set: (k, v) => { again.set[k] = v; } }, log: { info() {}, error() {} } }, { rpm: () => again.rpm, now: () => again.clock });
        await again.ic.start(again.link);
        assert.deepStrictEqual(again.reads, [], 'all three known: no read');
        assert(again.ic.view().parts.every((p) => p.has === true));
        again.dead = false; await again.ic.on();
        assert.deepStrictEqual(again.sent, MAX);
        // a saved plan with something that is no command of ours is not used
        const bad = rig([]); bad.set.intercoolPlan = 'flaps:6104;pump:XXXX;nonsense';
        bad.ic = new Intercool({ settings: { get: (k) => bad.set[k], set() {} }, log: { info() {}, error() {} } }, { rpm: () => bad.rpm, now: () => bad.clock });
        assert.strictEqual(bad.ic.plan, null);
    }],
    ['a command or a hand-back with no answer goes again; the fan\'s try-in-turn is not used up by a busy link', async () => {
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link); r.deaf = ['610C'];
        await r.ic.on();
        assert.deepStrictEqual(r.ic.view().parts.map((p) => p.state), ['timeout', 'accepted', 'accepted']);
        r.sent.length = 0; r.deaf = []; r.clock += SOFT_RETRY_MS; await r.ic.tick();
        assert.strictEqual(r.sent.length, 3); assert.strictEqual(r.ic.view().parts[0].state, 'accepted');
        r.clock += SOFT_RETRY_MS; assert.strictEqual(r.ic.tick(), null, 'all answered: back to the 15 s hold');
        // never answering: a few quick tries, then the hold's own pace
        r.deaf = ['610C']; let quick = 0;
        for (let i = 0; i < 12; i++) { r.clock += SOFT_RETRY_MS; if (r.ic.tick()) { quick++; await new Promise((ok) => setImmediate(ok)); await new Promise((ok) => setImmediate(ok)); } }
        assert(quick >= 3 && quick <= 7, 'quick tries: ' + quick);
        // the hand-back: what got no answer is sent again
        r.deaf = ['6106']; r.sent.length = 0; await r.ic.off();
        assert.deepStrictEqual(r.sent.slice().sort(), ['2F610600', '2F610900', '2F610C00']);
        r.sent.length = 0; r.deaf = []; r.clock += SOFT_RETRY_MS; await r.ic.tick();
        assert.deepStrictEqual(r.sent, ['2F610600']);
        r.sent.length = 0; r.clock += SOFT_RETRY_MS * 3; assert.strictEqual(r.ic.tick(), null); assert.deepStrictEqual(r.sent, []);
        // the fan's three controls with the link busy: not "not on this car", tried again
        const f = rig(['630C', '6306'], ['6109', '60DA']);
        await f.ic.start(f.link); f.deaf = ['6109', '6118', '60DA'];
        await f.ic.on();
        assert.strictEqual(f.ic.view().parts[2].state, 'no answer yet');
        f.deaf = []; f.sent.length = 0; f.clock += SOFT_RETRY_MS; await f.ic.tick();
        assert(f.sent.indexOf('2F6118032710') >= 0); assert.strictEqual(f.ic.view().parts[2].state, 'accepted');
    }],
    ['the app\'s link (diaglink.js) lets one request out at a time, and one that fails does not hold up the next', async () => {
        if (APPDIR !== 'live_adjustments') return;                // (the Cooling app's link is link.js: test_cooling_app.js)
        const Module = require('module'), load = Module._load;
        let out = 0, most = 0; const order = [];
        class Diag {
            constructor() { this.available = true; }
            async init() { return this; }
            on() {}
            physical(t, sid, data) { out++; most = Math.max(most, out); order.push('s' + data[1]); return new Promise((ok, no) => setTimeout(() => { out--; order.push('e' + data[1]); if (data[1] === 2) no(new Error('transport refused')); else ok([0x62, data[0], data[1], 1]); }, 5)); }
        }
        Module._load = function (req, parent, isMain) { return req === './kit/diag' ? { Diag, hex: (x) => x.toString(16), NRC: {}, replyTo: () => null } : load.call(this, req, parent, isMain); };
        let link = null;
        try {
            const file = path.join(__dirname, '..', '..', 'apps', 'live_adjustments', 'diaglink.js');
            delete require.cache[file];
            link = await new (require(file).DiagLink)({}, { info() {}, error() {} }).init();
            delete require.cache[file];
        } finally { Module._load = load; }
        const res = await Promise.all([link.readDid([0x63, 1]), link.readDid([0x63, 2]), link.sendToDme(0x2F, [0x61, 3, 0]), link.readDid([0x63, 4])]);
        assert.strictEqual(most, 1, 'never two out together');
        assert.deepStrictEqual(order, ['s1', 'e1', 's2', 'e2', 's3', 'e3', 's4', 'e4']);
        assert.deepStrictEqual(res.map((r) => r.ok), [true, false, true, true]);
    }],
    ['OEM always wins: pressed while Max is being sent, the rest is not sent and what went is handed back', async () => {
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link);
        let back = null;
        r.onSend = (s) => { if (s === '2F6106031DC3') back = r.ic.press('OEM'); };      // OEM while the pump's command is out
        await r.ic.press('MAX'); await back;
        assert.deepStrictEqual(r.sent.filter((s) => /03....$/.test(s)), ['2F610C030064', '2F6106031DC3'], 'the fan is not sent any more');
        assert.deepStrictEqual(r.sent.filter((s) => /00$/.test(s) && s.length === 8).sort(), ['2F610600', '2F610C00'], 'both that went are handed back');
        const v = r.ic.view();
        assert(!v.active && !v.busy && /Handed back|Back to normal car control/.test(v.note), v.note);
        assert.deepStrictEqual(r.ic.taken, []);
        r.onSend = null; r.sent.length = 0; r.clock += HOLD_MS * 2; assert.strictEqual(r.ic.tick(), null); assert.deepStrictEqual(r.sent, [], 'not held after it');
        // the same on a hold, by Stop all
        const p = rig(['630C', '6306', '6309']);
        await p.ic.start(p.link); await p.ic.on(); p.sent.length = 0;
        let stop = null;
        p.onSend = (s) => { if (s === '2F610C030064') stop = p.ic.panic(true); };
        p.clock += HOLD_MS; await p.ic.tick(); await stop;
        assert.deepStrictEqual(p.sent.filter((s) => s.length > 8), ['2F610C030064'], 'the hold stops where it is');
        assert.deepStrictEqual(p.sent.filter((s) => s.length === 8).sort().filter((s, i, a) => a.indexOf(s) === i), ['2F610600', '2F610900', '2F610C00']);
        assert(!p.ic.view().active && !p.ic.view().busy);
    }],
    ['a hand-back that got no answer is not forgotten by a second press of OEM or a new Max; a command with no answer is handed back too', async () => {
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link); await r.ic.on();
        r.deaf = ['6106']; await r.ic.off();                     // the pump's hand-back gets no answer
        r.sent.length = 0; await r.ic.off();                     // OEM again
        assert.deepStrictEqual(r.sent, ['2F610600'], 'sent again with the second press');
        r.deaf = []; r.sent.length = 0; r.clock += SOFT_RETRY_MS; await r.ic.tick();
        assert.deepStrictEqual(r.sent, ['2F610600'], 'and still owed after it');
        // owed, then Max again while the pump refuses: handed back at the next OEM all the same
        const no = [], n = rig(['630C', '6306', '6309'], no);
        await n.ic.start(n.link); await n.ic.on(); n.deaf = ['6106']; await n.ic.off(); n.deaf = [];
        no.push('6106'); await n.ic.on(); n.sent.length = 0; await n.ic.off();
        assert(n.sent.indexOf('2F610600') >= 0, 'the pump is handed back: ' + n.sent);
        // a command that got no answer may have reached the unit: it is handed back with the rest
        const m = rig(['630C', '6306', '6309']);
        await m.ic.start(m.link); m.deaf = ['610C']; await m.ic.on(); m.deaf = []; m.sent.length = 0; await m.ic.off();
        assert.deepStrictEqual(m.sent.slice().sort(), ['2F610600', '2F610900', '2F610C00']);
    }],
    ['while a press of Max looks for the parts: a second one is not started, and OEM or Stop all meanwhile means nothing goes out', async () => {
        const MAX = ['2F610C030064', '2F6106031DC3', '2F61090300FF'];
        const mk = () => { const r = rig(['630C', '6306', '6309']); r.dead = true; return r.ic.start(r.link).then(() => { r.dead = false; return r; }); };
        // two at once (a double press, or In Sport's own try while one looks): sent once
        const d = await mk();
        const a = d.ic.on(); assert(d.ic.view().busy, 'busy while it looks'); const b = d.ic.on(); assert.strictEqual(d.ic.tick(), null);
        await a; await b;
        assert.deepStrictEqual(d.sent, MAX, 'once, not twice');
        // OEM while it looks
        const o = await mk();
        let first = true; o.onRead = () => { if (first) { first = false; o.ic.press('OEM'); } };
        await o.ic.on(); assert.deepStrictEqual(o.sent, []); assert(!o.ic.view().active && !o.ic.view().busy);
        // Stop all while it looks
        const p = await mk();
        first = true; p.onRead = () => { if (first) { first = false; p.ic.panic(true); } };
        await p.ic.on(); assert.deepStrictEqual(p.sent, []); assert(!p.ic.view().active);
        // the engine stops while it looks
        const e = await mk();
        first = true; e.onRead = () => { if (first) { first = false; e.rpm = 0; } };
        await e.ic.on(); assert.deepStrictEqual(e.sent, []); assert(/engine running/.test(e.ic.view().note));
        // no link yet (the app just started): said so, nothing thrown
        const n = rig(['630C']); await n.ic.on(); assert(/No diagnostic link/.test(n.ic.view().note));
    }],
    ['another app\'s refused read is not this car\'s answer: only the same read refused twice is "not on this car"', async () => {
        const r = rig(['630C', '6306', '6309']);
        // the first 630C read gets a refusal that was meant for another app's read (it names no identifier)
        let once = true;
        r.link.readDid = ((rd) => (d) => (hx(d) === '630C' && once ? (once = false, r.reads.push('630C'), Promise.resolve({ ok: false, nrc: 0x31, reason: 'requestOutOfRange' })) : rd(d)))(r.link.readDid);
        await r.ic.start(r.link);
        assert.strictEqual(r.ic.view().parts[0].has, true, 'asked again, found');
        assert.deepStrictEqual(r.reads.slice(0, 2), ['630C', '630C']);
        const n = rig(['6306', '6309']);
        await n.ic.start(n.link);
        assert.strictEqual(n.ic.view().parts[0].has, false);
        assert.strictEqual(n.reads.filter((x) => x === '630C').length, 2, 'refused twice: a no');
        // settled: a later press does not ask again (the link or the setting changing does)
        n.reads.length = 0; await n.ic.on(); assert.deepStrictEqual(n.reads, []);
        await n.ic.off(); await n.ic.refresh(); assert(n.reads.indexOf('630C') >= 0);
    }],
    ['the hold does not wait for a read: what is known goes first, a part still open is looked for after it and only for a few seconds', async () => {
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link);
        r.ic.plan.fan = null;                                     // the fan's reads got no answer so far
        const read = r.link.readDid;
        r.link.readDid = (d) => { r.clock += 3000; r.reads.push(hx(d)); r.all.push('22' + hx(d)); return Promise.resolve({ ok: false, nrc: null, reason: 'timeout' }); };   // a busy link: 3 s a read
        await r.ic.on();
        assert(r.ic.view().active); assert.strictEqual(r.ic.view().parts[2].state, 'no answer yet');
        r.all.length = 0; r.reads.length = 0; r.clock += HOLD_MS;
        const t0 = r.clock; await r.ic.tick();
        assert.deepStrictEqual(r.all.slice(0, 2), ['2F610C030064', '2F6106031DC3'], 'the commands before any read');
        assert(r.reads.length >= 1 && r.reads.length <= 3, 'a few seconds of reads, not all six: ' + r.reads.length);
        assert(r.clock - t0 <= HOLD_PROBE_MS + 3000);
        assert.strictEqual(r.ic.lastSent <= t0, true, 'the next hold counts from when the commands went, not from the end of the reads');
        // once it answers, it goes at the next try
        r.link.readDid = read; r.all.length = 0; r.clock += SOFT_RETRY_MS; await r.ic.tick();
        assert.deepStrictEqual(r.all.filter((s) => /^2F/.test(s)), ['2F610C030064', '2F6106031DC3', '2F61090300FF']);
        assert.strictEqual(r.ic.view().parts[2].state, 'accepted');
    }],
    ['a hold with no answer at all is sent again a few times before Max is given up; one answer and it carries on', async () => {
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link); await r.ic.on();
        r.deaf = ['610C', '6106', '6109']; r.clock += HOLD_MS; await r.ic.tick();
        assert(r.ic.view().active, 'one silent hold is not the end'); assert(/sending again/.test(r.ic.view().note));
        r.clock += SOFT_RETRY_MS - 500; assert.strictEqual(r.ic.tick(), null);
        r.deaf = []; r.clock += 500; await r.ic.tick();
        assert(r.ic.view().active && r.ic.view().noteType === 'go');
        r.deaf = ['610C', '6106', '6109'];
        let tries = 0;
        for (let i = 0; i < 20 && r.ic.view().active; i++) { r.clock += SOFT_RETRY_MS; const p = r.ic.tick(); if (p) { tries++; await p; } }
        assert(!r.ic.view().active && /did not answer/.test(r.ic.view().note));
        assert(tries > SOFT_RUNS && tries <= SOFT_RUNS + 6, 'tries: ' + tries);
    }],
    ['the tab\'s read-backs: one read an identifier, and a read with no answer keeps the last figure for a while', async () => {
        const r = rig([]);
        r.link.readDid = (d) => { r.reads.push(hx(d)); return Promise.resolve(r.dead ? { ok: false, nrc: null } : { ok: true, data: [0, 100, 10, 0, 0, 200] }); };
        await r.ic.start(r.link); r.reads.length = 0;
        for (let i = 0; i < READS.length; i++) { r.clock += 1000; await r.ic.read(); }
        assert.deepStrictEqual(r.reads.slice().sort(), READS.map((n) => n.toString(16).toUpperCase()).sort(), 'each identifier once a round');
        const b = r.ic.view().back;
        assert.strictEqual(b.pumpAmp, 2); assert.strictEqual(b.pumpSpeed, 80); assert.strictEqual(b.flapDeg, 50);
        r.dead = true;
        for (let i = 0; i < READS.length; i++) { r.clock += 1000; await r.ic.read(); }
        assert.strictEqual(r.ic.view().back.flapDeg, 50, 'kept over one missed round');
        for (let i = 0; i < READS.length * 2; i++) { r.clock += 1000; await r.ic.read(); }
        assert.strictEqual(r.ic.view().back.flapDeg, null, 'gone when it stays away');
    }],
    ['the Intercooler tab: OEM can be pressed while Max is being sent, Max and In Sport cannot', async () => {
        // (the app's ./kit/* is kit/runtime/* in the repo)
        const Module = require('module'), load = Module._load;
        Module._load = function (req, parent, isMain) { return load.call(this, /^\.\/kit\//.test(req) ? path.join(__dirname, '..', 'runtime', req.slice(6)) : req, parent, isMain); };
        let UI = null;
        try { UI = require(path.join(__dirname, '..', '..', 'apps', APPDIR, 'ui.js')); } finally { Module._load = load; }
        const btn = [];
        const cv = new Proxy({ own: true, extra: 0 }, { get: (o, k) => (k in o ? o[k] : () => {}) });
        const G = new Proxy({ TOP: 60, BOTTOM: 500, MARGIN: 12, pageBottom: () => 500, withAlpha: (c) => c, nameCase: (s) => s, isNum: (v) => typeof v === 'number',
            button: (c, t, x, y, w, h, label, run, o) => btn.push([label, !!(o && o.busy)]) }, { get: (o, k) => (k in o ? o[k] : () => {}) });
        const r = rig(['630C', '6306', '6309']); await r.ic.start(r.link);
        const v = { pages: ['Exhaust Flap', 'Intercooler'], page: 'Intercooler', intercool: Object.assign(r.ic.view(), { busy: true }) };
        UI.draw(cv, G, {}, v, { icMax() {}, icOem() {}, icSport() {} });
        assert.deepStrictEqual(btn, [['Max', true], ['OEM', false], ['In Sport', true]]);
    }],
    ['nothing goes to an engine that has just stopped, nor with the setting Off; a refused hand-back (busy) is sent again', async () => {
        const MAX = ['2F610C030064', '2F6106031DC3', '2F61090300FF'], BACK = ['2F610C00', '2F610600', '2F610900'];
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link); await r.ic.on(); r.sent.length = 0;
        r.clock += HOLD_MS - 1000; assert.strictEqual(r.ic.tick(), null);
        r.rpm = 0; r.clock += 1000;                               // the hold is due, the engine speed just went
        assert.strictEqual(r.ic.tick(), null); assert.deepStrictEqual(r.sent, [], 'not a stop yet, but nothing is sent');
        r.rpm = 900; r.clock += 500; await r.ic.tick(); assert.deepStrictEqual(r.sent, MAX, 'it runs: the hold goes');
        // the engine stops while a round is going out: the rest of the round stays in
        r.sent.length = 0; r.onSend = (x) => { if (x === '2F610C030064') r.rpm = 0; };
        r.clock += HOLD_MS; await r.ic.tick(); r.onSend = null;
        assert.deepStrictEqual(r.sent, ['2F610C030064']); assert(r.ic.view().active, 'held until it is a stop');
        r.sent.length = 0; r.clock += RPM_GRACE_MS + 500; await r.ic.tick(); assert.deepStrictEqual(r.sent, BACK);
        // the setting goes Off while held, and nobody has told it yet: the next tick hands back, no hold goes out
        r.rpm = 900; await r.ic.on(); r.sent.length = 0;
        r.set.intercool = 'off'; r.clock += HOLD_MS; await r.ic.tick();
        assert.deepStrictEqual(r.sent, BACK); assert(!r.ic.view().active);
        // OEM with the setting Off still hands back what is held
        r.set.intercool = 'on'; await r.ic.on(); r.sent.length = 0; r.set.intercool = 'off'; await r.ic.press('OEM');
        assert.deepStrictEqual(r.sent, BACK);
        // a hand-back the unit refuses as busy is owed and sent again; one it does not have is not
        const no = [], n = rig(['630C', '6306', '6309'], no);
        await n.ic.start(n.link); await n.ic.on(); no.push('6106'); n.sent.length = 0; await n.ic.off();
        no.length = 0; n.sent.length = 0; n.clock += SOFT_RETRY_MS; await n.ic.tick();
        assert.deepStrictEqual(n.sent, ['2F610600']);
    }],
    ['a press of Max that is still looking for the parts does not outlive Stop all tapped on and off, the setting switched off and on, or the car leaving Sport', async () => {
        const mk = () => { const r = rig(['630C', '6306', '6309']); r.dead = true; return r.ic.start(r.link).then(() => { r.dead = false; return r; }); };
        const during = (r, fn) => { let first = true; r.onRead = () => { if (first) { first = false; fn(); } }; };
        const a = await mk(); during(a, () => { a.ic.panic(true); a.ic.panic(false); });
        await a.ic.on(); assert.deepStrictEqual(a.sent, [], 'Stop all on and off again');
        const b = await mk(); during(b, () => { b.set.intercool = 'off'; b.ic.refresh(); b.set.intercool = 'on'; });
        await b.ic.on(); assert.deepStrictEqual(b.sent, [], 'the setting off and on again');
        const c = await mk(); c.ic.driveMode(1); during(c, () => c.ic.driveMode(4));
        await c.ic.press('SPORT'); assert.deepStrictEqual(c.sent, [], 'In Sport, and the car left Sport meanwhile');
        assert(!c.ic.view().active);
        // (a press by hand is not the driving mode's business)
        const d = await mk(); d.ic.driveMode(1); during(d, () => d.ic.driveMode(4));
        await d.ic.press('MAX'); assert.strictEqual(d.sent.length, 3);
    }],
    ['the hold keeps inside the unit\'s 20 s on a slow link: 15 s from when a round began; Max pressed again while held starts no search', async () => {
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link);
        r.onSend = () => { r.clock += 2500; };                    // every command takes 2.5 s
        const t0 = r.clock; await r.ic.on(); assert.strictEqual(r.clock - t0, 7500);
        r.clock = t0 + HOLD_MS - 500; assert.strictEqual(r.ic.tick(), null);
        r.clock = t0 + HOLD_MS; const p = r.ic.tick(); assert(p, 'due 15 s after the round began, not 15 s after it ended'); await p;
        // one part still open, Max pressed again while held: no reads, nothing in the hold's way
        r.onSend = null; r.ic.plan.fan = null; r.reads.length = 0; r.sent.length = 0;
        await r.ic.press('MAX'); assert.deepStrictEqual([r.reads, r.sent], [[], []]); assert(r.ic.view().active && !r.ic.view().busy);
    }],
    ['a part that never answers does not use up another part\'s quick tries', async () => {
        const r = rig(['630C', '6306', '6309']);
        await r.ic.start(r.link); r.ic.plan.fan = null;
        r.link.readDid = (d) => { r.reads.push(hx(d)); return Promise.resolve({ ok: false, nrc: null, reason: 'timeout' }); };     // the fan's reads never answer
        await r.ic.on();
        for (let i = 0; i < 40; i++) { r.clock += SOFT_RETRY_MS; const p = r.ic.tick(); if (p) await p; }      // long past the fan's own quick tries
        r.clock += HOLD_MS; r.deaf = ['610C']; await r.ic.tick();                                              // now the flaps miss one answer
        assert.strictEqual(r.ic.view().parts[0].state, 'timeout');
        r.deaf = []; r.sent.length = 0; r.clock += SOFT_RETRY_MS; const p = r.ic.tick();
        assert(p, 'sent again in a few seconds, not a whole hold later'); await p;
        assert.strictEqual(r.ic.view().parts[0].state, 'accepted');
    }],
    ['the fan found by its try-in-turn is not lost to a search running at the same moment; a pump found by half is looked for again and not saved by half', async () => {
        const r = rig(['630C', '6306'], ['6109', '60DA']);
        await r.ic.start(r.link);
        const look = r.ic.refresh();                              // the link came back: looking again (the fan's six reads, twice)
        await r.ic.on(); await look;
        assert.strictEqual(r.ic.view().parts[2].state, 'accepted');
        r.sent.length = 0; r.clock += HOLD_MS; await r.ic.tick();
        assert(r.sent.indexOf('2F6118032710') >= 0, 'the fan is still held: ' + r.sent);
        // the pump: 6106 answers, the LIN pump's reads get no answer at first
        const p = rig(['630C', '6306', '6311', '6309']);
        const read = p.link.readDid; let lost = true;
        p.link.readDid = (d) => (lost && /^6[35]11$/.test(hx(d)) ? Promise.resolve({ ok: false, nrc: null, reason: 'timeout' }) : read(d));
        await p.ic.start(p.link); await p.ic.on();
        assert.deepStrictEqual(p.sent, ['2F610C030064', '2F6106031DC3', '2F61090300FF']);
        assert(!/pump/.test(p.set.intercoolPlan || ''), 'not saved while half known: ' + p.set.intercoolPlan);
        lost = false; p.sent.length = 0; p.clock += SOFT_RETRY_MS; await p.ic.tick();
        assert(p.sent.indexOf('2F61110300FA') >= 0, 'the other pump control goes once it answers: ' + p.sent);
        p.clock += HOLD_MS; await p.ic.tick();
        assert(/pump:6106\+6111/.test(p.set.intercoolPlan), p.set.intercoolPlan);
    }],
    ['random presses on a slow, flaky link (Max, OEM, In Sport, Stop all, the setting, the engine): never a command under Stop all, to a stopped engine or with the setting Off, and everything is handed back in the end', async () => {
        const ALLOWED = /^(610C030064|6106031DC3|61110300FA|61090300FF|6118032710|60DA03FFFF|(610C|6106|6111|6109|6118|60DA)00)$/;
        for (let seed = 1; seed <= 400; seed++) {
            let x = seed; const rnd = () => { x = (x * 1103515245 + 12345) & 0x7fffffff; return x / 0x7fffffff; };
            const r = { log: [], clock: 1e6, rpm: 900, set: { intercool: 'on' }, dead: false, bad: [] };
            const hops = (n) => new Promise((ok) => { const go = () => (n-- > 0 ? setImmediate(go) : ok()); go(); });
            const later = (v) => hops(Math.floor(rnd() * 4)).then(() => v);
            const has = ['630C', '6306', '6309'].filter(() => rnd() > 0.15);
            const ic = new Intercool({ settings: { get: (k) => r.set[k], set: (k, v) => { r.set[k] = v; } }, log: { info() {}, error() {} } }, { rpm: () => r.rpm, now: () => r.clock });
            const link = { available: true,
                readDid(d) { r.clock += 200; return later(r.dead || rnd() < 0.2 ? { ok: false, nrc: null } : has.indexOf(hx(d)) >= 0 ? { ok: true, data: [0, 1] } : { ok: false, nrc: 0x31 }); },
                sendToDme(sid, data) {
                    const c = hx(data), max = data[2] === 0x03;
                    if (!ALLOWED.test(c)) r.bad.push('unknown command ' + c);
                    if (max && ic.blocked) r.bad.push('under Stop all: ' + c);
                    if (max && !(r.rpm > 500)) r.bad.push('to a stopped engine: ' + c);
                    if (max && r.set.intercool !== 'on') r.bad.push('with the setting Off: ' + c);
                    r.clock += 100;
                    if (rnd() < 0.05) return later(null).then(() => { throw new Error('transport refused'); });
                    const out = r.dead || rnd() < 0.2 ? { ok: false, reason: 'timeout' } : rnd() < 0.1 ? { ok: false, nrc: 0x22, reason: 'cnc' } : { ok: true };
                    if (out.nrc == null || !max) r.log.push(c);          // (a command the unit refused is not held by it)
                    return later(out);
                } };
            await ic.start(link);
            const pend = [];
            for (let i = 0; i < 300; i++) {
                const a = rnd();
                let p = null;
                if (a < 0.14) p = ic.press('MAX');
                else if (a < 0.26) p = ic.press('OEM');
                else if (a < 0.34) p = ic.press('SPORT');
                else if (a < 0.44) ic.driveMode([1, 2, 4, 7, 0, 'SPORT_PLUS'][Math.floor(rnd() * 6)]);
                else if (a < 0.46) p = ic.panic(true);
                else if (a < 0.54) ic.panic(false);
                else if (a < 0.57) r.dead = rnd() < 0.3;
                else if (a < 0.60) r.rpm = rnd() < 0.25 ? 0 : 900;
                else if (a < 0.63) { r.set.intercool = rnd() < 0.25 ? 'off' : 'on'; p = ic.refresh(); }
                else { r.clock += Math.floor(rnd() * 16000); p = ic.tick(); }
                if (p) pend.push(p.catch((e) => r.bad.push('threw: ' + e.message)));
                if (rnd() < 0.6) await hops(Math.floor(rnd() * 6));
            }
            // the end: a healthy link, OEM, and a few ticks for what is owed
            r.dead = false; r.set.intercool = 'on'; ic.panic(false); r.rpm = 900;
            await Promise.all(pend);
            link.sendToDme = (sid, data) => { r.log.push(hx(data)); return Promise.resolve({ ok: true }); };
            await ic.press('OEM');
            for (let i = 0; i < 10; i++) { r.clock += 4000; const p = ic.tick(); if (p) await p; }
            assert.deepStrictEqual(r.bad, [], 'seed ' + seed);
            assert.strictEqual(ic.jobs, 0, 'seed ' + seed + ': still busy');
            assert(!ic.active && !ic.taken.length && !ic.owed.length, 'seed ' + seed + ': still holding');
            const last = {};
            r.log.forEach((c) => { last[c.slice(0, 4)] = c.slice(4, 6); });
            Object.keys(last).forEach((id) => assert.strictEqual(last[id], '00', 'seed ' + seed + ': ' + id + ' was not handed back last'));
        }
    }],
    ['never anything but more cooling, In Sport included: only the known commands at their top value, or a hand-back', async () => {
        const r = rig(['630C', '6306', '6309', '6213', '6214', '6511', '64DA']);
        await r.ic.start(r.link);
        for (const m of [1, 4, 2, 7, 3, 10, 'SPORT_EXPERT', 'ECO_PRO_EFFICIENT', 1]) { r.ic.driveMode(m); await r.ic.press('SPORT'); r.clock += HOLD_MS; await r.ic.tick(); }
        assert(r.sent.length > 6);
        r.sent.forEach((s) => assert(/^2F(610C030064|6106031DC3|61110300FA|61090300FF|6013030064|6014030064|6118032710|60DA03FFFF|(610C|6106|6111|6109|6013|6014|6118|60DA)00)$/.test(s), s));
    }],
];
(async () => {
    for (const [name, fn] of checks) { try { await fn(); } catch (e) { console.error('FAIL ' + name + ': ' + (e && e.message)); process.exit(1); } }
    console.log('Intercooler checks passed (' + checks.length + ')');
})();
