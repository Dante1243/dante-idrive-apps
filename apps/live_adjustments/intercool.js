'use strict';
/**
 * intercool.js - Intercooler (this fork, EXPERIMENTAL, ships Off): one button for the most charge air cooling the
 * car can give, and one to hand everything back.
 *
 *   MAX : the grille air flaps open, the charge air cooler's (intercooler's) electric coolant pump at its top
 *         speed, the electric fan at its top speed
 *   OEM : each of them handed back to the DME
 *   IN SPORT : MAX by itself while the driving mode is Sport / Sport+ / Sport Individual (auto.js's reading of the
 *         driving mode, as the Exhaust Flap's Drive mode), handed back in any other mode. Saved with the settings
 *         (key intercoolSport, not shown in the menu), so it is still on after a restart; a press of Max or OEM
 *         ends it. The same guards as a press of Max: its setting On, the engine running, never under Stop all.
 *         It goes a moment after the mode changed (the exhaust flap's own command goes first: one request at a
 *         time on the head unit's link), and a refusal is tried again no sooner than 10 s later.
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
 *   pump    2F 6106 03 <% x 81.92, 10..93 %>             "Tastverhaeltnis Wasserpumpe Ladeluftkuehler", read 22 6306 / 6506
 *           and 2F 6111 03 <0..250>                      "Soll Umdrehungszahl der Pumpe" (the LIN pump), read 22 6311 / 6511
 *           (both where both answer: which of the two drives the pump on a given car is not known)
 *   fan     2F 6109 03 <% x 2.56, 0..99.6 %>             "Sollwertvorgabe fuer E-Luefter LIN", read 22 6309 / 6509
 *           or 2F 6118 03 <% x 100>                      "Sollwert des E-Luefters", read 22 6318 / 6518
 *           or 2F 60DA 03 <% x 655.36>                   "Tastverhaeltnis intelligenter E-Luefter", read 22 62DA / 64DA
 *           A G20 330i (B48TU) answered none of the fan's reads (2026-12-22), so for the fan alone the three are
 *           tried in turn on MAX where no read answered: one this DME lacks is refused and nothing happens.
 *
 * Which of them a car has is found by READING each one's own read identifier first: a command goes only to an
 * actuator whose read answered. Only the engine unit's own refusal of a read counts as "not on this car": a read
 * with no answer (the link busy with another app, the unit asleep) leaves it open and it is looked for again;
 * what was once found stays found, and what the unit has taken is saved (key intercoolPlan, not shown in the
 * menu), so a restart with a busy link still knows this car (on a G20 330i a busy link once made the flaps "not
 * on this car"). A command with no answer goes again after 3 s, a hand-back with no answer is sent again too. On a G20 330i (2026-12-22) the flaps opened with 610C and the pump took 6106; otherwise: the argument tables are BMW's, the framing is the one the
 * exhaust flap was confirmed with; the 6013 / 6014 table gives no direction (100 is taken as open, as 610C says
 * it), so the tab shows the flap angle the DME reports next to it.
 *
 * Guards: only with its setting On; only with the engine running (the fan flat out on a standing engine is the
 * battery's problem), and it hands back by itself when the engine stops; never under Stop all. The DME lets a
 * tester's command go after a while, so MAX is sent again every 15 s; when the app stops, the car takes over.
 */
const { flapFor, modeName } = require('./auto');
const HOLD_MS = 15000, READ_MS = 4200, MIN_RPM = 500, RPM_GRACE_MS = 4000, PROBE_MS = 1500;
const SPORT_DELAY_MS = 1500, SPORT_RETRY_MS = 10000;    // In Sport: after a mode change; between tries that were refused
const SPORT_KEY = 'intercoolSport', PLAN_KEY = 'intercoolPlan';
const SOFT_RETRY_MS = 3000, SOFT_RUNS = 5, BACK_TRIES = 4;
// the engine unit saying it does not have an identifier (a no); anything else, or no answer at all, is not one
const REFUSED = [0x11, 0x12, 0x31, 0x7E, 0x7F];
const hex4 = (n) => ('000' + n.toString(16).toUpperCase()).slice(-4);
const u16 = (n) => [(n >> 8) & 0xFF, n & 0xFF];
const did = (n) => [(n >> 8) & 0xFF, n & 0xFF];

// each group: its options in the order tried; an option = the commands sent together
const GROUPS = [
    { key: 'flaps', name: 'Flaps', options: [
        [{ id: 0x610C, read: [0x630C], data: u16(100) }],
        [{ id: 0x6013, read: [0x6213], data: u16(100) }, { id: 0x6014, read: [0x6214], data: u16(100) }],
    ] },
    { key: 'pump', name: 'Intercooler pump', options: [
        [{ id: 0x6106, read: [0x6306, 0x6506], data: u16(Math.round(93 * 81.92)) }, { id: 0x6111, read: [0x6311, 0x6511], data: u16(250) }],
    ] },
    { key: 'fan', name: 'Fan', tryAll: true, options: [
        [{ id: 0x6109, read: [0x6309, 0x6509], data: u16(255) }],
        [{ id: 0x6118, read: [0x6318, 0x6518], data: u16(10000) }],
        [{ id: 0x60DA, read: [0x62DA, 0x64DA], data: u16(65535) }],
    ] },
];
// what the DME says of them (read only), for the page
const BACK = [
    { key: 'flapDeg', id: 0x58D3, factor: 0.5 },
    { key: 'pumpPct', id: 0x6506, factor: 0.01, signed: true },
    { key: 'pumpAmp', id: 0x40E7, at: 2, bytes: 1, factor: 0.2 },             // the pump's own figures: its current ...
    { key: 'pumpSpeed', id: 0x40E7, at: 5, bytes: 1, factor: 0.4 },           // ... and its speed, of 250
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
        this.state = {}; this.tried = {}; this.taken = []; this.back = {}; this.note = ''; this.noteType = '';
        this.lastSent = 0; this.lastRead = 0; this.ranAt = 0; this.turn = 0;
        this.drive = null; this.modeAt = 0; this.lastTry = 0;        // In Sport: the driving mode (raw), since when, the last try
        this.owed = []; this.owedAt = 0; this.owedTries = 0;         // hand-backs that got no answer
        this._load();
    }

    /** this group's commands on this car ([] while not known or not there) */
    _cmds(g) { return (this.plan && this.plan[g.key]) || []; }
    /** What this car took before (saved as 'flaps:610C;pump:6106+6111;fan:6118'): known without a read. */
    _load() {
        let saved = null;
        try { saved = this.settings.get(PLAN_KEY); } catch (e) { saved = null; }
        if (typeof saved !== 'string' || !saved) return;
        const plan = {};
        saved.split(';').forEach((part) => {
            const kv = part.split(':'), g = GROUPS.filter((x) => x.key === kv[0])[0];
            if (!g || !kv[1]) return;
            const ids = kv[1].split('+'), all = [].concat.apply([], g.options);
            const cmds = all.filter((c) => ids.indexOf(hex4(c.id)) >= 0);
            if (cmds.length) plan[g.key] = cmds;
        });
        if (Object.keys(plan).length) { GROUPS.forEach((g) => { if (!plan[g.key]) plan[g.key] = null; }); this.plan = plan; }
    }
    _save() {
        if (!this.plan || !this.settings.set) return;
        const s = GROUPS.filter((g) => this.state[g.key] === 'accepted' && this._cmds(g).length).map((g) => g.key + ':' + this._cmds(g).map((c) => hex4(c.id)).join('+'));
        if (!s.length) return;
        // (what was saved before for a group that did not go this time is kept)
        let old = '';
        try { old = this.settings.get(PLAN_KEY) || ''; } catch (e) { old = ''; }
        const keep = String(old).split(';').filter((p) => p && !s.some((x) => x.split(':')[0] === p.split(':')[0]));
        const next = s.concat(keep).sort().join(';');
        if (next !== old) { try { this.settings.set(PLAN_KEY, next); } catch (e) { this.log.error('intercooler plan', e); } }
    }

    get enabled() { return this.settings.get('intercool') === 'on'; }
    /** In Sport: MAX follows the driving mode. */
    get follow() { return this.enabled && this.settings.get(SPORT_KEY) === 'on'; }
    _follow(on) { if ((this.settings.get(SPORT_KEY) === 'on') !== on && this.settings.set) this.settings.set(SPORT_KEY, on ? 'on' : 'off'); }
    /** true in a Sport mode, false in another, null while the driving mode is not known. */
    sport() { const m = flapFor(this.drive); return m === null ? null : m === 'OPEN'; }

    /** A button: 'MAX' | 'OEM' (by hand: the driving mode is no longer followed) or 'SPORT' (follow it). A promise. */
    async press(which) {
        if (!this.enabled) return;
        if (which === 'SPORT') {
            this._follow(true);
            this.lastTry = 0; this.modeAt = 0;
            const s = this.sport();
            if (s && !this.active) return this.on();
            if (s === false && (this.active || this.taken.length)) return this.off('not in Sport mode');
            if (!this.active) this._say(s === null ? 'In Sport: waiting for the driving mode' : 'In Sport: goes to Max when the car is in Sport', '');
            return;
        }
        this._follow(false);
        return which === 'MAX' ? this.on() : this.off();
    }

    /** The driving mode changed (or arrived). Nothing is sent from here: tick() acts on it a moment later. */
    driveMode(raw) {
        if (String(raw) === String(this.drive)) return;
        this.drive = raw; this.modeAt = this.now(); this.lastTry = 0;
    }

    async start(link) { this.link = link; if (this.enabled) await this.probe(); }

    /** The setting changed, or the link came up: look again; switched off while active: hand back. */
    async refresh() {
        if (!this.enabled) { if (this.active || this.taken.length) await this.off('switched off'); return; }
        if (!this.active) await this.probe();
    }

    /** Read only: which of the actuators this DME has. */
    async probe() {
        if (!this.link || !this.link.available) return;          // what is known stays known
        const plan = this.plan || {};
        for (const g of GROUPS) {
            if (plan[g.key] && plan[g.key].length) continue;     // found before: a car does not change
            if (plan[g.key] && this.tried[g.key]) continue;      // refused, and its commands tried: settled
            let found = null, open = false;
            for (const opt of g.options) {
                const have = [];
                for (const c of opt) {
                    for (const rd of c.read) {
                        let r = null;
                        try { r = await this.link.readDid(did(rd), PROBE_MS); } catch (e) { r = null; }
                        if (r && r.ok) { have.push(c); break; }
                        if (!r || REFUSED.indexOf(r.nrc) < 0) open = true;       // no answer, busy, a timeout: not a no
                    }
                }
                if (have.length) { found = have; break; }
            }
            plan[g.key] = found || (open ? null : []);
        }
        this.plan = plan;
        this.log.info('intercooler: ' + GROUPS.map((g) => g.key + ' ' + (plan[g.key] === null ? 'no answer' : plan[g.key].map((c) => hex4(c.id)).join('+') || 'none')).join(', '));
    }
    /** something still open (a read that got no answer)? */
    _open() { return !this.plan || GROUPS.some((g) => this.plan[g.key] === null); }

    _say(note, type) { this.note = note; this.noteType = type || ''; }

    /** MAX. Resolves when the DME has answered each command. */
    async on() {
        if (!this.enabled || this.blocked || this.busy) return;
        const rpm = this.rpm();
        if (!(rpm > MIN_RPM)) return this._say('Needs the engine running', 'warn');
        if (this._open()) await this.probe();
        if (!this.plan) return this._say('No diagnostic link', 'warn');
        if (GROUPS.every((g) => this.plan[g.key] === null)) return this._say('The engine unit did not answer: try again in a moment', 'warn');
        if (!GROUPS.some((g) => this._cmds(g).length || this.plan[g.key] === null || (g.tryAll && !this.tried[g.key]))) return this._say('This engine unit reports none of them', 'warn');
        this.active = true; this.ranAt = this.now();
        await this._send();
    }

    async _send(again) {
        this.busy = true;
        let any = false, soft = false;
        try {
            if (again && this._open()) await this.probe();          // a part whose read got no answer: looked for again first
            for (const g of GROUPS) {
                if (this.plan[g.key] === null) { this.state[g.key] = 'no answer yet'; soft = true; continue; }
                let cmds = this.plan[g.key];
                if (!cmds.length && g.tryAll && !this.tried[g.key]) {
                    // no read answered: each option's command once, the first the DME takes is this car's
                    // (one that got no answer was not tried: the whole of it again next time)
                    let unanswered = false;
                    for (const opt of g.options) {
                        let took = false;
                        for (const c of opt) {
                            let r = null;
                            try { r = await this.link.sendToDme(0x2F, did(c.id).concat([0x03], c.data)); } catch (e) { r = null; }
                            if (r && r.ok) { took = true; this.plan[g.key].push(c); if (this.taken.indexOf(c.id) < 0) this.taken.push(c.id); }
                            else if (!r || r.nrc == null) unanswered = true;
                        }
                        if (took) break;
                    }
                    const got = this.plan[g.key].length > 0;
                    if (got || !unanswered) this.tried[g.key] = true; else soft = true;
                    this.log.info('intercooler: ' + g.key + ' tried, ' + (this.plan[g.key].map((c) => hex4(c.id)).join('+') || (unanswered ? 'no answer' : 'all refused')));
                    this.state[g.key] = got ? 'accepted' : unanswered ? 'no answer yet' : 'not on this car';
                    any = any || this.plan[g.key].length > 0;
                    continue;
                }
                if (!cmds.length) { this.state[g.key] = 'not on this car'; continue; }
                let ok = false, why = '';
                for (const c of cmds) {
                    let r = null;
                    try { r = await this.link.sendToDme(0x2F, did(c.id).concat([0x03], c.data)); } catch (e) { r = { ok: false, reason: String((e && e.message) || e) }; }
                    if (r && r.ok) { ok = true; if (this.taken.indexOf(c.id) < 0) this.taken.push(c.id); }
                    else { why = (r && r.reason) || 'rejected'; if (!r || r.nrc == null) soft = true; }       // no answer: not a refusal
                }
                this.state[g.key] = ok ? 'accepted' : why;
                any = any || ok;
            }
        } finally { this.busy = false; }
        // a part with no answer (the link busy): the whole of it again in a few seconds, not at the next hold
        // (a few times in a row at most: a part that never answers does not make the hold a hammer)
        this.softRuns = soft && any ? (this.softRuns || 0) + 1 : 0;
        this.lastSent = this.now() - (this.softRuns > 0 && this.softRuns <= SOFT_RUNS ? HOLD_MS - SOFT_RETRY_MS : 0);
        if (any) { this._save(); this._say('Held by the app: sent again every ' + HOLD_MS / 1000 + ' s', 'go'); }
        else { this.active = false; this._say(soft ? 'The engine unit did not answer: try again in a moment' : 'The engine unit refused all of it', 'warn'); }
    }

    /** OEM: everything this app took is handed back. */
    async off(why) {
        this.active = false;
        const ids = this.taken.slice();
        this.taken = [];
        this.busy = true;
        const owed = [];
        try {
            for (const id of ids) {
                let r = null;
                try { r = await this.link.sendToDme(0x2F, did(id).concat([0x00])); } catch (e) { this.log.error('intercooler hand back', e); }
                if (!r || (!r.ok && r.nrc == null)) owed.push(id);          // no answer: owed, sent again from tick()
            }
        } finally { this.busy = false; }
        this.owed = owed; this.owedAt = this.now(); this.owedTries = 0;
        GROUPS.forEach((g) => { if (this.state[g.key] === 'accepted') this.state[g.key] = 'handed back'; });
        this._say(why ? 'Handed back to the car: ' + why : 'Handed back to the car', '');
    }

    /** Stop all (kit/panic.js): hand back now, and nothing goes out until it ends. */
    panic(on) { this.blocked = !!on; return on && (this.active || this.taken.length) ? this.off('Stop all') : null; }

    /** Often (also while the app is not on screen): hold MAX, and hand back when the engine stops. A promise or null. */
    tick() {
        if (this.busy) return null;
        const now = this.now(), rpm = this.rpm();
        // In Sport: MAX when the car goes into a Sport mode (engine running), handed back when it leaves it
        if (this.follow && !this.blocked && now - this.modeAt >= SPORT_DELAY_MS) {
            const s = this.sport();
            if (s === true && !this.active && rpm > MIN_RPM && now - this.lastTry >= SPORT_RETRY_MS) { this.lastTry = now; return this.on(); }
            if (s === false && this.active) return this.off('left Sport mode');
        }
        // a hand-back that got no answer: again, a few times (the unit lets a tester's command go by itself anyway)
        if (!this.active && this.owed.length && now - this.owedAt >= SOFT_RETRY_MS) {
            if (this.owedTries >= BACK_TRIES) { this.owed = []; return null; }
            const tries = this.owedTries + 1;
            this.taken = this.owed.slice();
            return this.off('sent again').then(() => { this.owedTries = tries; });
        }
        if (!this.active) return null;
        if (rpm > MIN_RPM) this.ranAt = now;
        else if (now - this.ranAt > RPM_GRACE_MS) return this.off('engine stopped');
        if (now - this.lastSent >= HOLD_MS) return this._send(true);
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
            const at = b.at || 0, n = b.bytes || 2;
            if (r && r.ok && r.data.length >= at + n) {
                let raw = n === 1 ? r.data[at] : (r.data[at] << 8) | r.data[at + 1];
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
            follow: this.follow, sport: this.sport(), drive: this.drive == null || this.sport() === null ? '' : modeName(this.drive),
            running: rpm > MIN_RPM, rpm, minRpm: MIN_RPM, probed: !!this.plan,
            parts: GROUPS.map((g) => ({ name: g.name, has: this.plan && this.plan[g.key] ? this.plan[g.key].length > 0 : null, state: this.state[g.key] || '',
                open: !!(this.plan && this.plan[g.key] === null),
                willTry: !!(this.plan && this.plan[g.key] && !this.plan[g.key].length && g.tryAll && !this.tried[g.key]) })),
            back: Object.assign({}, this.back),
        };
    }
}

module.exports = { Intercool, GROUPS, BACK, HOLD_MS, MIN_RPM, RPM_GRACE_MS, SPORT_DELAY_MS, SPORT_RETRY_MS, SOFT_RETRY_MS };
