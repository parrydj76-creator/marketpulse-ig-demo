'use strict';
const I = require('./indicators');
const { PAIRS, sessionOf } = require('./candles');
// Regime codes (0 = unknown / warm-up). Overlays (EVENT, ABNORMAL_SPREAD) take priority, then market-state regimes from the 1h series.
const REGIMES = ['UNKNOWN', 'STRONG_BULL', 'STRONG_BEAR', 'RANGE', 'LOW_VOL_CONSOLIDATION', 'HIGH_VOL_BREAKOUT', 'UNSTABLE', 'ABNORMAL_SPREAD', 'EVENT'];
const CODE = Object.fromEntries(REGIMES.map((r, i) => [r, i]));
const NO_TRADE = new Set([CODE.UNSTABLE, CODE.ABNORMAL_SPREAD, CODE.EVENT]);
const DEFAULTS = { tf: 60, adxStrong: 25, adxWeak: 18, adxRange: 22, atrHi: 0.8, atrExtreme: 0.95, bbwLo: 0.2, erLow: 0.15, pctWin: 500, spreadMult: 2.5, spreadAbsPips: 6, dayStartHourUtc: 22 };

// Causal classification: value at base bar i uses only data complete at i.
function computeRegimes(ctx, calendar = null, opts = {}) {
  const o = { ...DEFAULTS, ...opts }, key = 'reg' + JSON.stringify(o) + (calendar ? calendar.coverage : ''); if (ctx._reg && ctx._reg.key === key) return ctx._reg.arr;
  const S = ctx.S, n = S.n, H = ctx.tf(o.tf), c = H.c, d = ctx.adx(H, 14), a14 = ctx.atr(H, 14), e50 = ctx.ema(H, 50), don = ctx.don(H, 20, true);
  const atrRel = new Float64Array(H.n); for (let k = 0; k < H.n; k++) atrRel[k] = a14[k] / c[k];
  const atrP = ctx.pctRank(H, 'atrRel', atrRel, o.pctWin), bbw = ctx.bb(H, 20, 2).width, bbwP = ctx.pctRank(H, 'bbwReg', bbw, o.pctWin), er = ctx.er(H, 20);
  const rk = new Uint8Array(H.n);
  for (let k = 0; k < H.n; k++) {
    if ([d.adx[k], atrP[k], bbwP[k], er[k], e50[k], don.upper[k]].some(Number.isNaN)) { rk[k] = CODE.UNKNOWN; continue; }
    const adx = d.adx[k], up = d.pdi[k] > d.mdi[k];
    if ((atrP[k] > o.atrExtreme && adx < 20) || (atrP[k] > o.atrHi && er[k] < o.erLow)) rk[k] = CODE.UNSTABLE;
    else if (atrP[k] > o.atrHi && adx >= 20 && (c[k] > don.upper[k] || c[k] < don.lower[k])) rk[k] = CODE.HIGH_VOL_BREAKOUT;
    else if (bbwP[k] < o.bbwLo && adx < o.adxWeak) rk[k] = CODE.LOW_VOL_CONSOLIDATION;
    else if (adx >= o.adxStrong && up && c[k] > e50[k]) rk[k] = CODE.STRONG_BULL;
    else if (adx >= o.adxStrong && !up && c[k] < e50[k]) rk[k] = CODE.STRONG_BEAR;
    else rk[k] = adx < o.adxRange ? CODE.RANGE : up ? CODE.STRONG_BULL : CODE.STRONG_BEAR;
  }
  const arr = new Uint8Array(n), pip = PAIRS[S.pair].pip, ewm = { ASIA: 0, LONDON: 0, OVERLAP: 0, NY: 0, OFF: 0 }, seen = { ASIA: 0, LONDON: 0, OVERLAP: 0, NY: 0, OFF: 0 };
  for (let i = 0; i < n; i++) {
    const k = H.map[i]; let r = k >= 0 ? rk[k] : CODE.UNKNOWN;
    if (!(S.flags[i] & 1)) {                                            // observed spreads only; modelled spreads carry no information
      const sp = (S.ac[i] - S.bc[i]) / pip, ss = sessionOf(S.t[i]);
      if (seen[ss] > 200 && (sp > o.spreadMult * ewm[ss] || sp > o.spreadAbsPips)) r = CODE.ABNORMAL_SPREAD;
      else { ewm[ss] = seen[ss] ? ewm[ss] * 0.99 + sp * 0.01 : sp; seen[ss]++; }
    }
    if (calendar && calendar.blackout(S.t[i] + S.baseMs)) r = CODE.EVENT;
    arr[i] = r;
  }
  ctx._reg = { key, arr }; return arr;
}
module.exports = { REGIMES, CODE, NO_TRADE, computeRegimes, DEFAULTS };
