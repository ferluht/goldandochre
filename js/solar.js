// Astronomical day-length approximation (Forsythe et al. 1995).
// Pure math, no network dependency — used as the photoperiod cue for senescence gating.

function dayOfYear(date) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  return Math.floor((date - start) / 86400000) + 1;
}

function dayLengthHours(latDeg, doy) {
  const P = Math.asin(0.39795 * Math.cos(0.2163108 + 2 * Math.atan(0.9671396 * Math.tan(0.00860 * (doy - 186)))));
  const latRad = (latDeg * Math.PI) / 180;
  const numerator = Math.sin((0.8333 * Math.PI) / 180) + Math.sin(latRad) * Math.sin(P);
  const denom = Math.cos(latRad) * Math.cos(P);
  let ratio = denom !== 0 ? numerator / denom : (numerator > 0 ? 1 : -1);
  ratio = Math.max(-1, Math.min(1, ratio));
  return 24 - (24 / Math.PI) * Math.acos(ratio);
}

window.Solar = { dayOfYear, dayLengthHours };
