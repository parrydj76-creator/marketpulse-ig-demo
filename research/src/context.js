'use strict';
const I = require('./indicators');
const { PAIRS, resample } = require('./candles');
// Per-series context: lazily resampled timeframes + memoised indicators (bounded cache to protect memory).
class Ctx {
  constructor(S, opts = {}) { this.S = S; this.pair = S.pair; this.pip = PAIRS[S.pair].pip; this.opts = opts; this.universe = opts.universe || null; this._tf = new Map(); }
  uni(pair) { if (pair === this.pair) return this; this._u = this._u || new Map(); let c = this._u.get(pair); if (!c) { c = new Ctx(this.universe[pair], { ...this.opts, universe: null }); this._u.set(pair, c); } return c; }
  tf(min) { let T = this._tf.get(min); if (!T) { T = resample(this.S, min, { dayStartHourUtc: this.opts.dayStartHourUtc ?? 22 }); this._tf.set(min, T); } return T; }
  memo(T, key, fn) { let v = T.cache.get(key); if (v === undefined) { v = fn(); T.cache.set(key, v); if (T.cache.size > 120) { let i = 0; for (const k of T.cache.keys()) { if (i++ >= 40) break; T.cache.delete(k); } } } return v; }
  ema(T, p) { return this.memo(T, 'ema' + p, () => I.ema(T.c, p)); }
  sma(T, p) { return this.memo(T, 'sma' + p, () => I.sma(T.c, p)); }
  rsi(T, p) { return this.memo(T, 'rsi' + p, () => I.rsi(T.c, p)); }
  atr(T, p) { return this.memo(T, 'atr' + p, () => I.atr(T.h, T.l, T.c, p)); }
  adx(T, p) { return this.memo(T, 'adx' + p, () => I.adx(T.h, T.l, T.c, p)); }
  macd(T, f, s, g) { return this.memo(T, `macd${f}.${s}.${g}`, () => I.macd(T.c, f, s, g)); }
  bb(T, p, k) { return this.memo(T, `bb${p}.${k}`, () => I.bollinger(T.c, p, k)); }
  don(T, p, ex) { return this.memo(T, `don${p}.${ex ? 1 : 0}`, () => I.donchian(T.h, T.l, p, ex)); }
  stoch(T, k, d) { return this.memo(T, `st${k}.${d}`, () => I.stoch(T.h, T.l, T.c, k, d)); }
  z(T, p) { return this.memo(T, 'z' + p, () => I.zscore(T.c, p)); }
  piv(T, k) { return this.memo(T, 'piv' + k, () => I.pivots(T.h, T.l, k)); }
  pctRank(T, key, arr, w) { return this.memo(T, 'pr' + key + w, () => I.percentRank(arr, w)); }
  er(T, p) { return this.memo(T, 'er' + p, () => I.efficiencyRatio(T.c, p)); }
}
module.exports = { Ctx };
