'use strict';
/**
 * intercool.js - Intercooler (EXPERIMENTAL, ships Off; moved here from Engine Config): one button for the most charge air cooling the
 * car can give, and one to hand everything back.
 *
 *   MAX : the grille air flaps open, the charge air cooler's (intercooler's) electric coolant pump at its top
 *         speed, the electric fan at its top speed
 *   OEM : each of them handed back to the DME
 *   IN SPORT : MAX by itself while the driving mode is Sport / Sport+ / Sport Individual (drivemode.js's reading of the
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
 * on this car"). A refusal names no identifier, so it may be the unit's answer to another app's read: only the
 * same read refused twice counts. A command with no answer goes again after 3 s, a hand-back with no answer is
 * sent again too.
 *
 * One thing at a time, and OEM always wins (0.9.32): while a press of Max is looking for the parts or sending, a
 * second one is not started; OEM, Stop all or the setting going Off stop it where it is and whatever it took is
 * handed back. The hold sends what is known FIRST and looks for a part with no answer afterwards, within a few
 * seconds (a read can take 10 s on a busy link, and the unit lets a command go after ~20 s), and its 15 s count from
 * when a round began, not from when it ended. A hold with no answer at all is sent again a few times before Max is
 * given up. No command goes to an engine that has just stopped (the hold waits out the moment in which a missing
 * engine speed is not yet a stop), nor with the setting Off, whatever else is still running.
 *
 * On a G20 330i (2026-12-22) the flaps opened with 610C and the pump took 6106; otherwise: the argument tables are BMW's, the framing is the one the
 * exhaust flap was confirmed with; the 6013 / 6014 table gives no direction (100 is taken as open, as 610C says
 * it), so the tab shows the flap angle the DME reports next to it.
 *
 * Guards: only with its setting On; only with the engine running (the fan flat out on a standing engine is the
 * battery's problem), and it hands back by itself when the engine stops; never under Stop all. The DME lets a
 * tester's command go after a while, so MAX is sent again every 15 s; when the app stops, the car takes over.
 */
const { flapFor, modeName } = require('./drivemode');
const HOLD_MS = 15000, READ_MS = 4200, MIN_RPM = 500, RPM_GRACE_MS = 4000, PROBE_MS = 1500;
const SPORT_DELAY_MS = 1500, SPORT_RETRY_MS = 10000;    // In Sport: after a mode change; between tries that were refused
const SPORT_KEY = 'intercoolSport', PLAN_KEY = 'intercoolPlan';
const SOFT_RETRY_MS = 3000, SOFT_RUNS = 5, BACK_TRIES = 4;
// looking for the parts: at most this long on a press, and after a hold; a part still open is looked for at each of
// the quick tries, then once a minute; a read-back with no answer keeps its last value this long
const PRESS_PROBE_MS = 12000, HOLD_PROBE_MS = 4000, REPROBE_MS = 60000, BACK_STALE_MS = 10000;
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
// one read an identifier, however many figures it carries (40E7: the pump's current and its speed)
const READS = BACK.reduce((a, b) => (a.indexOf(b.id) < 0 ? a.concat([b.id]) : a), []);

class Intercool {
    /** opts.rpm(): the live engine speed or null; opts.quiet(): true while another module is on the link; opts.now. */
    constructor(ctx, opts) {
        opts = opts || {};
        this.settings = ctx.settings; this.log = ctx.log;
        this.rpm = opts.rpm || (() => null); this.quiet = opts.quiet || (() => false); this.now = opts.now || Date.now;
        this.link = null; this.plan = null; this.active = false; this.blocked = false;
        this.jobs = 0;               // sends, hand-backs and a press's search running (busy while any)
        this.run = 0;                // counts up at every press of Max and every hand-back: a send that finds it changed stops
        this.state = {}; this.tried = {}; this.taken = []; this.back = {}; this.backAt = {}; this.note = ''; this.noteType = '';
        this.lastSent = 0; this.lastRead = 0; this.ranAt = 0; this.turn = 0; this.lastProbe = 0;
        this.trouble = {};           // per part: rounds in a row in which it got no answer (the quick tries are per part)
        this.more = {};              // per part: found, but another control of its option got no answer yet (looked for again, not saved)
        this._probing = null;        // the search running (one at a time)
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
        const s = GROUPS.filter((g) => this.state[g.key] === 'accepted' && this._cmds(g).length && !this.more[g.key]).map((g) => g.key + ':' + this._cmds(g).map((c) => hex4(c.id)).join('+'));
        if (!s.length) return;
        // (what was saved before for a group that did not go this time is kept)
        let old = '';
        try { old = this.settings.get(PLAN_KEY) || ''; } catch (e) { old = ''; }
        const keep = String(old).split(';').filter((p) => p && !s.some((x) => x.split(':')[0] === p.split(':')[0]));
        const next = s.concat(keep).sort().join(';');
        if (next !== old) { try { this.settings.set(PLAN_KEY, next); } catch (e) { this.log.error('intercooler plan', e); } }
    }

    get enabled() { return this.settings.get('intercool') === 'on'; }
    get busy() { return this.jobs > 0; }
    /** In Sport: MAX follows the driving mode. */
    get follow() { return this.enabled && this.settings.get(SPORT_KEY) === 'on'; }
    _follow(on) { if ((this.settings.get(SPORT_KEY) === 'on') !== on && this.settings.set) this.settings.set(SPORT_KEY, on ? 'on' : 'off'); }
    /** true in a Sport mode, false in another, null while the driving mode is not known. */
    sport() { const m = flapFor(this.drive); return m === null ? null : m === 'OPEN'; }

    /** A button: 'MAX' | 'OEM' (by hand: the driving mode is no longer followed) or 'SPORT' (follow it). A promise. */
    async press(which) {
        // (its setting Off: nothing, but OEM still hands back whatever is held)
        if (!this.enabled) return which === 'OEM' && (this.active || this.taken.length || this.owed.length) ? this.off('switched off') : undefined;
        if (which === 'SPORT') {
            this._follow(true);
            this.lastTry = 0; this.modeAt = 0;
            const s = this.sport();
            if (s && !this.active) return this.on(true);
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

    async start(link) { this.link = link; if (this.enabled) await this.probe(0, true); }

    /** The setting changed, or the link came up: look again; switched off while active: hand back. */
    async refresh() {
        // (a press of Max still looking for the parts ends here too)
        if (!this.enabled) { this.run++; if (this.active || this.taken.length) await this.off('switched off'); return; }
        if (!this.active) await this.probe(0, true);
    }

    /**
     * Read only: which of the actuators this DME has. One search at a time (a second call joins the one running).
     * budgetMs: no new read after that long (what is left stays open); all: a part the unit refused is asked again.
     */
    probe(budgetMs, all) {
        if (this._probing) return this._probing;
        const done = () => { this._probing = null; };
        this._probing = this._probe(budgetMs, all).then(done, (e) => { done(); this.log.error('intercooler probe', e); });
        return this._probing;
    }
    async _probe(budgetMs, all) {
        if (!this.link || !this.link.available) return;          // what is known stays known
        const plan = this.plan || {}, t0 = this.now();
        this.lastProbe = t0;
        const over = () => !!budgetMs && this.now() - t0 >= budgetMs;
        const ask = async (rd) => { try { return await this.link.readDid(did(rd), PROBE_MS); } catch (e) { return null; } };
        const no = (r) => !!r && !r.ok && REFUSED.indexOf(r.nrc) >= 0;
        // one control's reads: true = the unit has it, false = it refused them, null = no answer (busy, a timeout)
        const has = async (c) => {
            let open = false;
            for (const rd of c.read) {
                if (over()) return null;
                let r = await ask(rd);
                // a refusal names no identifier (it may answer another app's read): the same read refused twice is a no
                if (no(r) && !over()) r = await ask(rd);
                if (r && r.ok) return true;
                if (!no(r)) open = true;
            }
            return open ? null : false;
        };
        for (const g of GROUPS) {
            const cur = plan[g.key], n0 = cur ? cur.length : 0;
            if (n0 && !this.more[g.key]) continue;                // found before: a car does not change
            if (cur && !n0 && this.tried[g.key]) continue;        // refused, and its commands tried: settled
            if (cur && !n0 && !all) continue;                     // refused by the unit: asked again only when the link or the setting changed
            // (half found: only the rest of its option is asked for)
            const opts = n0 ? g.options.filter((o) => o.indexOf(cur[0]) >= 0) : g.options;
            let found = null, open = false, part = false;
            for (const opt of opts) {
                const have = [];
                let miss = false;
                for (const c of opt) {
                    if (n0 && cur.indexOf(c) >= 0) { have.push(c); continue; }
                    const h = await has(c);
                    if (h) have.push(c); else if (h === null) miss = true;
                }
                if (have.length) { found = have; part = miss; break; }
                if (miss) open = true;
            }
            // what the fan's try-in-turn found while this was reading stays (its array was filled meanwhile)
            const at = plan[g.key];
            if (!n0 && at && at.length) continue;
            if (found) {
                if (n0) found.forEach((c) => { if (cur.indexOf(c) < 0) cur.push(c); }); else plan[g.key] = found;
                this.more[g.key] = part;
            } else if (!(at && this.tried[g.key])) plan[g.key] = open ? null : [];
        }
        this.plan = plan;
        this.log.info('intercooler: ' + GROUPS.map((g) => g.key + ' ' + (plan[g.key] === null ? 'no answer' : (plan[g.key].map((c) => hex4(c.id)).join('+') || 'none') + (this.more[g.key] ? ' (more?)' : ''))).join(', '));
    }
    /** something still open (a read that got no answer)? */
    _open() { return !this.plan || GROUPS.some((g) => this._wants(g)); }
    /** this part is still looked for: no answer yet, or one control of its option had none */
    _wants(g) { return this.plan[g.key] === null || !!this.more[g.key]; }

    _say(note, type) { this.note = note; this.noteType = type || ''; }

    /** MAX. Resolves when the DME has answered each command. auto: In Sport's own (only while the car is still in Sport). */
    async on(auto) {
        if (!this.enabled || this.blocked || this.busy) return;
        if (this.active) return;                                   // held already: the hold keeps it (no search in its way)
        if (!(this.rpm() > MIN_RPM)) return this._say('Needs the engine running', 'warn');
        if (!this.link || !this.link.available) return this._say('No diagnostic link', 'warn');
        const run = ++this.run;
        this.jobs++;
        try {
            if (this._open()) await this.probe(PRESS_PROBE_MS);
            // OEM, Stop all or its setting Off while it looked: nothing goes out
            if (run !== this.run || this.blocked || !this.enabled) return;
            if (auto && !(this.follow && this.sport() === true)) return;      // the car left Sport while it looked
            if (!(this.rpm() > MIN_RPM)) return this._say('Needs the engine running', 'warn');
            if (!this.plan) return this._say('No diagnostic link', 'warn');
            if (GROUPS.every((g) => this.plan[g.key] === null)) return this._say('The engine unit did not answer: try again in a moment', 'warn');
            if (!GROUPS.some((g) => this._cmds(g).length || this.plan[g.key] === null || (g.tryAll && !this.tried[g.key]))) return this._say('This engine unit reports none of them', 'warn');
            this.active = true; this.ranAt = this.now(); this.trouble = {};
            // a hand-back still owed from before: held again now, handed back with the rest at the next OEM
            this.owed.forEach((id) => { if (this.taken.indexOf(id) < 0) this.taken.push(id); });
            this.owed = [];
            await this._send(false);
        } finally { this.jobs--; }
    }

    /** One part's commands at their top value. { any: one was taken, soft: one got no answer }. stop(): handed back meanwhile. */
    async _go(g, stop) {
        const cmd = async (c) => { try { return await this.link.sendToDme(0x2F, did(c.id).concat([0x03], c.data)); } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; } };
        // (a command with no answer may have reached the unit all the same: it is handed back with the rest)
        const took = (c) => { if (this.taken.indexOf(c.id) < 0) this.taken.push(c.id); };
        const cmds = this.plan[g.key];
        if (cmds === null) { this.state[g.key] = 'no answer yet'; return { any: false, soft: false }; }
        if (!cmds.length && g.tryAll && !this.tried[g.key]) {
            // no read answered: each option's command once, the first the DME takes is this car's
            // (one that got no answer was not tried: the whole of it again next time)
            let unanswered = false, halted = false;
            for (const opt of g.options) {
                let ok = false;
                for (const c of opt) {
                    if (stop()) { halted = true; break; }
                    const r = await cmd(c);
                    if (r && r.ok) { ok = true; cmds.push(c); took(c); }
                    else if (!r || r.nrc == null) { unanswered = true; took(c); }
                }
                if (ok || halted) break;
            }
            const got = cmds.length > 0;
            if (halted && !got) return { any: false, soft: false };
            if (got || !unanswered) this.tried[g.key] = true;
            this.log.info('intercooler: ' + g.key + ' tried, ' + (cmds.map((c) => hex4(c.id)).join('+') || (unanswered ? 'no answer' : 'all refused')));
            this.state[g.key] = got ? 'accepted' : unanswered ? 'no answer yet' : 'not on this car';
            return { any: got, soft: !got && unanswered };
        }
        if (!cmds.length) { this.state[g.key] = 'not on this car'; return { any: false, soft: false }; }
        let ok = false, why = '', soft = false;
        for (const c of cmds) {
            if (stop()) return { any: ok, soft: false };
            const r = await cmd(c);
            if (r && r.ok) { ok = true; took(c); }
            else { why = (r && r.reason) || 'rejected'; if (!r || r.nrc == null) { soft = true; took(c); } }       // no answer: not a refusal
        }
        this.state[g.key] = ok ? 'accepted' : why;
        return { any: ok, soft };
    }

    async _send(again) {
        const run = this.run, stop = () => run !== this.run || this.blocked || !this.enabled;
        // the engine not running (any more): nothing further goes out; tick() hands back once that is a stop
        const idle = () => !(this.rpm() > MIN_RPM), halt = () => stop() || idle();
        const startAt = this.now(), softNow = {};
        let any = false;
        const go = async (g) => { const r = await this._go(g, halt); any = any || r.any; softNow[g.key] = r.soft; };
        this.jobs++;
        try {
            for (const g of GROUPS) { if (halt()) break; await go(g); }
            // a part whose read got no answer: looked for again AFTER what is known has gone (the hold does not wait
            // for a read), for a few seconds at most, and sent if it is there now
            const look = GROUPS.filter((g) => this._wants(g));
            if (again && !halt() && look.length && (look.some((g) => (this.trouble[g.key] || 0) < SOFT_RUNS) || this.now() - this.lastProbe >= REPROBE_MS)) {
                const had = look.map((g) => (this.plan[g.key] || []).length);
                await this.probe(HOLD_PROBE_MS);
                for (let i = 0; i < look.length; i++) { if (halt()) break; if ((this.plan[look[i].key] || []).length > had[i]) await go(look[i]); }
            }
        } finally { this.jobs--; }
        // OEM, Stop all or the setting going Off came while this was sending: what it took since goes back
        if (stop()) return this._late();
        // the engine stopped under it: due again as soon as it runs (tick() hands back if it does not)
        if (idle()) { this.lastSent = startAt - HOLD_MS; return; }
        // a part with no answer (the link busy): the whole of it again in a few seconds, not at the next hold
        // (a few times in a row at most, counted per part: one that never answers does not make the hold a hammer,
        // and does not use up another part's tries); a hold with no answer at all is not the end of Max at once either
        let soft = false, quick = false;
        GROUPS.forEach((g) => {
            const t = !!softNow[g.key] || this._wants(g);
            this.trouble[g.key] = t ? (this.trouble[g.key] || 0) + 1 : 0;
            soft = soft || t;
            quick = quick || (t && this.trouble[g.key] <= SOFT_RUNS);
        });
        quick = quick && (any || again);
        // (the 15 s count from when this round began: a slow round does not push the next one past the unit's ~20 s)
        this.lastSent = startAt - (quick ? HOLD_MS - SOFT_RETRY_MS : 0);
        if (any) { this._save(); this._say('Held by the app: sent again every ' + HOLD_MS / 1000 + ' s', 'go'); }
        else if (quick) this._say('The engine unit did not answer: sending again', 'warn');
        else { this.active = false; this._say(soft ? 'The engine unit did not answer: try again in a moment' : 'The engine unit refused all of it', 'warn'); }
    }

    /** Hand these back (2F .. 00); the ones that got no answer are returned. */
    async _back(ids) {
        const owed = [];
        for (const id of ids) {
            let r = null;
            try { r = await this.link.sendToDme(0x2F, did(id).concat([0x00])); } catch (e) { this.log.error('intercooler hand back', e); }
            // no answer, or a refusal that is not "I do not have this" (busy, conditions): owed, sent again from tick()
            if (!r || (!r.ok && REFUSED.indexOf(r.nrc) < 0)) owed.push(id);
        }
        return owed;
    }

    /** A send that was stopped: what it took after the hand-back began goes back too. */
    async _late() {
        this.active = false;
        const ids = this.taken.slice();
        this.taken = [];
        if (!ids.length) return;
        this.jobs++;
        try {
            const owed = await this._back(ids);
            owed.forEach((id) => { if (this.owed.indexOf(id) < 0) this.owed.push(id); });
            if (owed.length) { this.owedAt = this.now(); this.owedTries = 0; }
        } finally { this.jobs--; }
        GROUPS.forEach((g) => { if (this.state[g.key] === 'accepted') this.state[g.key] = 'handed back'; });
    }

    /** OEM: everything this app took is handed back. Also while Max is being sent: that stops where it is. */
    async off(why) {
        this.run++;
        this.active = false; this.trouble = {};
        // (with what an earlier hand-back still owes: a second press of OEM does not forget it)
        const ids = this.taken.concat(this.owed.filter((id) => this.taken.indexOf(id) < 0));
        this.taken = []; this.owed = [];
        let owed = [];
        this.jobs++;
        try { owed = await this._back(ids); } finally { this.jobs--; }
        owed.forEach((id) => { if (this.owed.indexOf(id) < 0) this.owed.push(id); });
        this.owedAt = this.now(); this.owedTries = 0;
        GROUPS.forEach((g) => { if (this.state[g.key] === 'accepted') this.state[g.key] = 'handed back'; });
        this._say(why ? 'Handed back to the car: ' + why : 'Handed back to the car', '');
    }

    /** Stop all (kit/panic.js): hand back now, and nothing goes out until it ends. */
    panic(on) {
        this.blocked = !!on;
        if (on) this.run++;                                        // a press of Max still looking for the parts ends here, even if Stop all is off again by then
        return on && (this.active || this.taken.length) ? this.off('Stop all') : null;
    }

    /** Often (also while the app is not on screen): hold MAX, and hand back when the engine stops. A promise or null. */
    tick() {
        if (this.busy) return null;
        const now = this.now(), rpm = this.rpm();
        // its setting went Off while held (main.js hands back too, but only after the flap's own look at the car)
        if (!this.enabled && (this.active || this.taken.length)) return this.off('switched off');
        // In Sport: MAX when the car goes into a Sport mode (engine running), handed back when it leaves it
        if (this.follow && !this.blocked && now - this.modeAt >= SPORT_DELAY_MS) {
            const s = this.sport();
            if (s === true && !this.active && rpm > MIN_RPM && now - this.lastTry >= SPORT_RETRY_MS) { this.lastTry = now; return this.on(true); }
            if (s === false && this.active) return this.off('left Sport mode');
        }
        // a hand-back that got no answer: again, a few times (the unit lets a tester's command go by itself anyway)
        if (!this.active && this.owed.length && now - this.owedAt >= SOFT_RETRY_MS) {
            if (this.owedTries >= BACK_TRIES) { this.owed = []; return null; }
            const ids = this.owed.slice(), done = () => { this.jobs--; this.owedAt = this.now(); };
            this.owed = []; this.owedTries++; this.jobs++;
            return this._back(ids).then((owed) => { done(); owed.forEach((id) => { if (this.owed.indexOf(id) < 0) this.owed.push(id); }); }, () => done());
        }
        if (!this.active) return null;
        // (no engine speed for a moment is not a stop yet, but nothing is sent meanwhile)
        if (!(rpm > MIN_RPM)) return now - this.ranAt > RPM_GRACE_MS ? this.off('engine stopped') : null;
        this.ranAt = now;
        if (now - this.lastSent >= HOLD_MS) return this._send(true);
        return null;
    }

    /** While its tab shows: one read-back a call, in turn (read only). A promise or null. */
    read() {
        const now = this.now();
        if (!this.enabled || this.busy || this.reading || !this.link || !this.link.available || this.quiet() || now - this.lastRead < READ_MS / READS.length) return null;
        this.lastRead = now; this.reading = true;
        const id = READS[this.turn++ % READS.length], mine = BACK.filter((b) => b.id === id);
        // (a read with no answer keeps the last figure a while: a busy link does not make the page flicker)
        const none = (b) => { if (this.now() - (this.backAt[b.key] || 0) >= BACK_STALE_MS) this.back[b.key] = null; };
        return this.link.readDid(did(id), PROBE_MS).then((r) => {
            mine.forEach((b) => {
                const at = b.at || 0, n = b.bytes || 2;
                if (!(r && r.ok && r.data.length >= at + n)) return none(b);
                let raw = n === 1 ? r.data[at] : (r.data[at] << 8) | r.data[at + 1];
                if (b.signed && raw >= 0x8000) raw -= 0x10000;
                this.back[b.key] = raw * b.factor + (b.offset || 0); this.backAt[b.key] = this.now();
            });
        }).catch(() => { mine.forEach(none); }).then(() => { this.reading = false; });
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

module.exports = { Intercool, GROUPS, BACK, READS, HOLD_MS, MIN_RPM, RPM_GRACE_MS, SPORT_DELAY_MS, SPORT_RETRY_MS, SOFT_RETRY_MS, SOFT_RUNS, HOLD_PROBE_MS, PRESS_PROBE_MS };
