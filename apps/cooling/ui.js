'use strict';
/**
 * ui.js - Cooling's two pages, a PURE draw(cv, G, t, v, act): the same on the car (main.js) and in the PC preview.
 *
 *   v.pages / v.page     the tabs and the one shown: 'Cooling', 'Intercooler'
 *   v.badges             the frame's badges (DEMO, MAX)
 *   v.cool               the Cooling page: { d: { rpm, coolant, torque, ambient }, x: the engine unit's readings
 *                        (readings.js), f: Fahrenheit, m: a steady clock in ms (what turns the fan and the pumps),
 *                        heat: kW into coolant and oil or null, hist: { ver, rows: [[ms, coolant, radiator out]] } }
 *   v.intercool          the Intercooler page: intercool.js view(), with off, f and m as above, back = what the car says
 *                        ({ flapDeg, pumpPct, pumpSpeed, pumpAmp, fanPct, chargeC, intakeC, coolantC, outsideC }) and
 *                        hist: { ver, rows: [[ms, charge air, Max held]] }
 *   act                  { icMax, icOem, icSport }: the Intercooler's buttons
 *
 * The Cooling page is Warm-Up's Cooling tab as it was (this app took it over): the air path from the side (flaps,
 * radiator, fan), the charge air side, and on the right what the car is doing, the two electric pumps and the
 * coolant's trend. The Intercooler page is laid out the same way: the parts Max drives, the charge air and its trend, the buttons.
 *
 * Written to cost little a frame (the head unit's processor is a small one, and a page is drawn 60 times a second
 * while something on it turns): what does not change between frames is worked out once and kept - the trend's
 * points until a new one is taken, each text until its figure changes.
 */
const Cooling = require('./cooling');

const W = 1600, H = 520;
const GO = '#2fd27a';
const LABEL = { font: 'bold', spacing: 0.3 }, BOLD = { font: 'bold' }, RIGHT = { align: 'right' }, RIGHT_BOLD = { align: 'right', font: 'bold' };
const CENTER_BOLD = { align: 'center', font: 'bold' }, CENTER_LABEL = { align: 'center', font: 'bold', spacing: 0.3 };
const isNum = (v) => typeof v === 'number' && isFinite(v);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const shortTime = (s) => (s >= 90 ? '~' + Math.round(s / 60) + ' min' : '~' + Math.max(5, Math.round(s / 5) * 5) + ' s');
const kw = (v) => (isNum(v) ? v.toFixed(v < 10 ? 1 : 0) + ' kW' : '-- kW');
const first = (a, b, c) => (isNum(a) ? a : isNum(b) ? b : isNum(c) ? c : null);

function draw(cv, G, t, v, act) {
    cv.clear(t.bg);
    const pages = v.pages || ['Cooling'], page = pages.indexOf(v.page) >= 0 ? v.page : pages[0];
    if (page === 'Intercooler') {
        drawIntercool(cv, G, t, v.intercool || {}, act || {});
    } else drawCooling(cv, G, t, v.cool || {});
    G.frame(cv, t, pages, pages.indexOf(page), v.badges || []);
    return cv;
}

/* ------------------------------------------------------------------ Cooling -- */

/** A grille flap from the side: slats on end shut, lying flat open. */
function slats(cv, x, y, h, open, c) {
    const n = 5, pitch = h / n, a = (open === null ? 0 : open / 100) * Math.PI / 2, len = pitch * 0.96;
    const dx = Math.sin(a) * len / 2, dy = Math.cos(a) * len / 2;
    for (let i = 0; i < n; i++) {
        const cy = y + pitch * (i + 0.5);
        cv.line(x - dx, cy - dy, x + dx, cy + dy, 7, c);
    }
}
/** Air on its way in: more and brighter streaks the more gets through. */
function airIn(cv, G, t, m, x0, x1, y, h, share) {
    if (!(share > 0.03)) return;
    const n = 3, ph = (m / 900) % 1, c = G.withAlpha(t.cold, 0.25 + 0.6 * share);
    for (let i = 0; i < n; i++) {
        const yy = y + h * (i + 0.5) / n, off = ((ph + i / n) % 1) * (x1 - x0 - 50);
        cv.line(x0 + off, yy, x0 + off + 50, yy, 3, c);
    }
}
/** An electric coolant pump, r px: the housing with its outlet, the impeller at turn degrees. */
function pumpFace(cv, G, cx, cy, r, col, on, turn) {
    const body = G.withAlpha(col, on ? 0.9 : 0.6), blade = G.withAlpha(col, on ? 0.75 : 0.4);
    cv.fillRect(cx, cy - r, r + 12, 12, body);                         // the outlet, off the top of the housing
    cv.arc(cx, cy, r - 5, r, 0, 360, body);
    for (let i = 0; i < 5; i++) { const a = turn + i * 72; cv.arc(cx, cy, 7, r - 8, a, a + 30, blade); }
    cv.circle(cx, cy, 6, col);
}
/** The radiator's fan, r px, its blades at turn degrees. */
function fanFace(cv, G, cx, cy, r, col, on, turn) {
    const blade = G.withAlpha(col, on ? 0.75 : 0.45);
    cv.arc(cx, cy, r - 4, r, 0, 360, on ? col : G.withAlpha(col, 0.7));
    for (let i = 0; i < 7; i++) { const a = turn + i * 360 / 7; cv.arc(cx, cy, 9, r - 8, a, a + 26, blade); }
    cv.circle(cx, cy, 8, col);
}
/** A pump with its figures: how hard it is driven, its temperature and current, how long it runs on. */
function pumpTile(cv, G, t, c, x, y, name, fault, drive, temp, amp, after, run) {
    const w = 294, h = 86, on = !fault && isNum(drive) && drive > 5, col = fault ? t.crit : on ? GO : t.dim;
    cv.roundRect(x, y, w, h, 10, G.withAlpha(t.text, 0.05));
    pumpFace(cv, G, x + 44, y + 46, 27, col, on, on ? (c.m / 1000) * (0.5 + drive / 100 * 3) * 360 : 15);
    cv.text(name, x + 88, y + 28, 20, t.dim, LABEL);
    const val = fault || (!isNum(drive) ? '--' : on ? Math.round(drive) + ' %' : 'off');
    cv.text(val, x + 88, y + 62, 30, fault ? t.crit : on ? GO : isNum(drive) ? t.text : t.dim, BOLD);
    const side = (isNum(temp) ? c.deg(temp) : '') + (isNum(temp) && isNum(amp) && (on || amp >= 0.3) ? '  ' : '') + (isNum(amp) && (on || amp >= 0.3) ? amp.toFixed(1) + ' A' : '');
    if (side) cv.text(side, x + w - 12, y + 60, 20, t.dim, RIGHT);
    if (isNum(after) && after > 0 && (run || on)) cv.text((run ? 'will run on ' : 'runs on ') + shortTime(after), x + w - 12, y + 80, 17, t.dim, RIGHT);
}

// the trend's points, kept until a new one is taken or the graph changes size (not worked out 60 times a second)
let trendKey = '', trendPts = [[], []];
function trend(hist, gx, gy, gw, gh, now0) {
    const rows = (hist && hist.rows) || [], key = (hist ? hist.ver : -1) + '|' + rows.length + '|' + gx + '|' + gy + '|' + gw + '|' + gh;
    if (key === trendKey) return trendPts;
    const span = clamp(rows.length ? now0 - rows[0][0] : 0, 300000, 1200000);
    const out = [[], []];
    for (let s = 0; s < 2; s++) {
        for (let i = 0; i < rows.length; i++) {
            const h = rows[i], val = h[s + 1];
            if (!isNum(val)) continue;
            const px = gx + gw - ((now0 - h[0]) / span) * gw;
            if (px >= gx) out[s].push([px, gy + gh - clamp((val - 20) / 110, 0, 1) * gh]);
        }
    }
    trendKey = key; trendPts = out;
    return out;
}

function drawCooling(cv, G, t, c) {
    const room = G.pageBottom(cv) - G.BOTTOM, half = Math.round(room / 2);
    const d = c.d || {}, x = c.x || {}, F = !!c.f, unit = F ? '\u00B0F' : '\u00B0C';
    const T = (v) => (F ? v * 9 / 5 + 32 : v);
    const deg = c.deg = (v) => (isNum(v) ? Math.round(T(v)) + unit : '--');
    const pct = (v) => (isNum(v) ? Math.round(v) + ' %' : '--');
    const run = isNum(d.rpm) && d.rpm > 300;
    const open = Cooling.flapOpen(x.flap), eff = Cooling.effort(x), fanOn = isNum(x.fan) && x.fan > 1;

    // the air path from the side: flaps, radiator, fan
    G.panel(cv, t, 24, G.TOP, 880, 225 + half, 'Air through the front');
    const y0 = G.TOP + 62, hh = 118 + half, share = open === null ? 0 : open / 100;
    const fc = open === null ? t.dim : open > 5 ? GO : t.text;
    airIn(cv, G, t, c.m, 48, 150, y0, hh / 2 - 6, share);
    airIn(cv, G, t, c.m, 48, 150, y0 + hh / 2 + 6, hh / 2 - 6, share);
    slats(cv, 180, y0, hh / 2 - 6, open, fc);
    slats(cv, 180, y0 + hh / 2 + 6, hh / 2 - 6, open, fc);
    cv.text('Upper flap', 212, y0 + 24, 22, t.dim, LABEL);
    cv.text('Lower flap', 212, y0 + hh / 2 + 30, 22, t.dim, LABEL);
    const flapWord = open === null ? '--' : open < 3 ? 'Shut' : open > 97 ? 'Open' : Math.round(open) + ' % open';
    const flapTxt = (st) => (open !== null && isNum(st) && st > 0 ? flapWord + '  (status ' + st + ')' : flapWord);
    cv.text(flapTxt(x.flapUpper), 212, y0 + 54, 28, fc, BOLD);
    cv.text(flapTxt(x.flapLower), 212, y0 + hh / 2 + 60, 28, fc, BOLD);
    // the radiator: hot coolant in at the top, what leaves at the bottom
    const rx = 500, rw = 46;
    const heat = (v) => (!isNum(v) ? t.dim : v >= 112 ? t.crit : v >= 75 ? t.warn : v >= 50 ? '#b9a06a' : t.cold);
    cv.card(rx, y0, rw, hh, 6, [[0, G.withAlpha(heat(d.coolant), 0.9)], [1, G.withAlpha(heat(isNum(x.radOut) ? x.radOut : d.coolant), 0.9)]]);
    const rib = G.withAlpha(t.bg, 0.55);
    for (let i = 1; i < 9; i++) cv.fillRect(rx, y0 + hh * i / 9, rw, 2, rib);
    cv.text('Radiator', rx + rw + 16, y0 + 24, 22, t.dim, LABEL);
    cv.text('in ' + deg(d.coolant), rx + rw + 16, y0 + 54, 26, t.text, BOLD);
    cv.text('out ' + deg(x.radOut), rx + rw + 16, y0 + hh - 6, 26, isNum(x.radOut) ? t.text : t.dim, BOLD);
    // the fan: turns as fast as it is asked to
    const fx = 790, fy = y0 + hh / 2, fr = Math.min(62, hh / 2), turn = fanOn ? (c.m / 1000) * (0.4 + x.fan / 100 * 3.2) * 360 : 20;
    const blade = G.withAlpha(fanOn ? GO : t.dim, fanOn ? 0.75 : 0.45);
    cv.arc(fx, fy, fr - 4, fr, 0, 360, fanOn ? GO : G.withAlpha(t.dim, 0.7));
    for (let i = 0; i < 7; i++) { const a = turn + i * 360 / 7; cv.arc(fx, fy, 12, fr - 9, a, a + 26, blade); }
    cv.circle(fx, fy, 11, fanOn ? GO : t.dim);
    cv.text(!isNum(x.fan) ? 'Fan --' : fanOn ? 'Fan ' + Math.round(x.fan) + ' %' : 'Fan off', fx, y0 + hh + 34, 26, fanOn ? GO : isNum(x.fan) ? t.text : t.dim, CENTER_BOLD);
    if (fanOn && (isNum(x.fanRpm) || isNum(x.fanAmp))) {
        cv.text((isNum(x.fanRpm) ? Math.round(x.fanRpm) + ' rpm' : '') + (isNum(x.fanRpm) && isNum(x.fanAmp) ? '  ' : '') + (isNum(x.fanAmp) ? Math.round(x.fanAmp) + ' A' : ''), fx - fr - 18, y0 + hh + 34, 20, t.dim, RIGHT);
    }
    if (isNum(x.flap)) cv.text('flaps at ' + Math.round(x.flap) + '\u00B0' + (isNum(x.flapSet) && Math.abs(x.flapSet - x.flap) >= 2 ? ', moving to ' + Math.round(x.flapSet) + '\u00B0' : ''), 48, y0 + hh + 34, 20, t.dim);

    // the charge air side and what else the DME says: two rows of figures
    const Y0 = G.TOP + 242 + half;
    G.panel(cv, t, 24, Y0, 880, 225 - half, 'Intercooler and air');
    const cell = (col, rowN, label, value, colr) => {
        const cx = 48 + col * 212, cy = Y0 + 82 + rowN * 74 - (rowN ? half : 0) / 2;
        cv.text(label, cx, cy, 19, t.dim, LABEL);
        cv.text(value, cx, cy + 34, 30, value === '--' ? t.dim : colr || t.text, BOLD);
    };
    cell(0, 0, 'Intake air', deg(x.intake));
    cell(1, 0, 'Charge air', deg(x.charge));
    cell(2, 0, 'Intercooler coolant', deg(x.icTemp));
    cell(3, 0, 'Outside', deg(d.ambient));
    // (the factor's direction is not known yet: shown as the DME gives it)
    cell(0, 1, 'Condensation', isNum(x.condWater) ? x.condWater.toFixed(1) + ' g' : '--', isNum(x.condWater) && x.condWater >= 1 ? t.warn : null);
    cell(1, 1, 'Limiter factor', isNum(x.condLimit) ? x.condLimit.toFixed(2) : '--');
    cell(2, 1, 'Fan electronics', deg(x.fanTemp));
    cell(3, 1, 'Air pressure', isNum(x.airPress) ? Math.round(x.airPress) + ' hPa' : '--');

    const sp = G.panel(cv, t, 928, 44, 648, 468, null);
    const set = isNum(x.coolSet) ? x.coolSet : null, known = isNum(d.coolant);
    const fault = x.pumpFault === 3, tPump = first(x.pump, x.pumpLin, x.pumpSpd), iPump = first(x.icPump, x.icLin, x.icSpd);
    const runOn = !run && ((isNum(tPump) && tPump > 5) || fanOn);
    let st, col;
    if (!known) { st = 'Waiting for the car'; col = t.dim; }
    else if (!run) { st = runOn ? 'Engine off - still cooling' : 'Engine off'; col = runOn ? GO : t.dim; }
    else if (d.coolant >= 112) { st = 'Running hot'; col = t.crit; }
    else if (d.coolant < (set !== null ? set - 10 : 75) && !(eff > 5)) { st = 'Keeping the heat in'; col = t.cold; }
    else if (eff >= 70) { st = 'Working hard'; col = t.warn; }
    else if (eff > 5) { st = 'Cooling'; col = GO; }
    else { st = 'Holding temperature'; col = t.text; }
    cv.roundRect(952, 62, 600, 54, 10, G.withAlpha(col, 0.22));
    cv.text(st, 1252, 100, st.length > 18 ? 26 : 32, col, CENTER_LABEL);

    const line = (y, label, value, colr) => {
        cv.text(label, 952, y, 22, t.dim, LABEL);
        cv.text(value, 1552, y + 1, 28, colr || t.text, RIGHT_BOLD);
    };
    line(156, set !== null ? 'Coolant / the DME\'s target' : 'Coolant', set !== null ? deg(d.coolant) + ' / ' + deg(set) : deg(d.coolant), known && d.coolant >= 112 ? t.crit : null);
    const drop = known && isNum(x.radOut) ? d.coolant - x.radOut : null;
    line(192, 'Radiator takes out', drop === null ? '--' : Math.round(F ? drop * 9 / 5 : drop) + unit, drop !== null && drop > 3 ? GO : null);
    line(228, 'Heat into coolant + oil (estimate)', run && isNum(c.heat) ? kw(c.heat) : '-- kW', t.warn);
    const vName = isNum(x.valve) ? 'Heat management valve' : isNum(x.kft) ? 'Map thermostat heater' : 'Thermostat';
    line(264, vName, isNum(x.valve) ? pct(x.valve) : pct(x.kft));
    if (isNum(x.valve) && isNum(x.valveSet) && Math.abs(x.valveSet - x.valve) >= 2) {
        cv.text('moving to ' + Math.round(x.valveSet) + ' %', 952 + cv.textWidth(vName, 22, LABEL) + 14, 264, 20, t.dim);
    }
    // the two electric pumps: each turns as fast as it is driven, with its own temperature and current
    pumpTile(cv, G, t, c, 952, 282, 'Turbo pump', fault ? 'FAULT' : null, tPump, x.pumpTemp, x.pumpAmp, x.afterRun, run);
    pumpTile(cv, G, t, c, 1258, 282, 'Intercooler pump', null, iPump, x.icTemp, x.icAmp, x.icAfter, run);

    // trend: coolant and what leaves the radiator, the last minutes
    const gx = 952, gy = 402, gw = 600, gh = 88 + sp.h - 468, rows = (c.hist && c.hist.rows) || [];
    const pts = trend(c.hist, gx, gy, gw, gh, rows.length ? rows[rows.length - 1][0] : c.m);
    cv.fillRect(gx + 300, gy - 12, 22, 4, t.oil || t.accent); cv.text('Coolant', gx + 330, gy - 3, 20, t.dim, BOLD);
    cv.fillRect(gx + 450, gy - 12, 22, 4, t.cold); cv.text('Rad. out', gx + 480, gy - 3, 20, t.dim, BOLD);
    if (pts[0].length > 1) cv.polyline(pts[0], 3, t.oil || t.accent);
    if (pts[1].length > 1) cv.polyline(pts[1], 3, t.cold);
    cv.fillRect(gx, gy + gh, gw, 1, G.withAlpha(t.tick, 0.5));
}

/** Does anything on the Cooling page move by itself (the fan, a pump, the air)? If not, a frame is only due when a figure changes. */
function coolingMoves(c) {
    const x = (c && c.x) || {}, open = Cooling.flapOpen(x.flap);
    const on = (v) => isNum(v) && v > 5;
    return (isNum(x.fan) && x.fan > 1) || (x.pumpFault !== 3 && on(first(x.pump, x.pumpLin, x.pumpSpd))) || on(first(x.icPump, x.icLin, x.icSpd)) || (open !== null && open / 100 > 0.03);
}

/* -------------------------------------------------------------- Intercooler -- */

/** What a part is doing, for its chip: the words and their colour. */
function partState(t, p) {
    const st = p.state || (p.open ? 'no answer yet' : p.has === null || p.has === undefined ? 'not looked for yet' : p.has ? 'ready' : p.willTry ? 'tried on Max' : 'not on this car');
    const c = st === 'accepted' ? GO : st === 'ready' || st === 'handed back' || st === 'tried on Max' ? t.text : st === 'not on this car' || st === 'not looked for yet' ? t.dim : t.warn;
    return [st.charAt(0).toUpperCase() + st.slice(1), c];
}

/** One of the three parts: its picture (turning as the car says it runs), the car's own figure, and what became of the command. */
function partTile(cv, G, t, x, y, h, p, kind, val, on, side, share, m) {
    const w = 264, [st, sc] = partState(t, p), col = on ? GO : t.dim, cx = x + 48, cy = y + (h - 44) / 2 + 4;
    cv.roundRect(x, y, w, h, 10, G.withAlpha(t.text, 0.05));
    if (kind === 'flap') slats(cv, cx, cy - 36, 72, share, on ? GO : share === null ? t.dim : t.text);
    else {
        const turn = on ? (m / 1000) * (0.45 + share / 100 * 3.1) * 360 : 18;
        if (kind === 'pump') pumpFace(cv, G, cx - 4, cy + 2, 32, col, on, turn); else fanFace(cv, G, cx, cy, 36, col, on, turn);
    }
    cv.text(p.name || '', x + 96, cy - 16, 20, t.dim, LABEL);
    cv.text(val, x + 96, cy + 20, 30, val === '--' ? t.dim : on ? GO : t.text, BOLD);
    if (side) cv.text(side, x + w - 14, cy + 19, 20, t.dim, RIGHT);
    cv.roundRect(x + 10, y + h - 42, w - 20, 32, 8, G.withAlpha(sc, st === 'Accepted' ? 0.2 : 0.1));
    cv.text(st, x + w / 2, y + h - 19, st.length > 22 ? 17 : 20, sc, CENTER_BOLD);
}

// the charge air's graph, kept until a point is taken or its size changes: { lines, held, lo, hi, mins }
let icKey = '', icPlot = null;
const GAP_IN_TREND_MS = 20000;
function icTrend(hist, gx, gy, gw, gh) {
    const rows = (hist && hist.rows) || [], key = (hist ? hist.ver : -1) + '|' + rows.length + '|' + gx + '|' + gy + '|' + gw + '|' + gh;
    if (key === icKey) return icPlot;
    const now0 = rows.length ? rows[rows.length - 1][0] : 0, span = clamp(rows.length ? now0 - rows[0][0] : 0, 300000, 1200000);
    let lo = Infinity, hi = -Infinity;
    for (const r of rows) { if (r[1] < lo) lo = r[1]; if (r[1] > hi) hi = r[1]; }
    lo = rows.length ? Math.floor((lo - 3) / 10) * 10 : 0; hi = rows.length ? Math.max(lo + 20, Math.ceil((hi + 3) / 10) * 10) : 0;
    const X = (ms) => gx + gw - (now0 - ms) / span * gw, lines = [], held = [];
    for (let i = 0; i < rows.length; i++) {
        const r = rows[i], joined = i > 0 && r[0] - rows[i - 1][0] <= GAP_IN_TREND_MS;      // (the app was shut in between: a gap, not a line)
        if (!joined) lines.push([]);
        lines[lines.length - 1].push([X(r[0]), gy + gh - (r[1] - lo) / (hi - lo) * gh]);
        if (joined && rows[i - 1][2]) {
            const a = X(rows[i - 1][0]), b = X(r[0]), l = held[held.length - 1];
            if (l && Math.abs(l[1] - a) < 0.01) l[1] = b; else held.push([a, b]);
        }
    }
    icKey = key; icPlot = { lines, held, lo, hi, mins: Math.round(span / 60000) };
    return icPlot;
}

/** Text on one line where it fits w px, else on two of about the same length. */
function wrap2(cv, text, x, y, size, w, c) {
    let a = String(text), b = '';
    if (cv.textWidth(a, size, BOLD) > w) {
        const mid = a.length / 2, after = a.indexOf(' ', Math.floor(mid)), before = a.lastIndexOf(' ', Math.floor(mid));
        const at = after < 0 || (before > 0 && mid - before < after - mid) ? before : after;
        if (at > 0) { b = a.slice(at + 1); a = a.slice(0, at); }
    }
    cv.text(a, x, b ? y : y + 14, size, c, CENTER_BOLD);
    if (b) cv.text(b, x, y + 27, size, c, CENTER_BOLD);
}

/**
 * Intercooler (intercool.js), laid out as the Cooling page: the three parts Max drives with what the car says of
 * each, the air it is all for with its trend (shaded where Max was held), and on the right what is going on and
 * the buttons. m = intercool.js view() with off, f, m (a steady clock, ms), back and hist (main.js).
 */
function drawIntercool(cv, G, t, m, act) {
    const base = G.pageBottom(cv), room = base - G.BOTTOM, half = Math.round(room / 2);
    const on = !!m.active, ice = t.accent2 || '#81c4ff', b = m.back || {}, F = !!m.f, unit = F ? '\u00B0F' : '\u00B0C';
    const deg = (v) => (isNum(v) ? Math.round(F ? v * 9 / 5 + 32 : v) + unit : '--');
    const amp = (v) => (isNum(v) ? v.toFixed(1) + ' A' : '');

    // the three parts
    G.panel(cv, t, 24, G.TOP, 880, 225 + half, 'What Max runs');
    const ty = G.TOP + 58, th = 225 + half - 58 - 18, parts = m.parts || [];
    const open = Cooling.flapOpen(b.flapDeg), drive = first(b.pumpPct, b.pumpSpeed), fan = isNum(b.fanPct) ? b.fanPct : null;
    const word = (v, least) => (v === null ? '--' : v > least ? Math.round(v) + ' %' : 'Off');
    if (parts[0]) partTile(cv, G, t, 48, ty, th, parts[0], 'flap', open === null ? '--' : open < 3 ? 'Shut' : open > 97 ? 'Open' : Math.round(open) + ' % open', open !== null && open > 5, '', open, m.m);
    if (parts[1]) partTile(cv, G, t, 332, ty, th, parts[1], 'pump', word(drive, 5), drive !== null && drive > 5, amp(b.pumpAmp), drive, m.m);
    if (parts[2]) partTile(cv, G, t, 616, ty, th, parts[2], 'fan', word(fan, 1), fan !== null && fan > 1, '', fan, m.m);

    // the air
    const Y0 = G.TOP + 242 + half;
    G.panel(cv, t, 24, Y0, 880, 225 - half, 'Intercooler and air');
    const cell = (col, rowN, label, value) => {
        const cx = 48 + col * 212, cy = Y0 + 82 + rowN * (74 + Math.round(half / 2));
        cv.text(label, cx, cy, 19, t.dim, LABEL);
        cv.text(value, cx, cy + 34, 30, value === '--' ? t.dim : t.text, BOLD);
    };
    cell(0, 0, 'Charge air', deg(b.chargeC));
    cell(1, 0, 'Intake air', deg(b.intakeC));
    cell(0, 1, 'Intercooler coolant', deg(b.coolantC));
    cell(1, 1, 'Outside', deg(b.outsideC));
    const gx = 540, gw = 340, gy = Y0 + 58, gh = base - Y0 - 58 - 44, line = t.oil || t.accent, tr = icTrend(m.hist, gx, gy, gw, gh);
    cv.fillRect(gx, Y0 + 28, 22, 4, line); cv.text('Charge air', gx + 30, Y0 + 37, 20, t.dim, BOLD);
    cv.fillRect(gx + 170, Y0 + 22, 22, 16, G.withAlpha(ice, 0.35)); cv.text('Max held', gx + 200, Y0 + 37, 20, t.dim, BOLD);
    for (const h of tr.held) cv.fillRect(h[0], gy, h[1] - h[0], gh, G.withAlpha(ice, 0.16));
    cv.fillRect(gx, gy, gw, 1, G.withAlpha(t.tick, 0.25));
    cv.fillRect(gx, gy + gh, gw, 1, G.withAlpha(t.tick, 0.5));
    if (tr.lines.length) {
        cv.text(deg(tr.hi), gx - 10, gy + 7, 17, t.dim, RIGHT); cv.text(deg(tr.lo), gx - 10, gy + gh + 5, 17, t.dim, RIGHT);
        for (const l of tr.lines) if (l.length > 1) cv.polyline(l, 3, line);
        cv.text('last ' + tr.mins + ' min', gx + gw, gy + gh + 24, 17, t.dim, RIGHT);
    } else cv.text('Fills in while this app is open', gx + gw / 2, gy + gh / 2 + 7, 20, t.dim, { align: 'center' });

    // what is going on
    G.panel(cv, t, 928, G.TOP, 648, 468, null);
    const known = m.sport !== null && m.sport !== undefined;
    let st, col;
    if (m.blocked) { st = 'Stop all is on'; col = t.warn; }
    else if (on) { st = 'Max cooling'; col = ice; }
    else if (m.off) { st = 'Switched off'; col = t.dim; }
    else if (m.busy) { st = 'Asking the engine unit'; col = t.text; }
    else if (m.follow && m.running && !m.sport) { st = known ? 'Waiting for Sport' : 'Waiting for the driving mode'; col = t.text; }
    else { st = 'Left to the car'; col = t.text; }
    cv.roundRect(952, 62, 600, 54, 10, G.withAlpha(col, on ? 0.28 : 0.16));
    cv.text(st, 1252, 100, st.length > 18 ? 26 : 32, col, CENTER_LABEL);
    const row = (y, label, value, c) => {
        cv.text(label, 952, y, 22, t.dim, LABEL);
        cv.text(value, 1552, y + 1, 28, c || (value === '--' ? t.dim : t.text), RIGHT_BOLD);
    };
    row(156, 'Engine', !isNum(m.rpm) ? '--' : m.running ? Math.round(m.rpm) + ' rpm' : 'Off');
    row(192, 'Driving mode', m.drive || '--');
    row(228, 'Max in Sport', !m.follow ? 'Off' : on ? 'On, Max now' : 'On, left to the car', m.follow && on ? ice : !m.follow ? t.dim : null);
    const over = isNum(b.chargeC) && isNum(b.outsideC) ? b.chargeC - b.outsideC : null;
    row(264, 'Charge air over outside', over === null ? '--' : (over >= 0 ? '+' : '') + Math.round(F ? over * 9 / 5 : over) + unit);
    // the last thing that happened, or how to switch it on
    const note = m.off && !on ? 'Switch on "Intercooler control" in Settings, and switch it off in Engine Config' : m.note;
    if (note) wrap2(cv, note, 1252, 304, 20, 596, m.off && !on ? t.dim : m.noteType === 'warn' ? t.warn : m.noteType === 'go' ? GO : t.dim);

    // OEM stays pressable while Max is being sent: it stops the send and hands back
    const bh = 62 + Math.min(14, Math.round(room / 6)), y2 = base - G.MARGIN - bh, y1 = y2 - 14 - bh, busy = !!(m.busy || m.off);
    const button = (i, x, y, w, label, run, sel, free) => {
        const o = { key: 'ic' + i, busy: busy && !free };
        if (sel) { o.color = t.crit; o.primary = true; }
        G.button(cv, t, x, y, w, bh, label, run || (() => {}), o);
    };
    button(0, 952, y1, 293, 'Max', act.icMax, on && !m.follow);
    button(1, 1259, y1, 293, 'OEM', act.icOem, !on && !m.follow, true);
    button(2, 952, y2, 600, 'In Sport', act.icSport, !!m.follow);
}

/** Does anything on the Intercooler page turn (the pump, the fan)? If not, a frame is only due when a figure changes. */
function intercoolMoves(m) {
    const b = (m && m.back) || {}, drive = first(b.pumpPct, b.pumpSpeed);
    return (drive !== null && drive > 5) || (isNum(b.fanPct) && b.fanPct > 1);
}

module.exports = { draw, drawCooling, drawIntercool, coolingMoves, intercoolMoves, W, H };
