'use strict';
const { define } = require('./base');
const I = require('../indicators');

// 5. Bollinger Band mean reversion in non-trending conditions; target = the middle band.
const bbRev = define({ id: 'bb_meanrev', name: 'Bollinger Band mean reversion', family: 'mean_reversion', tfs: [[15], [30], [60]],
  defaults: { tf: 15, len: 20, k: 2, rsiLen: 14, rsiLo: 30, rsiHi: 70, adxMax: 22, exit: { tpMode: 'signal' } },
  space: { len: { type: 'int', min: 14, max: 30, step: 4 }, k: { type: 'cat', values: [1.8, 2, 2.2, 2.5] }, rsiLo: { type: 'int', min: 20, max: 35, step: 5 }, adxMax: { type: 'int', min: 18, max: 30, step: 4 } },
  setup(ctx, p) { const T = ctx.tf(p.tf), b = ctx.bb(T, p.len, p.k), r = ctx.rsi(T, p.rsiLen), ad = ctx.adx(T, 14).adx, pip = ctx.pip;
    return { T, onClose: (k) => { if (!(ad[k] < p.adxMax)) return null;
      if (T.c[k] < b.lower[k] && r[k] < p.rsiLo) return { dir: 1, tpPips: (b.mid[k] - T.c[k]) / pip }; if (T.c[k] > b.upper[k] && r[k] > 100 - p.rsiLo) return { dir: -1, tpPips: (T.c[k] - b.mid[k]) / pip }; return null; } }; } });

// 6. RSI divergence: price makes a new swing extreme (confirmed k bars later) that RSI fails to confirm.
const div = define({ id: 'rsi_divergence', name: 'RSI divergence', family: 'mean_reversion', tfs: [[30], [60], [240]],
  defaults: { tf: 60, rsiLen: 14, pivotK: 3, maxLookback: 40, minDiff: 3, exit: { stopMode: 'signal', rr: 1.5 } },
  space: { rsiLen: { type: 'int', min: 10, max: 20, step: 2 }, pivotK: { type: 'int', min: 2, max: 5, step: 1 }, maxLookback: { type: 'int', min: 20, max: 60, step: 10 }, minDiff: { type: 'cat', values: [2, 3, 5, 8] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), r = ctx.rsi(T, p.rsiLen), pv = ctx.piv(T, p.pivotK), n = T.n, pip = ctx.pip, sig = new Int8Array(n), stp = new Float32Array(n); let pl = null, ph = null;
    for (let j = 2 * p.pivotK; j < n; j++) { const pi = j - p.pivotK;
      if (!Number.isNaN(pv.low[j])) { const price = pv.low[j]; if (pl && pi - pl.i <= p.maxLookback && price < pl.price && r[pi] > r[pl.i] + p.minDiff) { sig[j] = 1; stp[j] = (T.c[j] - price) / pip + 1; } pl = { i: pi, price }; }
      if (!Number.isNaN(pv.high[j])) { const price = pv.high[j]; if (ph && pi - ph.i <= p.maxLookback && price > ph.price && r[pi] < r[ph.i] - p.minDiff) { sig[j] = -1; stp[j] = (price - T.c[j]) / pip + 1; } ph = { i: pi, price }; } }
    return { T, onClose: (k) => (sig[k] ? { dir: sig[k], stopPips: stp[k] } : null) }; } });

// 12. Statistical mean reversion: large z-score while a variance-ratio test says the series is mean-reverting; target = partial reversion to the mean.
const stat = define({ id: 'stat_meanrev', name: 'Statistical mean reversion', family: 'mean_reversion', tfs: [[30], [60]],
  defaults: { tf: 30, len: 60, z: 2.2, q: 4, vrWin: 120, vrMax: 0.9, exitFrac: 0.7, exit: { tpMode: 'signal' } },
  space: { len: { type: 'int', min: 30, max: 120, step: 15 }, z: { type: 'cat', values: [1.8, 2, 2.5, 3] }, vrMax: { type: 'cat', values: [0.8, 0.9, 1.0] }, exitFrac: { type: 'cat', values: [0.5, 0.7, 1] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), n = T.n, pip = ctx.pip, z = ctx.z(T, p.len), m = ctx.sma(T, p.len);
    const vr = ctx.memo(T, `vr${p.q}.${p.vrWin}`, () => { const r1 = new Float64Array(n), rq = new Float64Array(n); for (let i = 1; i < n; i++) r1[i] = Math.log(T.c[i] / T.c[i - 1]); for (let i = p.q; i < n; i++) rq[i] = Math.log(T.c[i] / T.c[i - p.q]);
      const sq = (a) => { const o = new Float64Array(n); for (let i = 0; i < n; i++) o[i] = a[i] * a[i]; return o; }, a1 = I.sma(r1, p.vrWin), a2 = I.sma(sq(r1), p.vrWin), b1 = I.sma(rq, p.vrWin), b2 = I.sma(sq(rq), p.vrWin), o = I.nanArr(n);
      for (let i = 0; i < n; i++) if (!Number.isNaN(a2[i]) && !Number.isNaN(b2[i])) { const v1 = a2[i] - a1[i] ** 2, vq = b2[i] - b1[i] ** 2; if (v1 > 0) o[i] = vq / (p.q * v1); } return o; });
    return { T, onClose: (k) => { if (!(vr[k] < p.vrMax)) return null; const tpp = Math.abs(T.c[k] - m[k]) * p.exitFrac / pip;
      if (z[k] < -p.z) return { dir: 1, tpPips: tpp }; if (z[k] > p.z) return { dir: -1, tpPips: tpp }; return null; } }; } });
module.exports = [bbRev, div, stat];
