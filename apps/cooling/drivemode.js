'use strict';
/**
 * drivemode.js - the driving mode (FES statusFESVehicleDynamicSwitchHMI.actualValueModeDrivingExperience, a name or a
 * number) read as Engine Config's auto.js reads it for its exhaust flap: flapFor(raw) is 'OPEN' in a Sport mode
 * (Sport, Sport+, Sport Individual, a plug-in hybrid's Sport modes and Boost), another word in any other mode, and
 * null while the mode says nothing (initialising, invalid). The Intercooler's In Sport goes by 'OPEN'.
 */
// the plug-in hybrids' numbers (PHEV_SPORT_STANDARD 15 ... BOOST 28)
const PHEV_FLAP = { 15: 'OPEN', 16: 'OPEN', 23: 'OPEN', 28: 'OPEN', 17: 'OEM', 19: 'OEM', 18: 'CLOSED', 20: 'CLOSED', 21: 'CLOSED' };

function flapFor(raw) {
    if (raw === undefined || raw === null) return null;
    const n = Number(raw);
    if (!isNaN(n) && String(raw).trim() !== '') {
        if (n >= 1 && n <= 3) return 'OPEN';       // Sport, Sport plus, Sport individual
        if (n >= 4 && n <= 6) return 'OEM';        // Comfort, Comfort plus, Comfort individual
        if (n >= 7 && n <= 9) return 'CLOSED';     // Eco pro, Eco pro plus, Eco pro individual
        if (n === 10) return 'OEM';                // Adaptive
        if (PHEV_FLAP[n]) return PHEV_FLAP[n];
        return null;                               // 0, 61-63: initialising / invalid
    }
    const s = String(raw).toUpperCase();
    if (/SPORT|BOOST/.test(s)) return 'OPEN';
    if (/ECO/.test(s)) return 'CLOSED';
    if (/ELECTRIC|ELEKTR/.test(s)) return 'CLOSED';
    if (/COMFORT|ADAPTIVE|TRAFFIC|HYBRID/.test(s)) return 'OEM';
    return null;
}

/** A readable name for the screen. */
function modeName(raw) {
    const N = { 1: 'Sport', 2: 'Sport+', 3: 'Sport Individual', 4: 'Comfort', 5: 'Comfort+', 6: 'Comfort Individual',
        7: 'Eco Pro', 8: 'Eco Pro+', 9: 'Eco Pro Individual', 10: 'Adaptive', SPORT_DYNAMIC: 'Sport', SPORT_EXPERT: 'Sport+',
        ECO_PRO_EFFICIENT: 'Eco Pro', 15: 'Sport', 16: 'Sport Individual', 17: 'Hybrid', 18: 'Hybrid Eco', 19: 'Hybrid Comfort',
        20: 'Electric', 21: 'Electric Individual', 23: 'Sport+', 28: 'Sport Boost', PHEV_SPORT_STANDARD: 'Sport',
        PHEV_SPORT_INDIVIDUAL: 'Sport Individual', PHEV_SPORT_PLUS: 'Sport+', PHEV_HYBRID_STANDARD: 'Hybrid',
        PHEV_HYBRID_ECO: 'Hybrid Eco', PHEV_HYBRID_COMFORT: 'Hybrid Comfort', PHEV_ELECTRIC_STANDARD: 'Electric',
        PHEV_ELECTRIC_INDIVIDUAL: 'Electric Individual', BOOST: 'Sport Boost' };
    return N[raw] || (raw == null ? null : String(raw).replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()));
}

module.exports = { flapFor, modeName };
