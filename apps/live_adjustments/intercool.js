'use strict';
/**
 * intercool.js - Intercooler (this fork, EXPERIMENTAL, ships Off): one button for the most charge air cooling the
 * car can give, and one to hand everything back.
 *
 *   MAX : the grille air flaps open, the charge air cooler's (intercooler's) electric coolant pump at its top
 *         speed, the electric fan at its top speed
 *   OEM : each of them handed back to the DME
 *
 * Only ever MORE cooling: nothing here can shut a flap, stop the fan or slow a pump, and the engine's own
 * cooling (thermostat / heat management valve, the turbo's coolant pump) is not touched.
 *
 * The commands are BMW's own tester controls from the DME8FF_R description (the same service the Exhaust
 * Flap tab uses, 2F InputOutputControlByIdentifier, 03 = shortTermAdjustment, 00 = returnControlToECU), with
 * the argument each one's table gives:
 *
 *   flaps   2F 610C 03 <0..100, 100 = OFFEN>             "Ansteuerposition der Luftklappen", read 22 630C
 *           or, where the DME has the two LIN flaps instead:
 *           2F 6013 / 6014 03 <0..100 %>                 "Sollwertvorgabe Klappe", read 22 6213 / 6214
 *   pump    2F 6106 03 <% x 81.92, 10..93 %>             "Tastverhaeltnis Wasserpumpe Ladeluftkuehler", read 22 6306
 *           or 2F 6111 03 <0..250>                       "Soll Umdrehungszahl der Pumpe" (the LIN pump), read 22 6311
 *   fan     2F 6109 03 <% x 2.56, 0..99.6 %>             "Sollwertvorgabe fuer E-Luefter LIN", read 22 6309
 *           or 2F 60DA 03 <% x 655.36>                   "Tastverhaeltnis intelligenter E-Luefter", read 22 62DA
 *
 * Which of them a car has is found by READING each one's own read identifier first: a command goes only to an
 * actuator whose read answered. NOT YET SENT ON A CAR: the argument tables are BMW's, the framing is the one the
 * exhaust flap was confirmed with; the 6013 / 6014 table gives no direction (100 is taken as open, as 610C says
 * it), so the tab shows the flap angle the DME reports next to it.
 *
 * Guards: only with its setting On; only with the engine running (the fan flat out on a standing engine is the
 * battery's problem), and it hands back by itself when the engine stops; never under Stop all. The DME lets a
 * tester's command go after a while, so MAX is sent again every 15 s; when the app stops, the car takes over.
 */
const HOLD_MS = 15000, READ_MS = 2000, MIN_RPM = 500, RPM_GRACE_MS = 4000, PROBE_MS = 1500;
const u16 = (n) => [(n >> 8) & 0xFF, n & 0xFF];
const did = (n) => [(n >> 8) & 0xFF, n & 0xFF];

// each group: its options in the order tried; an option = the commands sent together
const GROUPS = [
    { key: 'flaps', name: 'Flaps', options: [
        [{ id: 0x610C, read: 0x630C, data: u16(100) }],
        [{ id: 0x6013, read: 0x6213, data: u16(100) }, { id: 0x6014, read: 0x6214, data: u16(100) }],
    ] },
    { key: 'pump', name: 'Intercooler pump', options: [
        [{ id: 0x6106, read: 0x6306, data: u16(Math.round(93 * 81.92)) }],
        [{ id: 0x6111, read: 0x6311, data: u16(250) }],
    ] },
    { key: 'fan', name: 'Fan', options: [
        [{ id: 0x6109, read: 0x6309, data: u16(255) }],
        [{ id: 0x60DA, read: 0x62DA, data: u16(65535) }],
    ] },
];
// what the DME says of them (read only), for the page
const BACK = [
    { key: 'flapDeg', id: 0x58D3, factor: 0.5 },
    { key: 'pumpPct', id: 0x6506, factor: 0.01, signed: true },
    { key: 'fanPct', id: 0x5594, factor: 0.01, signed: true },
    { key: 'chargeC', id: 0x59D4, factor: 0.0234375, offset: -273.15 },
];

class Intercool {
    /** opts.rpm(): the live engine speed or null; opts.quiet(): true while another module is on the link; opts.now. */
    constructor(ctx, opts) {
        opts = opts || {};
        this.settings = ctx.settings; this.log = ctx.log;
        this.rpm = opts.rpm || (() => null); this.quiet = opts.quiet || (() => false); this.now = opts.now || Date.now;
        this.link = null; this.plan = null; this.active = false; this.busy = false; this.blocked = false;
        this.state = {}; this.taken = []; this.back = {}; this.note = ''; this.noteType = '';
        this.lastSent = 0; this.lastRead = 0; this.ranAt = 0; this.turn = 0;
    }

    get enabled() { return this.settings.get('intercool') === 'on'; }

    async start(link) { this.link = link; if (this.enabled) await this.probe(); }

    /** The setting changed, or the link came up: look again; switched off while active: hand back. */
    async refresh() {
        if (!this.enabled) { if (this.active || this.taken.length) await this.off('switched off'); this.plan = null; return; }
        if (!this.active) await this.probe();
    }

    /** Read only: which of the actuators this DME has. */
    async probe() {
        if (!this.link || !this.link.available) { this.plan = null; return; }
        const plan = {};
        for (const g of GROUPS) {
            plan[g.key] = [];
            for (const opt of g.options) {
                const have = [];
                for (const c of opt) { const r = await this.link.readDid(did(c.read), PROBE_MS); if (r && r.ok) have.push(c); }
                if (have.length) { plan[g.key] = have; break; }
            }
        }
        this.plan = plan;
        this.log.info('intercooler: ' + GROUPS.map((g) => g.key + ' ' + (plan[g.key].map((c) => c.id.toString(16).toUpperCase()).join('+') || 'none')).join(', '));
    }

    _say(note, type) { this.note = note; this.noteType = type || ''; }

    /** MAX. Resolves when the DME has answered each command. */
    async on() {
        if (!this.enabled || this.blocked || this.busy) return;
        const rpm = this.rpm();
        if (!(rpm > MIN_RPM)) return this._say('Needs the engine running', 'warn');
        if (!this.plan) await this.probe();
        if (!this.plan) return this._say('No diagnostic link', 'warn');
        if (!GROUPS.some((g) => this.plan[g.key].length)) return this._say('This engine unit reports none of them', 'warn');
        this.active = true; this.ranAt = this.now();
        await this._send();
    }

    async _send() {
        this.busy = true;
        let any = false;
        try {
            for (const g of GROUPS) {
                const cmds = this.plan[g.key];
                if (!cmds.length) { this.state[g.key] = 'not on this car'; continue; }
                let ok = false, why = '';
                for (const c of cmds) {
                    let r = null;
                    try { r = await this.link.sendToDme(0x2F, did(c.id).concat([0x03], c.data)); } catch (e) { r = { ok: false, reason: String((e && e.message) || e) }; }
                    if (r && r.ok) { ok = true; if (this.taken.indexOf(c.id) < 0) this.taken.push(c.id); } else why = (r && r.reason) || 'rejected';
                }
                this.state[g.key] = ok ? 'accepted' : why;
                any = any || ok;
            }
        } finally { this.busy = false; }
        this.lastSent = this.now();
        if (any) this._say('Held by the app: sent again every ' + HOLD_MS / 1000 + ' s', 'go');
        else { this.active = false; this._say('The engine unit refused all of it', 'warn'); }
    }

    /** OEM: everything this app took is handed back. */
    async off(why) {
        this.active = false;
        const ids = this.taken.slice();
        this.taken = [];
        this.busy = true;
        try {
            for (const id of ids) { try { await this.link.sendToDme(0x2F, did(id).concat([0x00])); } catch (e) { this.log.error('intercooler hand back', e); } }
        } finally { this.busy = false; }
        GROUPS.forEach((g) => { if (this.state[g.key] === 'accepted') this.state[g.key] = 'handed back'; });
        this._say(why ? 'Handed back to the car: ' + why : 'Handed back to the car', '');
    }

    /** Stop all (kit/panic.js): hand back now, and nothing goes out until it ends. */
    panic(on) { this.blocked = !!on; return on && (this.active || this.taken.length) ? this.off('Stop all') : null; }

    /** Often (also while the app is not on screen): hold MAX, and hand back when the engine stops. A promise or null. */
    tick() {
        if (!this.active || this.busy) return null;
        const now = this.now(), rpm = this.rpm();
        if (rpm > MIN_RPM) this.ranAt = now;
        else if (now - this.ranAt > RPM_GRACE_MS) return this.off('engine stopped');
        if (now - this.lastSent >= HOLD_MS) return this._send();
        return null;
    }

    /** While its tab shows: one read-back a call, in turn (read only). A promise or null. */
    read() {
        const now = this.now();
        if (!this.enabled || this.busy || this.reading || !this.link || !this.link.available || this.quiet() || now - this.lastRead < READ_MS / BACK.length) return null;
        this.lastRead = now; this.reading = true;
        const b = BACK[this.turn++ % BACK.length];
        return this.link.readDid(did(b.id), PROBE_MS).then((r) => {
            let v = null;
            if (r && r.ok && r.data.length >= 2) {
                let raw = (r.data[0] << 8) | r.data[1];
                if (b.signed && raw >= 0x8000) raw -= 0x10000;
                v = raw * b.factor + (b.offset || 0);
            }
            this.back[b.key] = v;
        }).catch(() => { this.back[b.key] = null; }).then(() => { this.reading = false; });
    }

    view() {
        const rpm = this.rpm();
        return {
            active: this.active, busy: this.busy, note: this.note, noteType: this.noteType, blocked: this.blocked,
            running: rpm > MIN_RPM, rpm, minRpm: MIN_RPM, probed: !!this.plan,
            parts: GROUPS.map((g) => ({ name: g.name, has: this.plan ? this.plan[g.key].length > 0 : null, state: this.state[g.key] || '' })),
            back: Object.assign({}, this.back),
        };
    }
}

module.exports = { Intercool, GROUPS, BACK, HOLD_MS, MIN_RPM, RPM_GRACE_MS };
