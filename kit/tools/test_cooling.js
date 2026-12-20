'use strict';
/* Checks of apps/warmup/cooling.js (the Cooling tab's two figures) and of the DME reader's cooling values. */
const assert = require('assert');
const path = require('path');
const C = require(path.join(__dirname, '..', '..', 'apps', 'warmup', 'cooling.js'));
const { DmeExhaust, EXTRA, COOL } = require(path.join(__dirname, '..', '..', 'apps', 'warmup', 'dme_exhaust.js'));

const checks = [
    ['flaps: 0 degrees is shut, 90 fully open, and nothing known stays nothing', () => {
        assert.strictEqual(C.flapOpen(0), 0); assert.strictEqual(C.flapOpen(45), 50); assert.strictEqual(C.flapOpen(90), 100);
        assert.strictEqual(C.flapOpen(200), 100); assert.strictEqual(C.flapOpen(null), null); assert.strictEqual(C.flapOpen(undefined), null);
    }],
    ['effort: the flaps and the fan together, either alone where only one is known, null with neither', () => {
        assert.strictEqual(C.effort({ flap: 90, fan: 100 }), 100);
        assert.strictEqual(C.effort({ flap: 0, fan: 0 }), 0);
        assert.strictEqual(C.effort({ flap: 90, fan: 0 }), 50);
        assert.strictEqual(C.effort({ fan: 40 }), 40);
        assert.strictEqual(C.effort({ flap: 45, fan: null }), 50);
        assert.strictEqual(C.effort({}), null); assert.strictEqual(C.effort(null), null);
        assert.strictEqual(C.effort({ flap: 90, fan: -1 }), 50, 'a fan reading under nought is nought');
    }],
    ['load: nothing with no fuel, about a third of the fuel at idle, under a fifth of it flat out, never more than the fuel', () => {
        assert.strictEqual(C.load(0, 0), 0); assert.strictEqual(C.load(null, 5), 0); assert.strictEqual(C.load(-3, 0), 0);
        assert(Math.abs(C.load(6, 0) - 1.92) < 0.01);
        const full = C.load(720, 225);
        assert(full > 110 && full < 150, 'flat out: ' + full);
        const cruise = C.load(75, 20);
        assert(cruise > 10 && cruise < 20, 'cruising: ' + cruise);
        assert(C.load(50, 500) > 0 && C.load(50, 500) < 50, 'a torque figure that cannot be');
        assert(C.load(50, null) > 0);
    }],
    ['the cooling values are asked only while the tab wants them, two a round, and the others keep their pace', async () => {
        const asked = [];
        const reader = { raws: {}, value: (name) => { asked.push(name); return Promise.resolve(name === 'cat' ? 500 : name === 'radOut' ? 70 : name === 'fanRpm' ? 9000 : null); } };
        const dme = new DmeExhaust({ reader });
        await dme.ask(1000);
        assert(!asked.some((n) => COOL[n]), 'asked for cooling values unasked: ' + asked.join(' '));
        const base = asked.filter((n) => EXTRA[n]).length;
        asked.length = 0; dme.want(true);
        for (let i = 0; i < 14; i++) await dme.ask(2000 + i * 1000);
        assert.strictEqual(asked.filter((n) => EXTRA[n]).length, 14 * base, 'the others slowed down');
        assert.strictEqual(asked.filter((n) => COOL[n]).length, 28);
        assert.strictEqual(new Set(asked.filter((n) => COOL[n])).size, Object.keys(COOL).length, 'each of them in turn');
        assert.strictEqual(dme.extra(16000).radOut, 70);
        assert.strictEqual(dme.extra(16000).fanRpm, null, 'a fan speed that cannot be is not shown');
        assert(!('radOut' in dme.answers()), 'the report lists the heat model\'s values only');
        asked.length = 0; dme.want(false);
        await dme.ask(20000);
        assert(!asked.some((n) => COOL[n]));
    }],
];
(async () => {
    for (const [name, fn] of checks) { try { await fn(); } catch (e) { console.error('FAIL ' + name + ': ' + (e && e.message)); process.exit(1); } }
    console.log('Cooling checks passed (' + checks.length + ')');
})();
