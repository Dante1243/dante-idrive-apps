'use strict';
/*
 * watch.js - the fills the car sees by itself, with the app's screen open or closed (app.json
 * "autostart": the app runs from the head unit's start, main.js background()).
 *
 * It listens to the cluster's gauge (KombiIF statusRangeTankStatus: the tank's litres and the
 * odometer, sent when they change) and asks the car nothing. It keeps one figure, the mark: the
 * litres in the tank that are accounted for, by a fill booked or by one waiting to be booked.
 *   - the gauge going down is driving: the mark follows it, once the gauge has said so for DOWN_MS
 *     (a short low reading, as a cluster may send while it wakes up, is not a level)
 *   - fuel the app books itself (at the pump, measured, by hand) is added to the mark there and then.
 *     With the ignition off the gauge still shows the level from before: the mark is ahead of it
 *     until the gauge shows it, and its rise then is that fuel, not a fill of its own
 *   - the gauge RISE_L or more over the mark, and staying there for SETTLE_MS, is a fill nobody
 *     booked: it is kept with its time, its odometer and the level before and after, until the owner
 *     says what went in (the app cannot tell 98 from E85). Fills are kept in order: several can wait
 *
 *   const w = new FillWatch(saved, log);     saved = what toJSON() gave
 *   w.feed(litres, km, now)                  every gauge reading
 *   w.tick(now)                              once a second: a rise that has stayed becomes a fill
 *   w.first()                                the oldest fill not booked: { at, km, v0, v1, ... } or null
 *   w.rising()                               litres the gauge is up that are not taken for a fill yet, or 0
 *   w.level()                                the mark while it is ahead of the gauge (the tank's litres), or null
 *   w.over(litres, km, now)                  litres is more than the oldest fill can have been: another fill's figure?
 *   w.take(litres)                           that many litres of the oldest fill booked -> { at, km, vAfter, v1, exact, part, over }
 *   w.drop()                                 it was no fill
 *   w.restore(entry)                         a booking made from a seen fill taken back (Undo)
 *   w.booked(litres)                         litres the app booked another way (at the pump, measured, by hand)
 *   w.unbook(entry)                          such a booking taken back (Undo)
 *   w.reset(now) -> was                      the content was set by hand: what waited is cleared
 *   w.back(was)                              that taken back (Undo)
 *   w.held = true                            a fill is being made in the app: the gauge's rise is that fill's
 *   w.changed                                something to save
 *
 * It never changes the tank's content. A fill missed would leave the content wrong without a word,
 * where a rise that was none costs one tap, so what may be none is kept and marked:
 *   doubt   the gauge is back about where it stood before it fell further than the engine can have
 *           burnt (a sender reading low for a while). Up past that level: two fills, the way back
 *           (doubt) and what is on top of it
 *   rest    the gauge over what the app booked: the other fuel of that stop, or the gauge and the pump
 *           not agreeing
 *   set     the first rise at the stop where the content was set by hand: fuel pumped with the ignition
 *           off was in the tank, and so in that figure, before the gauge showed it
 * What it lets go by itself: a rise that is gone again, for half a minute, sooner than the engine can
 * have burnt it (the car parked on a slope); the oldest fill once more than MAX_SEEN wait (counted, and
 * said on the page); and a difference between the gauge and the litres booked that is under RISE_L or
 * a REST_PART of those litres, at a stop where the app booked fuel or of a seen fill booked with the
 * pump's figure: a gauge and a pump do not agree to the litre. (So a second fuel that small, at such a
 * stop, is not asked about.)
 */
const RISE_L = 3;                    // the gauge this much over the mark: a fill
const SETTLE_MS = 30000;             // once it has stayed up this long
const DOWN_MS = 10000;               // the gauge lower for this long: the level
const MORE_MS = 2 * 60000;           // the gauge climbing on this soon after a fill was seen: the same fill
const BACK_L = 1.5;                  // within this of a level: the same level (1 l steps, slosh)
const KM_HI = 0.6, KM_LO = 0.04;     // l/km: more, and less, than a petrol car burns over a stretch
const KM_EST = 0.08;                 // l/km: about what it burns
const FELL_KM = 50;                  // a reading that fell is waited for this far
const AHEAD_KM = 30;                 // fuel the app booked that the gauge never showed: given up this far on
const AHEAD_TICKS = 900;             // (with no odometer: after this many seconds of running with the gauge sending)
const NEAR_KM = 2;                   // this near a fill: still at that stop
const AWAY_MS = 30 * 60000;          // (with no odometer: this long after a fill, the car has left that stop)
const SET_MS = 12 * 3600000;         // (with no odometer: a content set by hand counts for its stop this long)
const REST_PART = 0.1;               // a gauge and a pump differ by up to this part of a fill
const MAX_SEEN = 12;                 // fills waiting; more, and the oldest is lost (counted)
const KEEP = 120;                    // (as many as a file may hold: Undo can put fills back on top of MAX_SEEN)

const isNum = (x) => typeof x === 'number' && isFinite(x);
const round1 = (x) => Math.round(x * 10) / 10;

class FillWatch {
    constructor(saved, log) {
        const s = saved && typeof saved === 'object' ? saved : {};
        this.log = log || { info() {}, warn() {} };
        this.mark = isNum(s.mark) && s.mark >= 0 ? s.mark : null;      // the litres accounted for
        this.markKm = isNum(s.markKm) ? s.markKm : null;                // the odometer when the gauge last set it
        this.own = !!s.own && this.mark !== null;                       // the mark was last moved by a booking of the app's
        this.ownKm = this.own && isNum(s.ownKm) ? s.ownKm : null;       // (the odometer there)
        this.ownL = this.own && isNum(s.ownL) && s.ownL > 0 ? s.ownL : 0;   // (the litres it booked there)
        this.seen = (Array.isArray(s.seen) ? s.seen : []).filter((e) => e && typeof e === 'object' && isNum(e.v0) && isNum(e.v1) && e.v1 > e.v0 && isNum(e.at)).slice(0, KEEP);
        this.seen.forEach((e) => { if (!isNum(e.km)) e.km = null; });
        // { km, n, fed }: the mark is ahead of the gauge (fuel booked that it has not shown), since that
        // odometer; n: seconds of running since the gauge first sent again (fed), for a car with no odometer
        const a = this.mark !== null && s.ahead && typeof s.ahead === 'object' ? s.ahead : null;
        this.ahead = a ? { km: isNum(a.km) ? a.km : null, n: isNum(a.n) && a.n > 0 ? Math.floor(a.n) : 0, fed: !!a.fed } : null;
        this.pre = this.mark === null && isNum(s.pre) && s.pre > 0 ? s.pre : 0;     // litres booked before the gauge ever said anything
        this.fell = s.fell && isNum(s.fell.from) && isNum(s.fell.km) ? { from: s.fell.from, km: s.fell.km } : null;
        // { km, at }: the content was set by hand there and then
        this.set = s.set && typeof s.set === 'object' ? { km: isNum(s.set.km) ? s.set.km : null, at: isNum(s.set.at) ? s.set.at : null } : null;
        this.lost = isNum(s.lost) && s.lost > 0 ? Math.floor(s.lost) : 0;           // fills lost because too many were waiting
        this.g = null;                // the gauge's last reading { v, km, at }
        this.up = null;               // { since }: a rise waiting to settle
        this.dn = null;               // { since }: a lower reading waiting to settle
        this.low = null;              // { since }: the newest fill's rise gone again, waiting to settle
        this.held = false;
        this.changed = false;
    }

    toJSON() {
        return { mark: this.mark, markKm: this.markKm, own: this.own, ownKm: this.ownKm, ownL: this.ownL, seen: this.seen, ahead: this.ahead, pre: this.pre, fell: this.fell, set: this.set, lost: this.lost };
    }

    first() { return this.seen.length ? this.seen[0] : null; }

    /** The litres the gauge is over the mark by, when that is a fill's worth not taken for one yet (it has to stay up). */
    rising() {
        const g = this.g;
        if (!g || this.mark === null || this.held || this.ahead) return 0;
        const d = g.v - this.mark;
        return d >= this._fill(g) ? d : 0;
    }

    /** Has the app booked fuel at this stop (the mark is its booking, and the car has not left)? */
    _here(g) { return this.own && (!isNum(this.ownKm) || !isNum(g.km) || Math.abs(g.km - this.ownKm) <= NEAR_KM); }

    /** The litres the gauge has to be over the mark by for a fill: more over a booking of the app's at this stop. */
    _fill(g) { return this._here(g) ? Math.max(RISE_L, REST_PART * this.ownL) : RISE_L; }

    /** The tank's litres by the mark, while the gauge has not shown what the app booked; else null (go by the car). */
    level() { return this.ahead && this.mark !== null ? this.mark : null; }

    feed(v, km, now) {
        if (!isNum(v) || !(v > 0)) return;            // (0 is what a cluster says before it has read its sender)
        this.g = { v, km: isNum(km) ? km : this.g ? this.g.km : null, at: now };
        if (this.ahead && !this.ahead.fed) { this.ahead.fed = true; this.changed = true; }
        this._judge(now);
    }

    tick(now) {
        const a = this.ahead, g = this.g;
        // (no odometer to go by: the running time with the gauge sending is counted instead, see _shown)
        if (a && a.fed && g && !(isNum(a.km) && isNum(g.km))) { a.n++; if (a.n % 60 === 0) this.changed = true; }
        this._judge(now);
    }

    _judge(now) {
        const g = this.g;
        if (!g) return;
        if (this.mark === null) {
            // the first reading there ever was: the level so far (fuel booked before it is still to show)
            this.mark = g.v + this.pre; this.markKm = g.km;
            if (this.pre > 0) { this.ahead = { km: g.km, n: 0, fed: true }; this.own = true; this.ownKm = g.km; this.ownL = this.pre; }
            this.pre = 0; this.changed = true;
            return;
        }
        // a content set by hand counts for the stop it was set at
        const s = this.set;
        if (s && (isNum(s.km) && isNum(g.km) ? Math.abs(g.km - s.km) > NEAR_KM : isNum(s.at) && (now < s.at || now - s.at > SET_MS))) { this.set = null; this.changed = true; }
        if (this.own && !isNum(this.ownKm) && isNum(g.km)) { this.ownKm = g.km; this.changed = true; }
        if (this.ahead && !this._shown(g)) { this.up = null; this.low = null; this.dn = null; return; }
        // the car has left the stop where the app booked: what the gauge shows over the booking, short of a
        // fill, was the gauge and the pump not agreeing. The gauge is the level again
        if (this.own && !this._here(g)) {
            const over = g.v - this.mark;
            if (over > 0 && over < Math.max(RISE_L, REST_PART * this.ownL)) this._mark(g);
        }
        const d = g.v - this.mark;
        if (d <= 0) {
            this.up = null;
            if (d < 0) {
                if (!this.dn || now < this.dn.since) this.dn = { since: now };
                if (now - this.dn.since >= DOWN_MS) {
                    this.dn = null;
                    // further down than the engine can have burnt since the mark: remembered, so that its coming
                    // back is marked as doubtful
                    const km = isNum(g.km) && isNum(this.markKm) ? g.km - this.markKm : null;
                    const stale = this.fell && isNum(g.km) && g.km - this.fell.km > FELL_KM;
                    if (!this.own && -d >= RISE_L && km !== null && km >= 0 && -d > BACK_L + KM_HI * km && (!this.fell || stale)) {
                        this.fell = { from: this.mark, km: this.markKm };
                        this.log.info('fills: the gauge fell from ' + this.mark + ' to ' + g.v + ' l in ' + km + ' km');
                    }
                    this._mark(g);
                }
            } else this.dn = null;
            this._gone(now);
            return;
        }
        this.dn = null; this.low = null;
        const last = this.seen[this.seen.length - 1];
        if (d < this._fill(g)) {
            this.up = null;
            // the same fill, still climbing (else: left alone, the mark stays the lowest)
            if (!this.held && this._more(last, now)) { last.v1 = g.v; last.till = now; this._mark(g); }
            return;
        }
        if (this.held) { this.up = null; return; }
        if (!this.up || now < this.up.since) this.up = { since: now };
        if (now - this.up.since < SETTLE_MS) return;
        // a rise that has stayed: a fill nobody booked
        const since = this.up.since;
        this.up = null;
        const f = this.fell, kmF = f && isNum(g.km) ? g.km - f.km : null, fOk = kmF !== null && kmF >= 0 && kmF <= FELL_KM;
        if (this._more(last, since)) { last.v1 = g.v; last.till = now; }
        // (back up to a fill that is waiting, after a fall the engine cannot have made: the same fuel, not more)
        else if (last && fOk && f.from === last.v1 && g.v <= last.v1 + BACK_L && this._back(g)) this.log.info('fills: the gauge is back at ' + g.v + ' l');
        else {
            const ev = (v0, v1) => ({ at: since, km: g.km, v0, v1, till: now });
            // about where the tank would stand, had the gauge not fallen
            const base = fOk ? Math.max(this.mark, round1(f.from - KM_EST * kmF)) : null;
            if (fOk && g.v - base >= RISE_L && base - this.mark >= RISE_L) {
                // up past where it stood before it fell: the way back (may be no fuel at all; a waiting fill it
                // fell from is that fuel already), and a fill on top of it
                if (!(last && f.from === last.v1)) this._add(Object.assign(ev(this.mark, base), { doubt: true }));
                this._add(ev(base, g.v));
            } else {
                const e = ev(this.mark, g.v);
                if (fOk && f.from - g.v <= BACK_L + KM_HI * kmF && g.v - base < RISE_L) e.doubt = true;
                this._add(e);
            }
            if (this.set) { this.set = null; this.changed = true; }
        }
        this.fell = null;
        this._mark(g);
    }

    /** A fill nobody booked, kept. */
    _add(e) {
        // (from what the app booked: the other fuel of that stop, or the gauge and the pump not agreeing)
        if (this.own && e.v0 === this.mark) e.rest = true;
        // (at the stop where the content was set by hand: in the tank, and in that figure, already?)
        if (this.set) e.set = true;
        this.seen.push(e);
        if (this.seen.length > MAX_SEEN) { this.seen.shift(); this.lost++; }
        this.log.info('fills: the car saw ' + (e.v1 - e.v0).toFixed(1) + ' l go in (' + e.v0.toFixed(1) + ' to ' + e.v1 + ' l)' +
            (e.doubt ? ', back where the gauge stood before it fell: may be no fill' : '') + (e.rest ? ', over what was booked there' : '') + (e.set ? ', where the content was set by hand' : ''));
        this.changed = true;
    }

    /** Is the newest fill seen the one the gauge is still climbing with (at: when the further rise began)? */
    _more(last, at) {
        if (!last || last.part || last.v1 !== this.mark) return false;
        const till = isNum(last.till) ? last.till : last.at;
        return at >= last.at && at - till <= MORE_MS;
    }

    /**
     * The mark is ahead of the gauge: does the gauge show that fuel now (to what the car can have burnt
     * since), or has the car gone AHEAD_KM without it ever showing (the gauge is then the level)? With no
     * odometer: AHEAD_TICKS seconds of running since the gauge first sent again.
     */
    _shown(g) {
        const a = this.ahead;
        if (!isNum(a.km) && isNum(g.km)) { a.km = g.km; this.changed = true; }
        const known = isNum(a.km) && isNum(g.km), km = known ? Math.abs(g.km - a.km) : 0;
        if (g.v - this.mark >= -(BACK_L + KM_HI * km)) {
            this.log.info('fills: the gauge shows the fuel booked in the app (' + g.v + ' l)');
            this.ahead = null; this.changed = true;
            return true;
        }
        if (known ? km < AHEAD_KM : !(a.n >= AHEAD_TICKS)) return false;
        this.log.info('fills: ' + (this.mark - g.v).toFixed(1) + ' l booked in the app never showed on the gauge (' + g.v + ' l)');
        this.ahead = null;
        this._mark(g);
        return true;
    }

    /** Is the gauge back about where it stood before it fell, less what the car can have burnt since? */
    _back(g) {
        const f = this.fell;
        if (!f || !isNum(g.km)) return false;
        const km = g.km - f.km, less = f.from - g.v;
        if (km < 0 || km > FELL_KM) return false;
        return less >= Math.max(-1, KM_LO * km - BACK_L) && less <= BACK_L + KM_HI * km;
    }

    /**
     * The newest fill seen, when its rise is gone again sooner than it can have been burnt, and has stayed
     * gone for SETTLE_MS (one low reading is not it): it was none.
     */
    _gone(now) {
        const e = this.seen[this.seen.length - 1], g = this.g;
        const km = e && !e.part && isNum(e.km) && isNum(g.km) ? g.km - e.km : null;
        if (km === null || km < 0 || g.v > e.v0 + BACK_L || km > Math.max(1, (e.v1 - e.v0 - BACK_L) / KM_HI)) { this.low = null; return; }
        if (!this.low || now < this.low.since) this.low = { since: now };
        if (now - this.low.since < SETTLE_MS) return;
        this.low = null;
        this.seen.pop();
        this.fell = null;               // (that fall was this rise going away)
        this.log.info('fills: the ' + (e.v1 - e.v0).toFixed(1) + ' l seen at ' + e.km + ' km are gone again after ' + km + ' km: no fill');
        this.changed = true;
    }

    /** The mark set by the gauge. */
    _mark(g) {
        if (this.mark !== g.v || this.markKm !== g.km || this.own) this.changed = true;
        this.mark = g.v; this.markKm = g.km; this.own = false; this.ownKm = null; this.ownL = 0;
    }

    /**
     * Is litres more than the oldest waiting fill can have been (a gauge and a pump differ by a REST_PART),
     * the car having left that stop since: the figure of another fill? (km, now: the odometer and the time now)
     */
    over(litres, km, now) {
        const e = this.seen[0];
        if (!e || !(litres > 0)) return false;
        const rise = e.v1 - e.v0;
        if (litres <= rise + Math.max(RISE_L, REST_PART * rise) + 0.05) return false;
        return isNum(e.km) && isNum(km) ? Math.abs(km - e.km) > NEAR_KM : isNum(now) && Math.abs(now - e.at) > AWAY_MS;
    }

    /**
     * litres of the oldest fill booked (the pump's figure, or one fuel's share of the stop): where the tank
     * stood after them, and the fill's own time and odometer. What is left of it stays, for the other
     * fuel of the same stop, when it is RISE_L and a REST_PART of the litres booked or more; less is the
     * gauge and the pump not agreeing, and it is done (over: those litres, for the app to say so).
     * part: it was the rest of a fill already (for restore).
     */
    take(litres) {
        const e = this.seen[0];
        if (!e || !(litres > 0)) return null;
        const left = e.v1 - e.v0 - litres, was = !!e.part;
        const out = { at: e.at, km: e.km, vAfter: e.v0 + litres, v1: e.v1, exact: !was && Math.abs(left) < 0.05, part: was, over: 0 };
        this.changed = true;
        if (left >= Math.max(RISE_L, REST_PART * litres)) { e.v0 += litres; e.part = true; return out; }
        this.seen.shift();
        if (left > 0.05) out.over = left;
        // The car still at that stop, the gauge where this fill left it: the mark is what was booked.
        // More by the pump than the gauge shows so far: it may yet climb to it, and that is this fill.
        // Less: the gauge and the pump not agreeing; fuel booked by hand next adds to what was booked
        const g = this.g;
        if ((left < -BACK_L || left > 0.05) && !this.seen.length && g && !this.ahead && this.mark === e.v1 && (!isNum(g.km) || !isNum(e.km) || Math.abs(g.km - e.km) <= NEAR_KM)) {
            this.mark = e.v0 + litres; this.own = true; this.ownKm = g.km; this.ownL = litres;
            if (left < 0) this.ahead = { km: g.km, n: 0, fed: false };
        }
        return out;
    }

    drop() { if (this.seen.length) { this.seen.shift(); this.changed = true; } }

    /** Undo of a booking made from a seen fill (its log entry: at, km, litres, vAfter, sv1, spart): it waits again. */
    restore(x) {
        if (!x || !isNum(x.vAfter) || !(x.litres > 0)) return;
        const v0 = x.vAfter - x.litres, e = this.seen[0];
        let v1 = isNum(x.sv1) && x.sv1 > v0 ? x.sv1 : x.vAfter;
        // (the mark was this booking's: it is the gauge's again, where the fill left it)
        if (this.own && this.mark !== null && Math.abs(this.mark - x.vAfter) < 0.06) { this.mark = v1; this.ahead = null; this.own = false; this.ownKm = null; this.ownL = 0; }
        const next = !!e && Math.abs(e.v0 - x.vAfter) < 0.06;       // what waits begins where this booking ended
        if (next && e.at === x.at) {
            // the rest of that same fill: one fill again
            e.v0 = v0;
            if (x.spart) e.part = true; else delete e.part;
        } else {
            if (next) v1 = x.vAfter;                                // (the litres above it are waiting already)
            const n = { at: isNum(x.at) ? x.at : Date.now(), km: isNum(x.km) ? x.km : null, v0, v1 };
            if (x.spart) n.part = true;
            if (n.v1 > n.v0) this.seen.unshift(n);
        }
        this.changed = true;
    }

    /**
     * The app booked litres itself (a pour of the guided fill at the pump, a measured fill, the pump's
     * litres by hand): they are in the tank and accounted for. Where the gauge does not show them yet,
     * the mark is ahead of it until it does; what the gauge shows beyond them is a fill to book.
     */
    booked(litres) {
        if (!(litres > 0)) return;
        this.changed = true; this.up = null;
        if (this.mark === null) { this.pre += litres; return; }
        const g = this.g;
        this.mark += litres; this.ownL = (this.own ? this.ownL : 0) + litres; this.own = true; this.ownKm = g ? g.km : null;
        if (g && g.v >= this.mark - BACK_L) this.ahead = null;
        else if (!this.ahead) this.ahead = { km: g ? g.km : null, n: 0, fed: false };
    }

    /**
     * Undo of such a booking (its log entry). Not on the gauge yet: it is no longer expected there. Shown
     * by the gauge: the fuel is in the tank, so it is a fill to book again.
     */
    unbook(x) {
        if (!x || !(x.litres > 0)) return;
        this.changed = true; this.up = null;
        if (this.mark === null) { this.pre = Math.max(0, this.pre - x.litres); return; }
        if (this.ahead) {
            this.mark = Math.max(0, this.mark - x.litres); this.ownL = Math.max(0, this.ownL - x.litres);
            if (!this.g || this.g.v >= this.mark - BACK_L) this.ahead = null;
            return;
        }
        if (isNum(x.vAfter) && x.vAfter - x.litres >= 0) this.seen.unshift({ at: isNum(x.at) ? x.at : Date.now(), km: isNum(x.km) ? x.km : null, v0: x.vAfter - x.litres, v1: x.vAfter });
    }

    /**
     * The tank's content was set by hand, for the tank as it is now: what waited is cleared, a rise not
     * yet taken for a fill included. Fuel the app booked that the gauge has not shown is in that figure
     * too: the mark stays ahead. Fuel pumped with the ignition off that nobody booked is in the tank,
     * and so in that figure, but the gauge has yet to show it: the next rise at this stop is still asked
     * about (it may as well be a fill made after this), marked as set. -> the fills that were waiting,
     * for back() (Undo).
     */
    reset(now) {
        const was = this.seen.slice(), g = this.g, free = g && this.mark !== null && !this.ahead;
        if (free && g.v - this.mark >= RISE_L) was.push({ at: this.up ? this.up.since : g.at, km: g.km, v0: this.mark, v1: g.v });
        this.seen = []; this.lost = 0; this.fell = null; this.up = null; this.low = null; this.dn = null;
        if (free && g.v > this.mark) this._mark(g);
        this.set = { km: g ? g.km : null, at: isNum(now) ? now : null };
        this.changed = true;
        return was;
    }

    /** Undo of that: the fills wait again. */
    back(was) {
        this.set = null; this.changed = true;
        if (!Array.isArray(was)) return;
        this.seen = was.filter((e) => e && isNum(e.v0) && isNum(e.v1) && e.v1 > e.v0 && isNum(e.at)).concat(this.seen).slice(0, KEEP);
    }
}

module.exports = { FillWatch, RISE_L, SETTLE_MS, DOWN_MS, MORE_MS, BACK_L, AHEAD_KM, AHEAD_TICKS, NEAR_KM, MAX_SEEN };
