'use strict';
const { define, upperBound } = require('./base');
const { PAIRS } = require('../candles');

// 14. Multi-currency relative strength: rank the 8 currencies by lookback return across all pairs; trade the strongest vs the weakest.
const relStr = define({ id: 'rel_strength', name: 'Multi-currency relative strength', family: 'cross_sectional', tfs: [[60], [240]], needsUniverse: true,
  defaults: { tf: 60, lookback: 24, topN: 2, minCcy: 6, minGap: 0.002 },
  space: { lookback: { type: 'int', min: 8, max: 72, step: 8 }, topN: { type: 'cat', values: [1, 2] }, minGap: { type: 'cat', values: [0.001, 0.002, 0.004] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), S = ctx.S, U = ctx.universe, P = PAIRS[S.pair];
    return { T, onClose: (k, i) => { if (!U) return null; const ct = S.t[i] + S.baseMs, str = {}, cnt = {};
      for (const pr of Object.keys(U)) { const Sx = U[pr]; if (Sx.baseMinutes !== S.baseMinutes) continue; const j = upperBound(Sx.t, ct - Sx.baseMs) - 1; if (j < 0 || ct - (Sx.t[j] + Sx.baseMs) > 3 * Sx.baseMs) continue;
        const Tx = ctx.uni(pr).tf(p.tf), kx = Tx.map[j]; if (kx < p.lookback) continue; const ret = Math.log(Tx.c[kx] / Tx.c[kx - p.lookback]), Q = PAIRS[pr];
        str[Q.base] = (str[Q.base] || 0) + ret; cnt[Q.base] = (cnt[Q.base] || 0) + 1; str[Q.quote] = (str[Q.quote] || 0) - ret; cnt[Q.quote] = (cnt[Q.quote] || 0) + 1; }
      const ccys = Object.keys(cnt); if (ccys.length < p.minCcy || str[P.base] === undefined || str[P.quote] === undefined) return null;
      const val = (c) => str[c] / cnt[c], ranked = ccys.sort((a, b) => val(b) - val(a)), rb = ranked.indexOf(P.base), rq = ranked.indexOf(P.quote), nn = ranked.length;
      if (val(P.base) - val(P.quote) < p.minGap && val(P.quote) - val(P.base) < p.minGap) return null;
      if (rb < p.topN && rq >= nn - p.topN) return { dir: 1 }; if (rq < p.topN && rb >= nn - p.topN) return { dir: -1 }; return null; } }; } });

// 15. Market structure + price action: trade with HH/HL (or LH/LL) structure on a pin bar / engulfing candle at the last swing.
const pa = define({ id: 'price_action', name: 'Market structure and price action', family: 'structure', tfs: [[60], [240]],
  defaults: { tf: 60, pivotK: 3, pinRatio: 2, nearAtr: 0.5, exit: { stopMode: 'signal', rr: 1.5 } },
  space: { pivotK: { type: 'int', min: 2, max: 5, step: 1 }, pinRatio: { type: 'cat', values: [1.5, 2, 3] }, nearAtr: { type: 'cat', values: [0.3, 0.5, 1] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), pv = ctx.piv(T, p.pivotK), atr = ctx.atr(T, 14), n = T.n, pip = ctx.pip, sig = new Int8Array(n), stp = new Float32Array(n); let H = [], L = [];
    for (let k = 1; k < n; k++) {
      if (!Number.isNaN(pv.high[k])) { H.push(pv.high[k]); if (H.length > 2) H.shift(); } if (!Number.isNaN(pv.low[k])) { L.push(pv.low[k]); if (L.length > 2) L.shift(); }
      const a = atr[k]; if (!(a > 0) || H.length < 2 || L.length < 2) continue;
      const o = T.o[k], c = T.c[k], h = T.h[k], l = T.l[k], rng = h - l, body = Math.abs(c - o), floor = Math.max(body, 0.1 * rng), up = H[1] > H[0] && L[1] > L[0], dn = H[1] < H[0] && L[1] < L[0];
      const bullPin = Math.min(o, c) - l >= p.pinRatio * floor && c > l + (2 / 3) * rng, bearPin = h - Math.max(o, c) >= p.pinRatio * floor && c < l + (1 / 3) * rng;
      const bullEng = c > o && T.c[k - 1] < T.o[k - 1] && c > T.o[k - 1] && o < T.c[k - 1], bearEng = c < o && T.c[k - 1] > T.o[k - 1] && c < T.o[k - 1] && o > T.c[k - 1];
      if (up && (bullPin || bullEng) && l <= L[1] + p.nearAtr * a) { sig[k] = 1; stp[k] = (c - l) / pip + 0.3 * a / pip; }
      else if (dn && (bearPin || bearEng) && h >= H[1] - p.nearAtr * a) { sig[k] = -1; stp[k] = (h - c) / pip + 0.3 * a / pip; } }
    return { T, onClose: (k) => (sig[k] ? { dir: sig[k], stopPips: stp[k] } : null) }; } });
module.exports = [relStr, pa];
