'use strict';
const { define } = require('./base');
const noSig = (T) => ({ T, onClose: () => null });
const bad = (p) => p.htf && p.htf < p.tf;

// 0. Benchmark: the live paper rule (EMA9/21 + RSI band on 5m, 12/18 pips, 3h time exit). RSI is Wilder-14 here (live code uses a 30-bar simple variant).
const baseline = define({ id: 'baseline_v2000', name: 'Benchmark: live paper rule', family: 'benchmark', noExitSpace: true, tfs: [[5]],
  defaults: { tf: 5, emaFast: 9, emaSlow: 21, rsiLen: 14, rsiLoL: 52, rsiHiL: 68, rsiLoS: 32, rsiHiS: 48, exit: { stopMode: 'fixed', stopPips: 12, tpMode: 'fixed', tpPips: 18, maxHoldMinutes: 180 } }, space: {},
  setup(ctx, p) { const T = ctx.tf(p.tf), f = ctx.ema(T, p.emaFast), s = ctx.ema(T, p.emaSlow), r = ctx.rsi(T, p.rsiLen);
    return { T, onClose: (k) => (f[k] > s[k] && r[k] >= p.rsiLoL && r[k] <= p.rsiHiL ? { dir: 1 } : f[k] < s[k] && r[k] >= p.rsiLoS && r[k] <= p.rsiHiS ? { dir: -1 } : null) }; } });

// 1. Multi-timeframe trend following: higher-TF EMA trend + ADX define direction; entry-TF close crossing its EMA in that direction.
const mtf = define({ id: 'mtf_trend', name: 'Multi-timeframe trend following', family: 'trend', tfs: [[15, 240], [30, 240], [60, 1440]],
  defaults: { tf: 15, htf: 240, emaFast: 50, emaSlow: 200, adxMin: 20, entryEma: 20 },
  space: { emaFast: { type: 'int', min: 20, max: 80, step: 10 }, emaSlow: { type: 'int', min: 100, max: 250, step: 25 }, adxMin: { type: 'int', min: 15, max: 30, step: 5 }, entryEma: { type: 'int', min: 10, max: 40, step: 5 } },
  setup(ctx, p) { if (bad(p)) return noSig(ctx.tf(p.tf)); const T = ctx.tf(p.tf), H = ctx.tf(p.htf), c = T.c, e = ctx.ema(T, p.entryEma), hf = ctx.ema(H, p.emaFast), hs = ctx.ema(H, p.emaSlow), ad = ctx.adx(H, 14).adx;
    return { T, onClose: (k, i) => { const hk = H.map[i]; if (hk < 0) return null; const up = hf[hk] > hs[hk] && H.c[hk] > hf[hk] && ad[hk] >= p.adxMin, dn = hf[hk] < hs[hk] && H.c[hk] < hf[hk] && ad[hk] >= p.adxMin;
      if (up && c[k - 1] <= e[k - 1] && c[k] > e[k]) return { dir: 1 }; if (dn && c[k - 1] >= e[k - 1] && c[k] < e[k]) return { dir: -1 }; return null; } }; } });

// 2. EMA crossover with momentum confirmation (RSI band + MACD histogram sign).
const emaCross = define({ id: 'ema_cross_mom', name: 'EMA crossover + momentum confirmation', family: 'trend', tfs: [[15], [30], [60]],
  defaults: { tf: 15, fast: 9, slow: 21, rsiLen: 14, rsiMin: 50, rsiMax: 70, macdConfirm: true },
  space: { fast: { type: 'int', min: 5, max: 15, step: 1 }, slow: { type: 'int', min: 18, max: 50, step: 4 }, rsiMin: { type: 'int', min: 45, max: 55, step: 5 }, rsiMax: { type: 'int', min: 65, max: 80, step: 5 }, macdConfirm: { type: 'cat', values: [true, false] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), f = ctx.ema(T, p.fast), s = ctx.ema(T, p.slow), r = ctx.rsi(T, p.rsiLen), m = ctx.macd(T, 12, 26, 9);
    return { T, onClose: (k) => { const up = f[k - 1] <= s[k - 1] && f[k] > s[k], dn = f[k - 1] >= s[k - 1] && f[k] < s[k];
      if (up && r[k] >= p.rsiMin && r[k] <= p.rsiMax && (!p.macdConfirm || m.hist[k] > 0)) return { dir: 1 };
      if (dn && r[k] <= 100 - p.rsiMin && r[k] >= 100 - p.rsiMax && (!p.macdConfirm || m.hist[k] < 0)) return { dir: -1 }; return null; } }; } });

// 7. MACD momentum: signal-line cross with rising histogram, aligned with a higher-timeframe EMA filter.
const macdMom = define({ id: 'macd_mom', name: 'MACD momentum', family: 'momentum', tfs: [[15, 240], [30, 240], [60, 1440]],
  defaults: { tf: 15, htf: 240, fast: 12, slow: 26, sig: 9, htfEma: 100, zeroSide: 'any' },
  space: { fast: { type: 'int', min: 8, max: 16, step: 2 }, slow: { type: 'int', min: 20, max: 34, step: 2 }, sig: { type: 'int', min: 6, max: 12, step: 3 }, htfEma: { type: 'int', min: 50, max: 200, step: 50 }, zeroSide: { type: 'cat', values: ['any', 'opposite'] } },
  setup(ctx, p) { if (bad(p)) return noSig(ctx.tf(p.tf)); const T = ctx.tf(p.tf), H = ctx.tf(p.htf), m = ctx.macd(T, p.fast, p.slow, p.sig), he = ctx.ema(H, p.htfEma);
    return { T, onClose: (k, i) => { const hk = H.map[i]; if (hk < 0) return null; const up = m.macd[k - 1] <= m.signal[k - 1] && m.macd[k] > m.signal[k] && m.hist[k] > m.hist[k - 1], dn = m.macd[k - 1] >= m.signal[k - 1] && m.macd[k] < m.signal[k] && m.hist[k] < m.hist[k - 1];
      if (up && H.c[hk] > he[hk] && (p.zeroSide === 'any' || m.macd[k] < 0)) return { dir: 1 }; if (dn && H.c[hk] < he[hk] && (p.zeroSide === 'any' || m.macd[k] > 0)) return { dir: -1 }; return null; } }; } });

// 11. Trend pullback continuation: higher-TF trend, entry when RSI recovers from a pullback and price is back above/below the pullback EMA.
const pullback = define({ id: 'trend_pullback', name: 'Trend pullback continuation', family: 'trend', tfs: [[15, 60], [30, 240], [60, 240]],
  defaults: { tf: 15, htf: 60, trendFast: 20, trendSlow: 50, pullEma: 20, rsiLen: 14, rsiPull: 40, adxMin: 18 },
  space: { trendFast: { type: 'int', min: 15, max: 30, step: 5 }, trendSlow: { type: 'int', min: 40, max: 100, step: 20 }, pullEma: { type: 'int', min: 10, max: 30, step: 5 }, rsiPull: { type: 'int', min: 30, max: 45, step: 5 }, adxMin: { type: 'int', min: 15, max: 25, step: 5 } },
  setup(ctx, p) { if (bad(p)) return noSig(ctx.tf(p.tf)); const T = ctx.tf(p.tf), H = ctx.tf(p.htf), r = ctx.rsi(T, p.rsiLen), pe = ctx.ema(T, p.pullEma), hf = ctx.ema(H, p.trendFast), hs = ctx.ema(H, p.trendSlow), ad = ctx.adx(H, 14).adx;
    return { T, onClose: (k, i) => { const hk = H.map[i]; if (hk < 0) return null; const up = hf[hk] > hs[hk] && H.c[hk] > hs[hk] && ad[hk] >= p.adxMin, dn = hf[hk] < hs[hk] && H.c[hk] < hs[hk] && ad[hk] >= p.adxMin;
      if (up && r[k - 1] < p.rsiPull && r[k] >= p.rsiPull && T.c[k] > pe[k]) return { dir: 1 }; if (dn && r[k - 1] > 100 - p.rsiPull && r[k] <= 100 - p.rsiPull && T.c[k] < pe[k]) return { dir: -1 }; return null; } }; } });
module.exports = [baseline, mtf, emaCross, macdMom, pullback];
