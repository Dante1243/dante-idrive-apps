'use strict';
/**
 * link.js - Cooling's one link to the engine unit (kit/diag.js, the head unit's own diagnostic transport): the
 * readings (22, read only) and the Intercooler's tester controls (2F) share it, ONE request out at a time (the
 * transport turns a second one away while one is out).
 *
 *   const link = new Link(signals, log);
 *   link.open()                       opened only when wanted: with the Intercooler's setting On, or the screen shown
 *                                     (every app with the link open is woken by every other app's replies, so an
 *                                     app that asks nothing leaves it shut). A promise; a second call joins the first.
 *                                     One that failed (the service not up yet) is tried again by the next call
 *   link.again(now)                   call now and then while the link is wanted: a failed opening is tried again, a
 *                                     minute apart and a few times only
 *   link.available                    the transport is up
 *   link.onAvailable(fn)              fn(on) when it comes or goes
 *   link.readDid([hi, lo], ms)        -> { ok, data } | { ok: false, nrc, reason }      (nrc null: no answer)
 *   link.sendToDme(0x2F, bytes, ms)   -> { ok, sid, data } | { ok: false, nrc, reason }; throws only what the
 *                                     transport throws (its callers take that for no answer)
 *
 * A busy transport is asked again once for a read and twice for a command (kit/diag.js would wait 1 + 2 + 3 + 4 s:
 * too long for a hold that has to come round inside the unit's ~20 s).
 */
const { Diag, hex, NRC, replyTo } = require('./kit/diag');

const DME = 0x12;
const READ = { maxRetries: 1 }, SEND = { maxRetries: 2 };
const AGAIN_MS = 60000, AGAIN_N = 5;
const noop = () => {};

class Link {
    constructor(signals, log) {
        this.signals = signals; this.log = log;
        this.diag = null; this.available = false;
        this._on = []; this._opening = null; this._last = Promise.resolve();
        this._failed = false; this._againAt = null; this._agains = 0;
    }

    onAvailable(fn) { this._on.push(fn); }

    open() {
        if (!this._opening) {
            this._opening = this._open().then(() => { this._failed = false; }, (e) => {
                this.log.warn('cooling: link: ' + (e && e.message || e));
                this._failed = true; this._againAt = null; this._opening = null;
            });
        }
        return this._opening;
    }

    again(now) {
        if (!this._failed || this._opening || this._agains >= AGAIN_N) return null;
        if (this._againAt === null) { this._againAt = now + AGAIN_MS; return null; }
        if (now < this._againAt) return null;
        this._agains++;
        return this.open();
    }

    async _open() {
        const diag = new Diag(this.signals, this.log);
        diag.quiet = true; diag.busyLog = false;       // it polls: not every request in the log
        await diag.init();                             // (it does not throw: what went wrong is in diag.error)
        if (diag.error) throw new Error(diag.error);
        this.diag = diag; this._agains = 0;
        const say = (on) => {
            if (this.available === !!on) return;
            this.available = !!on;
            this._on.forEach((fn) => { try { fn(this.available); } catch (e) { this.log.error('cooling: link', e); } });
        };
        diag.on('available', say);
        say(diag.available);
    }

    /** One request at a time: fn runs when the one before it has ended, however it ended. */
    _one(fn) {
        const run = this._last.then(fn);
        this._last = run.then(noop, noop);
        return run;
    }

    readDid(did, timeoutMs) {
        if (!this.available) return Promise.resolve({ ok: false, nrc: null, reason: 'no diagnostic link' });
        return this._one(() => this.diag.physical(DME, 0x22, did, timeoutMs || 1500, replyTo(0x22, did), READ)).then((reply) => {
            if (!reply || !reply.length) return { ok: false, nrc: null, reason: 'timeout' };
            if (reply[0] === 0x7F) return { ok: false, nrc: reply[2], reason: NRC[reply[2]] || ('NRC ' + hex(reply[2])) };
            if (reply[0] === 0x62) return { ok: true, data: reply.slice(3) };
            return { ok: false, nrc: null, reason: 'unexpected ' + hex(reply[0]) };
        }, (e) => ({ ok: false, nrc: null, reason: String(e && e.message || e) }));
    }

    sendToDme(sid, data, timeoutMs) {
        if (!this.available) return Promise.resolve({ ok: false, reason: 'no diagnostic link' });
        this.log.info('UDS -> DME ' + hex(sid) + ' ' + (data || []).map((x) => hex(x)).join(' '));
        return this._one(() => this.diag.physical(DME, sid, data, timeoutMs || 3000, replyTo(sid, data), SEND)).then((reply) => {
            if (!reply || !reply.length) return { ok: false, reason: 'timeout' };
            if (reply[0] === 0x7F) return { ok: false, nrc: reply[2], reason: NRC[reply[2]] || ('NRC ' + hex(reply[2])) };
            return { ok: true, sid: reply[0], data: reply.slice(1) };
        });
    }
}

module.exports = { Link, DME };
