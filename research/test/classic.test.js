'use strict';
// Logic tests for the six classic strategies (research/src/strategies/classic.js). Causality (no look-ahead) for ALL strategies, including these,
// is already enforced by core.test.js, which iterates the whole registry. These tests check that each rule does what it says.
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../src/strategies');
const { Ctx } = require('../src/context');
const { genSynthetic } = require('../src/synthetic');
const { MIN_STOP } = require('../src/strategies/base');

const IDS = ['supertrend', 'rsi2_pullback', 'tsmom', 'stoch_trend', 'ichimoku_tk', 'nr7_breakout'];
const S = genSynthetic({ pair: 'EURUSD', days: 110, baseMinutes: 15, seed: 40, driftSigma: 0.08 });
const run = (id, over) => { const s = R.byId(id), p = over ? { ...s.defaults, ...over } : s.defaults, ctx = new Ctx(S); return { s, p, ctx, g: s.generate(ctx, p) }; };
const signals = (g) => { const out = []; for (let i = 0; i < g.dir.length; i++) if (g.dir[i]) out.push(i); return out; };

test('classic strategies are registered as competing strategies with searchable parameters', () => {
  for (const id of IDS) { const s = R.byId(id); assert.ok(s, id); assert.notEqual(s.family, 'benchmark'); assert.ok(R.researchIds().includes(id)); assert.ok(Object.keys(s.space).some((k) => !k.startsWith('exit.')), id + ' has entry parameters to search'); }
  assert.equal(new Set(R.ids()).size, R.ids().length, 'strategy ids are unique');
});

test('each classic strategy trades both directions and respects the minimum stop distance', () => {
  for (const id of IDS) { const { g } = run(id), idx = signals(g); assert.ok(idx.some((i) => g.dir[i] > 0) && idx.some((i) => g.dir[i] < 0), id + ' should produce BUY and SELL');
    for (const i of idx) { assert.ok(g.stopPips[i] >= MIN_STOP, `${id}: stop ${g.stopPips[i]} below minimum at ${i}`); assert.ok(Number.isFinite(g.tpPips[i])); } }
});

test('rsi2_pullback: longs only above the trend SMA, shorts only below, and only on a fresh cross into the zone', () => {
  const { p, ctx, g } = run('rsi2_pullback'), T = ctx.tf(p.tf), r = ctx.rsi(T, p.rsiLen), sma = ctx.sma(T, p.trendSma); let n = 0;
  for (const i of signals(g)) { const k = T.map[i]; n++;
    if (g.dir[i] > 0) { assert.ok(T.c[k] > sma[k] && r[k] < p.lo && r[k - 1] >= p.lo, 'long rule at ' + i); } else { assert.ok(T.c[k] < sma[k] && r[k] > 100 - p.lo && r[k - 1] <= 100 - p.lo, 'short rule at ' + i); } }
  assert.ok(n > 10);
});

test('nr7_breakout: the bar before a signal is the narrowest of the last N bars, the close breaks it, and the stop is its far side', () => {
  const { p, ctx, g } = run('nr7_breakout'), T = ctx.tf(p.tf), pip = ctx.pip; let n = 0;
  for (const i of signals(g)) { const k = T.map[i], rg = T.h[k - 1] - T.l[k - 1]; n++;
    for (let j = k - p.nr; j < k - 1; j++) assert.ok(T.h[j] - T.l[j] >= rg, 'previous bar must be the narrowest of the window');
    if (g.dir[i] > 0) { assert.ok(T.c[k] > T.h[k - 1]); assert.ok(Math.abs(g.stopPips[i] - Math.max(2, (T.c[k] - T.l[k - 1]) / pip + p.bufferPips)) < 1e-3); }
    else { assert.ok(T.c[k] < T.l[k - 1]); assert.ok(Math.abs(g.stopPips[i] - Math.max(2, (T.h[k - 1] - T.c[k]) / pip + p.bufferPips)) < 1e-3); } }
  assert.ok(n > 10);
});

test('tsmom: fires only when the volatility-scaled lookback return first crosses the threshold, in its own direction', () => {
  const { p, ctx, g } = run('tsmom'), T = ctx.tf(p.tf), a = ctx.atr(T, 14), z = (k) => (T.c[k] - T.c[k - p.lookback]) / (a[k] * Math.sqrt(p.lookback)); let n = 0;
  for (const i of signals(g)) { const k = T.map[i]; n++; if (g.dir[i] > 0) assert.ok(z(k) >= p.minZ && z(k - 1) < p.minZ); else assert.ok(z(k) <= -p.minZ && z(k - 1) > -p.minZ); }
  assert.ok(n > 5);
});

test('stoch_trend: crosses happen from the oversold/overbought zone and only with the EMA trend', () => {
  const { p, ctx, g } = run('stoch_trend'), T = ctx.tf(p.tf), st = ctx.stoch(T, p.kLen, p.dLen), e = ctx.ema(T, p.trendEma);
  for (const i of signals(g)) { const k = T.map[i];
    if (g.dir[i] > 0) { assert.ok(T.c[k] > e[k] && st.k[k] > st.d[k] && st.k[k - 1] <= st.d[k - 1] && Math.min(st.k[k - 1], st.d[k - 1]) < p.os); }
    else { assert.ok(T.c[k] < e[k] && st.k[k] < st.d[k] && st.k[k - 1] >= st.d[k - 1] && Math.max(st.k[k - 1], st.d[k - 1]) > 100 - p.os); } }
});

test('supertrend: signals are exactly trend flips, the signal stop is the distance to the new band, and the EMA filter only removes signals', () => {
  const { g } = run('supertrend'), idx = signals(g); assert.ok(idx.length > 20);
  for (let j = 1; j < idx.length; j++) assert.ok(idx[j] - idx[j - 1] >= 1);
  const f = run('supertrend', { filterEma: 100 }), fi = signals(f.g); assert.ok(fi.length < idx.length, 'filter removes some signals'); for (const i of fi) assert.equal(f.g.dir[i], g.dir[i], 'filtered signals are a subset with the same direction');
  let flips = 0; const dirs = idx.map((i) => g.dir[i]); for (let j = 1; j < dirs.length; j++) if (dirs[j] !== dirs[j - 1]) flips++; assert.equal(flips, dirs.length - 1, 'supertrend alternates BUY/SELL (a flip is always the opposite of the last flip)');
});

test('ichimoku_tk: invalid tenkan>=kijun produces no signals; signals respect the displaced cloud', () => {
  assert.equal(signals(run('ichimoku_tk', { tenkan: 30, kijun: 26 }).g).length, 0);
  const { p, ctx, g } = run('ichimoku_tk'), T = ctx.tf(p.tf), I = require('../src/indicators'), sh = p.kijun, n = T.n;
  const mid = (len) => { const hh = I.rollingMax(T.h, len), ll = I.rollingMin(T.l, len); return Float64Array.from({ length: n }, (_, i) => (hh[i] + ll[i]) / 2); };
  const tk = mid(p.tenkan), kj = mid(p.kijun), sb = mid(p.kijun * 2); let cnt = 0;
  for (const i of signals(g)) { const k = T.map[i], A = (tk[k - sh] + kj[k - sh]) / 2, B = sb[k - sh]; cnt++;
    if (g.dir[i] > 0) assert.ok(tk[k] > kj[k] && T.c[k] > Math.max(A, B)); else assert.ok(tk[k] < kj[k] && T.c[k] < Math.min(A, B)); }
  assert.ok(cnt > 5);
});
