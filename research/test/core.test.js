'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const I = require('../src/indicators');
const { Series, seriesFromRows, resample, pipValueGbp, PAIRS } = require('../src/candles');
const { Ctx } = require('../src/context');
const { genSynthetic } = require('../src/synthetic');
const R = require('../src/strategies');
const { Calendar } = require('../src/calendar');
const { computeRegimes, REGIMES } = require('../src/regime');
const { mulberry32, randn } = require('../src/util');

const eqNaN = (a, b, tol = 1e-12) => { assert.equal(a.length, b.length); for (let i = 0; i < a.length; i++) { if (Number.isNaN(a[i]) || Number.isNaN(b[i])) assert.equal(Number.isNaN(a[i]), Number.isNaN(b[i]), `NaN mismatch at ${i}`); else assert.ok(Math.abs(a[i] - b[i]) <= tol, `idx ${i}: ${a[i]} vs ${b[i]}`); } };
const walk = (n, seed = 1) => { const r = mulberry32(seed), c = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n); let p = 100; for (let i = 0; i < n; i++) { const o = p; p *= Math.exp(0.004 * randn(r)); c[i] = p; h[i] = Math.max(o, p) * (1 + 0.002 * r()); l[i] = Math.min(o, p) * (1 - 0.002 * r()); } return { c, h, l }; };

test('indicators match straightforward reference implementations', () => {
  assert.deepEqual(Array.from(I.sma(Float64Array.from([1, 2, 3, 4, 5]), 3)).map((x) => (Number.isNaN(x) ? null : x)), [null, null, 2, 3, 4]);
  const { c, h, l } = walk(400);
  // RSI: independent Wilder implementation
  const p = 14, ref = new Array(c.length).fill(NaN); let g = 0, ls = 0; for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; d > 0 ? (g += d) : (ls -= d); } g /= p; ls /= p; ref[p] = 100 - 100 / (1 + g / ls);
  for (let i = p + 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * 13 + Math.max(d, 0)) / 14; ls = (ls * 13 + Math.max(-d, 0)) / 14; ref[i] = 100 - 100 / (1 + g / ls); }
  eqNaN(I.rsi(c, 14), Float64Array.from(ref), 1e-9);
  const bb = I.bollinger(c, 20, 2); for (const i of [30, 200, 399]) { const w = Array.from(c.subarray(i - 19, i + 1)), m = w.reduce((a, b) => a + b) / 20, sd = Math.sqrt(w.reduce((a, b) => a + (b - m) ** 2, 0) / 20); assert.ok(Math.abs(bb.upper[i] - (m + 2 * sd)) < 1e-9); }
  const rm = I.rollingMax(h, 10), ex = I.rollingMax(h, 10, true); for (const i of [15, 100, 399]) { assert.equal(rm[i], Math.max(...h.subarray(i - 9, i + 1))); assert.equal(ex[i], Math.max(...h.subarray(i - 10, i))); }
  const k = I.atr(Float64Array.from([2, 2, 2, 2, 2, 2]), Float64Array.from([1, 1, 1, 1, 1, 1]), Float64Array.from([1.5, 1.5, 1.5, 1.5, 1.5, 1.5]), 3); assert.equal(k[5], 1);
  const up = Float64Array.from({ length: 200 }, (_, i) => 100 + i), a = I.adx(up.map((x) => x + 0.5), up.map((x) => x - 0.5), up, 14); assert.ok(a.adx[199] > 90 && a.pdi[199] > a.mdi[199]);
});

test('NO LOOK-AHEAD: every indicator is causal (prefix of full-series output == output on truncated series)', () => {
  const { c, h, l } = walk(700, 5), cut = 450, T = (a) => a.subarray(0, cut);
  const pairs = { sma: [I.sma(c, 20), I.sma(T(c), 20)], ema: [I.ema(c, 21), I.ema(T(c), 21)], rsi: [I.rsi(c, 14), I.rsi(T(c), 14)], atr: [I.atr(h, l, c, 14), I.atr(T(h), T(l), T(c), 14)],
    adx: [I.adx(h, l, c, 14).adx, I.adx(T(h), T(l), T(c), 14).adx], macd: [I.macd(c).hist, I.macd(T(c)).hist], bb: [I.bollinger(c, 20, 2).width, I.bollinger(T(c), 20, 2).width],
    don: [I.donchian(h, l, 20, true).upper, I.donchian(T(h), T(l), 20, true).upper], stoch: [I.stoch(h, l, c).d, I.stoch(T(h), T(l), T(c)).d], z: [I.zscore(c, 50), I.zscore(T(c), 50)],
    pr: [I.percentRank(c, 100), I.percentRank(T(c), 100)], er: [I.efficiencyRatio(c, 20), I.efficiencyRatio(T(c), 20)], pivH: [I.pivots(h, l, 3).high, I.pivots(T(h), T(l), 3).high], pivL: [I.pivots(h, l, 3).low, I.pivots(T(h), T(l), 3).low] };
  for (const [name, [full, trunc]] of Object.entries(pairs)) { try { eqNaN(full.subarray(0, cut), trunc, 1e-9); } catch (e) { assert.fail(`${name} is not causal: ${e.message}`); } }
});

test('resampling: higher-TF candles are only visible after they close; OHLC aggregation is exact', () => {
  const S = genSynthetic({ days: 14, baseMinutes: 15, seed: 2 }), T = resample(S, 60), m = S.mid;
  for (let i = 0; i < S.n; i++) { const ct = S.t[i] + S.baseMs, k = T.map[i]; if (k >= 0) assert.ok(T.closeT[k] <= ct, 'visible candle must be complete'); if (k + 1 < T.n) assert.ok(T.closeT[k + 1] > ct, 'next candle must not be complete yet'); }
  const k = 50, lo = S.lowerBound(T.t[k]), hi = S.lowerBound(T.t[k] + 3600000); assert.equal(T.o[k], m.o[lo]); assert.equal(T.c[k], m.c[hi - 1]); assert.equal(T.h[k], Math.max(...m.h.subarray(lo, hi))); assert.equal(T.l[k], Math.min(...m.l.subarray(lo, hi)));
  const D = resample(S, 1440); assert.equal(D.t[1] % 86400000, 22 * 3600000, 'FX day starts 22:00 UTC'); assert.throws(() => resample(S, 20), /not a multiple/);
  const same = resample(S, 15); assert.ok(same.newClose.every((x) => x === 1) && same.map[10] === 10);
});

test('GBP conversion reproduces IG-observed pip value (about 7.68 GBP per pip per 1.0 size on EURUSD)', () => {
  assert.ok(Math.abs(pipValueGbp('EURUSD', 1.0962, 1.3125) - 7.62) < 0.01);
  assert.ok(Math.abs(pipValueGbp('USDJPY', 150, 1.3) - (1000 / 150 / 1.3)) < 1e-9);
  assert.ok(Math.abs(pipValueGbp('USDCAD', 1.35, 1.3) - 10 / 1.35 / 1.3) < 1e-9);
});

// ---------- strategies: truncation test ----------
const DAYS = 110, PAIRS7 = Object.keys(PAIRS);
const universeFull = Object.fromEntries(PAIRS7.map((p, i) => [p, genSynthetic({ pair: p, days: DAYS, baseMinutes: 15, seed: 40 + i, driftSigma: 0.08 })]));
const cutAt = (cutMs) => { const S = universeFull.EURUSD.slice(0, universeFull.EURUSD.lowerBound(cutMs)); const U = Object.fromEntries(PAIRS7.map((p) => [p, universeFull[p].slice(0, universeFull[p].lowerBound(cutMs))])); return { S, U }; };
const members = [{ id: 'ema_cross_mom' }, { id: 'donchian_breakout' }, { id: 'macd_mom' }];
for (const s of R.LIST.filter((x) => x.id !== 'baseline_v2000')) {
  test(`NO LOOK-AHEAD: strategy "${s.id}" signals are unchanged when the future is removed`, () => {
    const full = universeFull.EURUSD, p = s.id === 'ensemble' ? { ...s.defaults, members, minVotes: 1 } : s.defaults;
    const gFull = s.generate(new Ctx(full, { universe: universeFull }), p);
    let total = 0;
    for (const frac of [0.55, 0.8]) { const cutMs = full.t[Math.floor(full.n * frac)], { S, U } = cutAt(cutMs), g = s.generate(new Ctx(S, { universe: U }), p);
      for (let i = 0; i < S.n; i++) { assert.equal(g.dir[i], gFull.dir[i], `${s.id}: signal differs at bar ${i}`); if (g.dir[i]) { total++; assert.ok(Math.abs(g.stopPips[i] - gFull.stopPips[i]) < 1e-3 && Math.abs(g.tpPips[i] - gFull.tpPips[i]) < 1e-3, `${s.id}: stop/tp differ at ${i}`); } } }
    if (s.id !== 'trend_pullback') assert.ok(total > 0, `${s.id}: produced no signals so the test proved nothing`);
  });
}
test('baseline (live paper rule) is causal on a 5-minute series', () => {
  const S = genSynthetic({ days: 40, baseMinutes: 5, seed: 8 }), s = R.byId('baseline_v2000'), g = s.generate(new Ctx(S), s.defaults), cut = Math.floor(S.n * 0.7), g2 = s.generate(new Ctx(S.slice(0, cut)), s.defaults);
  for (let i = 0; i < cut; i++) assert.equal(g2.dir[i], g.dir[i]); assert.ok(g.dir.some((x) => x));
});

test('market regimes are causal, cover multiple states, and the calendar blocks NFP windows', () => {
  const S = genSynthetic({ days: 220, baseMinutes: 15, seed: 11, driftSigma: 0.12 }), cut = Math.floor(S.n * 0.7);
  const a = computeRegimes(new Ctx(S)), b = computeRegimes(new Ctx(S.slice(0, cut)));
  for (let i = 0; i < cut; i++) assert.equal(b[i], a[i], `regime differs at ${i}`);
  const seen = new Set(Array.from(a).map((x) => REGIMES[x])); assert.ok(seen.size >= 4, 'multiple regimes expected, saw ' + [...seen]);
  const cal = new Calendar();
  assert.ok(cal.blackout(Date.UTC(2026, 10, 6, 13, 40)), 'NFP 6 Nov 2026 13:30 UTC (US standard time)');
  assert.ok(cal.blackout(Date.UTC(2026, 6, 3, 12, 40)), 'NFP 3 Jul 2026 12:30 UTC (US daylight time)');
  assert.equal(cal.blackout(Date.UTC(2026, 10, 6, 17, 0)), null); assert.match(cal.coverage, /partial/i);
});

test('economic calendar: imported events (FOMC/CPI/...) join the NFP rule, apply to regimes, and are loaded identically by research and shadow', async () => {
  const { MemDocStore } = require('../src/store'), { loadCalendar } = require('../src/tournament'), store = new MemDocStore();
  assert.match((await loadCalendar(store)).coverage, /NFP_RULE_ONLY/);
  const fomc = Date.UTC(2026, 11, 16, 19, 0); await store.put('state', 'events', { events: [{ ts: fomc, currency: 'USD', impact: 'HIGH', title: 'FOMC rate decision' }, { ts: fomc + 86400000, currency: 'EUR', impact: 'LOW', title: 'minor' }] });
  const cal = await loadCalendar(store); assert.equal(cal.coverage, 'USER_EVENTS+NFP_RULE'); assert.equal(cal.blackout(fomc - 20 * 60000), 'FOMC rate decision'); assert.equal(cal.blackout(fomc + 50 * 60000), 'FOMC rate decision'); assert.equal(cal.blackout(fomc + 90 * 60000), null); assert.equal(cal.blackout(fomc + 86400000), null, 'LOW impact ignored');
  const S = genSynthetic({ days: 40, baseMinutes: 15, seed: 3, startMs: Date.UTC(2026, 11, 1) }), ctx = new Ctx(S), reg = computeRegimes(ctx, cal), i = S.lowerBound(fomc - 5 * 60000); assert.equal(REGIMES[reg[i]], 'EVENT', 'bars inside the window are EVENT (never traded)');
});

test('drawdown gates are adjustable from the environment (recommended 10% / 0.5 by default; strict 5% / 0.2 restorable)', () => {
  const { gatesFromEnv, GATES } = require('../src/validation');
  assert.deepEqual(gatesFromEnv({}), { maxDDPct: 10, mcDdLimitProb: 0.5 });
  assert.deepEqual(gatesFromEnv({ RESEARCH_MAX_DD_PCT: '5', RESEARCH_MC_DD_PROB: '0.2' }), { maxDDPct: 5, mcDdLimitProb: 0.2 });
  assert.deepEqual(gatesFromEnv({ RESEARCH_MAX_DD_PCT: 'junk', RESEARCH_MC_DD_PROB: '' }), { maxDDPct: 10, mcDdLimitProb: 0.5 }, 'bad values fall back safely');
  assert.equal(GATES.maxDDPct, 5, 'library default stays strict');
});
