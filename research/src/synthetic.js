'use strict';
// SYNTHETIC data for testing the machinery ONLY. Never real market data; provenance is always 'SYNTHETIC' and validation refuses it.
const { Series, PAIRS, MIN } = require('./candles');
const { mulberry32, randn } = require('./util');
const SESS_VOL = { ASIA: 0.6, LONDON: 1.3, OVERLAP: 1.5, NY: 1.0, OFF: 0.5 }, SESS_SPR = { ASIA: 1.3, LONDON: 0.9, OVERLAP: 0.85, NY: 1.0, OFF: 2.0 };
function sessionOfHour(h) { return h < 7 ? 'ASIA' : h < 12 ? 'LONDON' : h < 16 ? 'OVERLAP' : h < 21 ? 'NY' : 'OFF'; }
// opts: pair, baseMinutes, days, seed, start0 (price), spreadPips, dailyVolPct, driftSigma (0 = pure random walk; >0 plants a regime-persistence/trend edge), meanDur (bars)
function genSynthetic({ pair = 'EURUSD', baseMinutes = 15, days = 400, seed = 1, start0, spreadPips = 0.9, dailyVolPct = 0.55, driftSigma = 0, meanDur = 160, startMs = Date.UTC(2021, 0, 4) } = {}) {
  const P = PAIRS[pair], rng = mulberry32(seed), pip = P.pip, p0 = start0 || (pair === 'USDJPY' ? 110 : pair === 'GBPUSD' ? 1.3 : 1.1);
  const perDay = 1440 / baseMinutes, barVol = (dailyVolPct / 100) / Math.sqrt(perDay), rows = [];
  let mid = p0, volMult = 1, state = 0, left = Math.ceil(-Math.log(rng()) * meanDur);
  for (let d = 0; d < days; d++) for (let b = 0; b < perDay; b++) {
    const ts = startMs + d * 86400000 + b * baseMinutes * MIN, dt = new Date(ts), dow = dt.getUTCDay(), h = dt.getUTCHours();
    if (dow === 6 || (dow === 5 && h >= 22) || (dow === 0 && h < 22)) continue;                  // weekend closure
    volMult = Math.exp(0.98 * Math.log(volMult) + 0.06 * randn(rng));
    if (--left <= 0) { const u = rng(); state = driftSigma > 0 ? (u < 0.34 ? 1 : u < 0.68 ? -1 : 0) : 0; left = Math.ceil(-Math.log(rng()) * meanDur) + 1; }
    const sess = sessionOfHour(h), sig = barVol * SESS_VOL[sess] * volMult, o = mid; let hi = o, lo = o, m = o;
    for (let s = 0; s < 6; s++) { m = m * Math.exp(sig / Math.sqrt(6) * randn(rng) + (state * driftSigma * sig) / 6); if (m > hi) hi = m; if (m < lo) lo = m; }
    const c = m, spr = Math.max(0.3, spreadPips * SESS_SPR[sess] * (0.85 + 0.3 * rng())) * pip;
    rows.push({ ts, bo: o - spr / 2, bh: hi - spr / 2, bl: lo - spr / 2, bc: c - spr / 2, ao: o + spr / 2, ah: hi + spr / 2, al: lo + spr / 2, ac: c + spr / 2, flags: 0 });
    mid = c;
  }
  const n = rows.length, F = () => new Float64Array(n), o = { pair, baseMinutes, provenance: 'SYNTHETIC', t: F(), bo: F(), bh: F(), bl: F(), bc: F(), ao: F(), ah: F(), al: F(), ac: F(), flags: new Uint8Array(n) };
  rows.forEach((r, i) => { o.t[i] = r.ts; for (const k of ['bo', 'bh', 'bl', 'bc', 'ao', 'ah', 'al', 'ac']) o[k][i] = r[k]; });
  return new Series(o);
}
module.exports = { genSynthetic };
