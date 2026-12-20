'use strict';
/*
 * cooling.js - the Cooling tab's two worked-out figures. No car in here: numbers in, numbers out.
 *
 *   flapOpen(deg)                 the grille air flaps' angle as % open (0 deg shut, FLAP_OPEN_DEG fully open)
 *   effort({ flap, fan })         how hard the car is working to cool, 0-100: the flaps and the fan together,
 *                                 whichever of them the DME reports; null when it reports neither
 *   load(fuelKw, shaftKw)         kW the coolant and oil have to carry away: a share of the fuel's heat that
 *                                 falls as the engine works harder (SHARE_IDLE of it at no load, about 18 % at
 *                                 full load, where a third of the fuel turns the crankshaft). The textbook
 *                                 split for a petrol engine on the heat model's own fuel figure: an estimate.
 *
 * The flaps' fully open angle is an assumption until a car has been watched: the DME gives degrees and no range.
 */
const FLAP_OPEN_DEG = 90, SHARE_IDLE = 0.32, SHARE_FALL = 0.45, SHARE_MIN = 0.15;
const isNum = (v) => typeof v === 'number' && isFinite(v);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function flapOpen(deg) { return isNum(deg) ? clamp(deg / FLAP_OPEN_DEG, 0, 1) * 100 : null; }

function effort(x) {
    x = x || {};
    const parts = [flapOpen(x.flap), isNum(x.fan) ? clamp(x.fan, 0, 100) : null].filter((v) => v !== null);
    return parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : null;
}

function load(fuelKw, shaftKw) {
    if (!isNum(fuelKw) || fuelKw <= 0) return 0;
    const eff = clamp((isNum(shaftKw) ? Math.max(0, shaftKw) : 0) / fuelKw, 0, 0.45);
    return fuelKw * Math.max(SHARE_MIN, SHARE_IDLE - SHARE_FALL * eff);
}

module.exports = { flapOpen, effort, load, FLAP_OPEN_DEG };
