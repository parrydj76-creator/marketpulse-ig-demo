'use strict';
const { mulberry32, hashObj, mean, std, normCdf } = require('./util');
const { setPath, getPath, paramsFor } = require('./strategies');
const { runBacktest } = require('./backtest');
const { computeMetrics } = require('./metrics');

// ---------- search spaces ----------
const specValues = (s) => (s.type === 'cat' ? s.values : s.type === 'int' ? Array.from({ length: Math.floor((s.max - s.min) / s.step) + 1 }, (_, i) => s.min + i * s.step) : null);
const keysOf = (space) => Object.keys(space);
function randomPoint(space, rng) { const pt = {}; for (const k of keysOf(space)) { const s = space[k]; if (s.type === 'float') pt[k] = s.min + rng() * (s.max - s.min); else { const v = specValues(s); pt[k] = v[Math.floor(rng() * v.length)]; } } return pt; }
function gridPoints(space, max = 5000) { let pts = [{}]; for (const k of keysOf(space)) { const v = specValues(space[k]); if (!v) continue; const nx = []; for (const p of pts) for (const x of v) nx.push({ ...p, [k]: x }); pts = nx; if (pts.length > max) break; } return pts.slice(0, max); }
const applyPoint = (base, pt) => { let p = base; for (const [k, v] of Object.entries(pt)) p = setPath(p, k, v); return p; };

// Simple Tree-structured Parzen Estimator ("Bayesian-style" sequential optimisation). Good/bad split at the top 25% of observed scores.
function tpeSuggest(space, obs, rng) {
  const sorted = [...obs].sort((a, b) => b.score - a.score), nGood = Math.max(2, Math.ceil(sorted.length * 0.25)), good = sorted.slice(0, nGood), bad = sorted.slice(nGood), pt = {};
  for (const k of keysOf(space)) { const s = space[k]; let vals = specValues(s);
    if (s.type === 'float') { const span = s.max - s.min, bw = span * 0.15, dens = (set, x) => set.reduce((a, o) => a + Math.exp(-0.5 * ((x - o.pt[k]) / bw) ** 2), 1e-3) / (set.length + 1);
      let best = null, bs = -Infinity; for (let c = 0; c < 24; c++) { const src = good[Math.floor(rng() * good.length)], x = Math.min(s.max, Math.max(s.min, src.pt[k] + (rng() - 0.5) * 2 * bw)), r = dens(good, x) / dens(bad, x); if (r > bs) { bs = r; best = x; } } pt[k] = best; continue; }
    const cnt = (set, v) => (set.filter((o) => JSON.stringify(o.pt[k]) === JSON.stringify(v)).length + 1) / (set.length + vals.length);
    let best = vals[0], bs = -Infinity; for (const v of vals) { const r = cnt(good, v) / cnt(bad, v) * (0.9 + 0.2 * rng()); if (r > bs) { bs = r; best = v; } } pt[k] = best; }
  return pt;
}

// ---------- objective: penalise drawdown, instability, costs and small samples; never raw profit ----------
const OBJ = { minTrades: 40, nCap: 400, ddPenalty: 1.0, ddRefGbp: 500, costPenalty: 0.5 };
function scoreOf(m, o = OBJ) {
  if (!m || m.n < o.minTrades) return -1e6 + (m ? m.n : 0);
  const sdR = m.sdR, t = sdR > 0 ? (m.expectancyR / sdR) * Math.sqrt(m.n) : 0;               // t-statistic of mean R (net of costs): rewards edge AND sample size
  const stab = 0.5 + 0.5 * (m.thirdsPositive ?? 0.5), dd = Math.min(0.9, o.ddPenalty * (m.maxDDGbp / o.ddRefGbp) * 0.25), cost = o.costPenalty * (m.costR ?? 0);
  return t * stab * (1 - dd) - cost;
}
// run a backtest on [a,b) and return light metrics + trades
function evaluate(env, p, range, cfgOver = {}) {
  const res = runBacktest({ ctx: env.ctx, strat: env.strat, p, cfg: { ...env.cfg, ...cfgOver }, range, regimes: env.regimes, calendar: env.calendar, gbp: env.gbp });
  const tr = res.trades, m = computeMetrics(tr, { capital: env.cfg.capital || 10000 }); const rs = tr.map((t) => t.r);
  m.sdR = rs.length > 1 ? std(rs) : 0; m.costR = tr.length ? mean(tr.map((t) => (t.spreadPips + (cfgOver.slippagePips ?? env.cfg.slippagePips ?? 0.2) * 2) / t.stopPips)) : 0;
  const third = Math.max(1, Math.floor((range[1] - range[0]) / 3)); let pos = 0; for (let k = 0; k < 3; k++) { const lo = range[0] + k * third, hi = k === 2 ? range[1] : lo + third, s = tr.filter((t) => t.i0 >= lo && t.i0 < hi).reduce((a, t) => a + t.pnlGbp, 0); if (s > 0) pos++; } m.thirdsPositive = pos / 3;
  delete m.equity; delete m.drawdown; return { m, trades: tr, skips: res.skips };
}

// ---------- optimise on one range ----------
function optimise(env, range, { method = 'random', trials = 40, seed = 1, base, objective = OBJ, shouldStop } = {}) {
  const rng = mulberry32(seed), space = env.strat.space, cache = new Map(), obs = []; base = base || env.strat.defaults;
  const tryPt = (pt) => { const p = applyPoint(base, pt), key = hashObj(p); if (cache.has(key)) return cache.get(key); const { m } = evaluate(env, p, range), r = { pt, p, score: scoreOf(m, objective), n: m.n, expR: m.expectancyR, sr: m.sdR > 0 ? m.expectancyR / m.sdR : 0 }; cache.set(key, r); obs.push(r); return r; };
  tryPt({});                                                                              // always evaluate the defaults
  const pts = method === 'grid' ? gridPoints(space, trials) : null, nStart = Math.min(trials, Math.max(8, Math.floor(trials / 3)));
  for (let i = 0; i < trials; i++) { if (shouldStop && shouldStop()) break; let pt;
    if (method === 'grid') { if (i >= pts.length) break; pt = pts[i]; } else if (method === 'tpe' && obs.length >= nStart) pt = tpeSuggest(space, obs, rng); else pt = randomPoint(space, rng); tryPt(pt); }
  const best = obs.reduce((a, b) => (b.score > a.score ? b : a), obs[0]);
  return { best, evaluated: obs.length, scores: obs.map((o) => o.score).filter((s) => s > -1e5), srs: obs.filter((o) => o.n >= objective.minTrades).map((o) => o.sr) };
}

// ---------- walk-forward: select on train, judge ONLY on the following unseen test window (with an embargo gap) ----------
const BARS_PER_MONTH = (baseMin) => Math.round(21 * (1440 / baseMin));
function walkForward(env, range, { trainMonths = 12, testMonths = 3, embargoBars = 0, stepMonths, method = 'random', trials = 40, seed = 1, minTrainTrades = 40, optimiseParams = true, base, shouldStop } = {}) {
  const bpm = BARS_PER_MONTH(env.ctx.S.baseMinutes), tr = trainMonths * bpm, te = testMonths * bpm, step = (stepMonths || testMonths) * bpm, windows = [], oosTrades = [], allScores = [], allSrs = [], baseP = base || env.strat.defaults;
  for (let a = range[0], w = 0; a + tr + embargoBars + te <= range[1]; a += step, w++) {
    if (shouldStop && shouldStop()) break;
    const trainR = [a, a + tr], testR = [a + tr + embargoBars, a + tr + embargoBars + te]; let p = baseP, trainScore = null, trainN = 0;
    if (optimiseParams && Object.keys(env.strat.space).length) { const o = optimise(env, trainR, { method, trials, seed: seed + w, base: baseP, shouldStop }); p = o.best.p; trainScore = o.best.score; trainN = o.best.n; allScores.push(...o.scores); allSrs.push(...o.srs); }
    else { const { m } = evaluate(env, p, trainR); trainScore = scoreOf(m); trainN = m.n; }
    const skipped = trainN < minTrainTrades; let test = { m: { n: 0 }, trades: [] };
    if (!skipped) { test = evaluate(env, p, testR); oosTrades.push(...test.trades.map((t) => ({ ...t, window: w }))); }
    windows.push({ w, train: trainR, test: testR, trainScore, trainN, params: p, skipped, testN: test.m.n, testNet: test.m.net, testExpR: test.m.expectancyR });
  }
  return { windows, oosTrades, trialScores: allScores, trialSharpes: allSrs };
}
// re-run each window's chosen params under a cost stress (spread x, slippage x) WITHOUT re-optimising
function stressOOS(env, windows, { spreadMult = 2, slipMult = 2 } = {}) { const tr = []; for (const w of windows) { if (w.skipped) continue; tr.push(...evaluate(env, w.params, w.test, { spreadMult, slippagePips: (env.cfg.slippagePips ?? 0.2) * slipMult }).trades); } return tr; }

// ---------- expanding-window time-series cross-validation of FIXED params (with purge/embargo) ----------
function timeSeriesCV(env, p, range, { folds = 5, embargoBars = 0 } = {}) { const len = range[1] - range[0], seg = Math.floor(len / (folds + 1)), out = [];
  for (let f = 1; f <= folds; f++) { const a = range[0] + f * seg + embargoBars, b = f === folds ? range[1] : range[0] + (f + 1) * seg; if (b - a < 50) continue; const { m } = evaluate(env, p, [a, b]); out.push({ fold: f, n: m.n, expR: m.expectancyR, net: m.net, pf: m.profitFactor }); }
  const e = out.filter((x) => x.n >= 10).map((x) => x.expR); return { folds: out, positiveFrac: e.length ? e.filter((x) => x > 0).length / e.length : null, expRStd: e.length > 1 ? std(e) : null }; }

// ---------- parameter sensitivity: neighbours of the chosen point; a real edge sits on a plateau, an overfit one on a spike ----------
function sensitivity(env, p, range, { objective = OBJ } = {}) {
  const space = env.strat.space, baseEval = evaluate(env, p, range), baseScore = scoreOf(baseEval.m, objective), neigh = [];
  for (const k of keysOf(space)) { const s = space[k], cur = getPath(p, k); if (cur === undefined) continue; let vals = [];
    if (s.type === 'int') vals = [cur - s.step, cur + s.step].filter((v) => v >= s.min && v <= s.max); else if (s.type === 'float') vals = [cur * 0.8, cur * 1.2];
    else { const i = s.values.findIndex((v) => JSON.stringify(v) === JSON.stringify(cur)); if (i < 0 || typeof cur !== 'number') continue; vals = [s.values[i - 1], s.values[i + 1]].filter((v) => v !== undefined); }
    for (const v of vals) { const m = evaluate(env, setPath(p, k, v), range).m; neigh.push({ param: k, value: v, n: m.n, expR: m.expectancyR, score: scoreOf(m, objective) }); } }
  const valid = neigh.filter((x) => x.n >= objective.minTrades);
  return { baseScore, neighbours: neigh.length, positiveFrac: valid.length ? valid.filter((x) => x.expR > 0).length / valid.length : null, worstScoreRatio: valid.length && baseScore > 0 ? Math.min(...valid.map((x) => x.score)) / baseScore : null };
}
module.exports = { randomPoint, gridPoints, applyPoint, tpeSuggest, scoreOf, evaluate, optimise, walkForward, stressOOS, timeSeriesCV, sensitivity, BARS_PER_MONTH, OBJ };
