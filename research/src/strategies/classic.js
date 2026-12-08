'use strict';
// Six widely-used retail/academic strategies that the original 16 did not cover. Same contract as every other strategy:
// decisions are taken ONLY on the close of a decision-timeframe candle using data <= that bar (the order fills on the next bar),
// every entry parameter is searchable, exits/filters come from base.js. None of these has been shown to have an edge on real data:
// they are candidates for the tournament, not recommendations.
const { define } = require('./base');
const I = require('../indicators');
const noSig = (T) => ({ T, onClose: () => null });

// 17. Supertrend: ATR trailing band; signal when price closes through the active band and the trend flips. Stop = the new band (signal stop).
const supertrend = define({ id: 'supertrend', name: 'Supertrend flip', family: 'trend', tfs: [[15], [30], [60], [240]],
  defaults: { tf: 30, atrLen: 10, mult: 3, filterEma: 0, exit: { stopMode: 'signal', tpMode: 'rr', rr: 2 } },
  space: { atrLen: { type: 'cat', values: [7, 10, 14, 21] }, mult: { type: 'cat', values: [2, 2.5, 3, 4] }, filterEma: { type: 'cat', values: [0, 100, 200] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), a = ctx.atr(T, p.atrLen), n = T.n, pip = ctx.pip, fe = p.filterEma > 0 ? ctx.ema(T, p.filterEma) : null;
    const dirA = new Int8Array(n), line = new Float64Array(n).fill(NaN); let fu = NaN, fl = NaN, d = 0;
    for (let k = 0; k < n; k++) { if (!(a[k] > 0)) continue; const hl2 = (T.h[k] + T.l[k]) / 2, bu = hl2 + p.mult * a[k], bl = hl2 - p.mult * a[k];
      if (Number.isNaN(fu)) { fu = bu; fl = bl; d = T.c[k] >= hl2 ? 1 : -1; } else { const pu = fu, pl = fl, pc = T.c[k - 1];
        fu = bu < pu || pc > pu ? bu : pu; fl = bl > pl || pc < pl ? bl : pl;
        if (d === -1 && T.c[k] > fu) d = 1; else if (d === 1 && T.c[k] < fl) d = -1; }
      dirA[k] = d; line[k] = d === 1 ? fl : fu; }
    return { T, onClose: (k) => { if (k < 1 || !dirA[k] || !dirA[k - 1] || dirA[k] === dirA[k - 1]) return null; const dir = dirA[k];
      if (fe && !(dir === 1 ? T.c[k] > fe[k] : T.c[k] < fe[k])) return null; return { dir, stopPips: Math.abs(T.c[k] - line[k]) / pip }; } }; } });

// 18. RSI(2) pullback (Connors-style): with the long-term trend (price vs SMA), buy a very short-term oversold dip / sell a overbought rally.
const rsi2 = define({ id: 'rsi2_pullback', name: 'RSI(2) pullback in trend', family: 'mean_reversion', tfs: [[15], [30], [60], [240]],
  defaults: { tf: 60, rsiLen: 2, lo: 10, trendSma: 200, exit: { stopMode: 'atr', stopAtr: 2, tpMode: 'rr', rr: 1 } },
  space: { rsiLen: { type: 'cat', values: [2, 3] }, lo: { type: 'cat', values: [5, 10, 15] }, trendSma: { type: 'cat', values: [100, 200] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), r = ctx.rsi(T, p.rsiLen), s = ctx.sma(T, p.trendSma);
    return { T, onClose: (k) => { if (k < 1 || Number.isNaN(s[k]) || Number.isNaN(r[k]) || Number.isNaN(r[k - 1])) return null;
      if (T.c[k] > s[k] && r[k - 1] >= p.lo && r[k] < p.lo) return { dir: 1 }; if (T.c[k] < s[k] && r[k - 1] <= 100 - p.lo && r[k] > 100 - p.lo) return { dir: -1 }; return null; } }; } });

// 19. Time-series momentum: trade the sign of the lookback return once it is large relative to volatility (ATR x sqrt(lookback)); fires when the condition first becomes true.
const tsmom = define({ id: 'tsmom', name: 'Time-series momentum', family: 'momentum', tfs: [[60], [240], [1440]],
  defaults: { tf: 240, lookback: 30, minZ: 1, exit: { stopMode: 'atr', stopAtr: 2, tpMode: 'rr', rr: 2 } },
  space: { lookback: { type: 'cat', values: [10, 20, 30, 60] }, minZ: { type: 'cat', values: [0.5, 1, 1.5] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), a = ctx.atr(T, 14), L = p.lookback, n = T.n, z = new Float64Array(n).fill(NaN);
    for (let k = L; k < n; k++) if (a[k] > 0) z[k] = (T.c[k] - T.c[k - L]) / (a[k] * Math.sqrt(L));
    return { T, onClose: (k) => { if (k < 1 || Number.isNaN(z[k]) || Number.isNaN(z[k - 1])) return null;
      if (z[k] >= p.minZ && z[k - 1] < p.minZ) return { dir: 1 }; if (z[k] <= -p.minZ && z[k - 1] > -p.minZ) return { dir: -1 }; return null; } }; } });

// 20. Stochastic cross with trend filter: %K crosses %D out of an oversold/overbought zone in the direction of a long EMA.
const stochTrend = define({ id: 'stoch_trend', name: 'Stochastic cross with trend filter', family: 'trend', tfs: [[15], [30], [60]],
  defaults: { tf: 30, kLen: 14, dLen: 3, os: 25, trendEma: 100 },
  space: { kLen: { type: 'cat', values: [9, 14, 21] }, os: { type: 'cat', values: [15, 20, 25, 30] }, trendEma: { type: 'cat', values: [50, 100, 200] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), st = ctx.stoch(T, p.kLen, p.dLen), e = ctx.ema(T, p.trendEma);
    return { T, onClose: (k) => { if (k < 1 || Number.isNaN(e[k]) || Number.isNaN(st.d[k]) || Number.isNaN(st.d[k - 1])) return null; const K = st.k, D = st.d;
      if (T.c[k] > e[k] && K[k - 1] <= D[k - 1] && K[k] > D[k] && Math.min(K[k - 1], D[k - 1]) < p.os) return { dir: 1 };
      if (T.c[k] < e[k] && K[k - 1] >= D[k - 1] && K[k] < D[k] && Math.max(K[k - 1], D[k - 1]) > 100 - p.os) return { dir: -1 }; return null; } }; } });

// 21. Ichimoku Tenkan/Kijun cross with cloud filter. The cloud at bar k is built from values computed `kijun` bars EARLIER (the standard forward displacement), so it is causal.
const ichimoku = define({ id: 'ichimoku_tk', name: 'Ichimoku TK cross + cloud', family: 'trend', tfs: [[30], [60], [240]],
  defaults: { tf: 60, tenkan: 9, kijun: 26, exit: { stopMode: 'atr', stopAtr: 2, tpMode: 'rr', rr: 2 } },
  space: { tenkan: { type: 'cat', values: [7, 9, 12] }, kijun: { type: 'cat', values: [22, 26, 34] } },
  setup(ctx, p) { const T = ctx.tf(p.tf); if (p.tenkan >= p.kijun) return noSig(T); const n = T.n, mid = (len) => { const hh = I.rollingMax(T.h, len), ll = I.rollingMin(T.l, len), o = new Float64Array(n); for (let i = 0; i < n; i++) o[i] = (hh[i] + ll[i]) / 2; return o; };
    const tk = mid(p.tenkan), kj = mid(p.kijun), sb = mid(p.kijun * 2), sh = p.kijun;   // senkou B period = 2 x kijun (52 for the classic 26)
    return { T, onClose: (k) => { if (k < sh + 1 || Number.isNaN(tk[k]) || Number.isNaN(kj[k]) || Number.isNaN(tk[k - 1]) || Number.isNaN(kj[k - 1])) return null;
      const A = (tk[k - sh] + kj[k - sh]) / 2, B = sb[k - sh]; if (Number.isNaN(A) || Number.isNaN(B)) return null; const top = Math.max(A, B), bot = Math.min(A, B);
      if (tk[k - 1] <= kj[k - 1] && tk[k] > kj[k] && T.c[k] > top) return { dir: 1 }; if (tk[k - 1] >= kj[k - 1] && tk[k] < kj[k] && T.c[k] < bot) return { dir: -1 }; return null; } }; } });

// 22. NR7 breakout: after the narrowest-range bar of the last N bars, trade the first close beyond its high/low (optionally with a trend filter). Stop = far side of the NR bar.
const nr7 = define({ id: 'nr7_breakout', name: 'NR7 narrow-range breakout', family: 'volatility', tfs: [[15], [30], [60], [240]],
  defaults: { tf: 60, nr: 7, bufferPips: 0.5, trendEma: 50, exit: { stopMode: 'signal', tpMode: 'rr', rr: 1.5 } },
  space: { nr: { type: 'cat', values: [4, 7, 10] }, bufferPips: { type: 'cat', values: [0, 0.5, 1] }, trendEma: { type: 'cat', values: [0, 50, 100] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), n = T.n, pip = ctx.pip, buf = p.bufferPips * pip, e = p.trendEma > 0 ? ctx.ema(T, p.trendEma) : null, isNr = new Uint8Array(n);
    for (let k = p.nr - 1; k < n; k++) { const r = T.h[k] - T.l[k]; let ok = r > 0; for (let j = k - p.nr + 1; j < k && ok; j++) if (T.h[j] - T.l[j] < r) ok = false; isNr[k] = ok ? 1 : 0; }
    return { T, onClose: (k) => { if (k < 1 || !isNr[k - 1]) return null; const hi = T.h[k - 1], lo = T.l[k - 1];
      if (T.c[k] > hi + buf && (!e || T.c[k] > e[k])) return { dir: 1, stopPips: (T.c[k] - lo) / pip + p.bufferPips };
      if (T.c[k] < lo - buf && (!e || T.c[k] < e[k])) return { dir: -1, stopPips: (hi - T.c[k]) / pip + p.bufferPips }; return null; } }; } });

module.exports = [supertrend, rsi2, tsmom, stochTrend, ichimoku, nr7];
