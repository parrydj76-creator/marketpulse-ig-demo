'use strict';
const R = require('./strategies');
const { Ctx } = require('./context');
const { computeRegimes, REGIMES } = require('./regime');
const { Calendar } = require('./calendar');
// Economic calendar: user-imported high-impact events (state 'events') + the built-in NFP rule. Used identically by backtests and the live shadow runner.
async function loadCalendar(store) { const d = await store.get('state', 'events'); return new Calendar(d && d.events ? d.events : []); }
const O = require('./optimiser');
const V = require('./validation');
const { computeMetrics, groupMetrics, scaleToBrokerMin, bootstrapMean } = require('./metrics');
const { applyPortfolioLimits } = require('./portfolio');
const { PAIRS, SESSIONS } = require('./candles');
const { hashObj, mean, std } = require('./util');

const DEFAULTS = { pairs: Object.keys(PAIRS), strategies: null, baseMinutes: 15, startMs: 0, holdoutStartMs: null, holdoutMonths: 6, wf: { trainMonths: 12, testMonths: 3, embargoDays: 3 },
  method: 'random', trials: 40, seed: 42, minTrainTrades: 40, sim: { capital: 10000, riskGbp: 25, sizingMode: 'ideal', delayBars: 1, slippagePips: 0.2, financingAnnualPct: 3, maxTradesPerDay: 3, maxDailyLossGbp: 100 },
  gates: V.GATES, mcRuns: 2000, sensitivity: true, ensembleK: 3, maxMinutes: 0, portfolio: { maxTradesPerDay: 3, maxDailyLossGbp: 100, maxConcurrent: 3, maxNetUsd: 2 } };
const merge = (a, b) => ({ ...a, ...b, wf: { ...a.wf, ...(b || {}).wf }, sim: { ...a.sim, ...(b || {}).sim }, gates: { ...a.gates, ...(b || {}).gates }, portfolio: { ...a.portfolio, ...(b || {}).portfolio } });
const tick = () => new Promise((r) => setImmediate(r));
const audit = (store, event, data) => store.put('audit', new Date().toISOString() + '-' + Math.random().toString(36).slice(2, 6), { event, ...data });

// compact trade storage (arrays, 4dp) so pooled/monitor stages can be resumed from the database
const PK = ['t0', 't1', 'dir', 'pnlGbp', 'grossGbp', 'finGbp', 'commGbp', 'riskGbp', 'size', 'r', 'spreadPips'];
const pack = (trades, pair) => trades.map((t) => [...PK.map((k) => Math.round((t[k] ?? 0) * 1e4) / 1e4), REGIMES.indexOf(t.regime), SESSIONS.indexOf(t.session), t.hour ?? 0, pair]);
const unpack = (rows) => rows.map((r) => { const t = {}; PK.forEach((k, i) => (t[k] = r[i])); t.regime = REGIMES[r[PK.length]] || 'UNKNOWN'; t.session = SESSIONS[r[PK.length + 1]] || 'OFF'; t.hour = r[PK.length + 2]; t.pair = r[PK.length + 3]; return t; });

function tfCombos(strat, base) {
  const out = []; for (const c of strat.tfs || [[0]]) { if (c[0] === 0) { out.push({ key: 'base', over: {} }); continue; } const [tf, htf] = c;
    if (tf < base || tf % base || (htf && (htf % base || htf < tf))) continue; out.push({ key: htf ? `${tf}-${htf}` : `${tf}`, over: htf ? { tf, htf } : { tf } }); }
  return out;
}
async function loadUniverse(store, pairs, baseMinutes, fromMs = 0, toMs = 9e15) { const U = {}; for (const p of pairs) { const S = await store.loadSeries(p, baseMinutes, fromMs, toMs); if (S) U[p] = S; } return U; }
async function ensureSplit(store, universe, cfg) {
  const ex = await store.get('state', 'split'); if (ex) { if (cfg.holdoutStartMs && cfg.holdoutStartMs < ex.holdoutStartMs) await audit(store, 'HOLDOUT_MOVE_REFUSED', { requested: cfg.holdoutStartMs, locked: ex.holdoutStartMs }); return ex; }
  const end = Math.max(...Object.values(universe).map((S) => S.t[S.n - 1])), hs = cfg.holdoutStartMs || end - cfg.holdoutMonths * 30.4 * 86400000, doc = { holdoutStartMs: hs, lockedAt: new Date().toISOString(), note: 'Data at/after this time is NEVER used for optimisation or strategy selection.' };
  await store.put('state', 'split', doc); await audit(store, 'HOLDOUT_LOCKED', doc); return doc;
}
const modeledShare = (S, a, b) => { let m = 0; for (let i = a; i < b; i++) if (S.flags[i] & 1) m++; return b > a ? m / (b - a) : 0; };

function summarise({ S, trades, windows, range, cfg }) {
  const first = windows.find((w) => !w.skipped), last = [...windows].reverse().find((w) => !w.skipped); const span = first ? { fromMs: S.t[first.test[0]], toMs: S.t[Math.min(S.n - 1, last.test[1] - 1)] } : {};
  const bm = scaleToBrokerMin(trades, { minSize: 1 }), ideal = computeMetrics(trades, { capital: cfg.sim.capital, ...span }), broker = computeMetrics(bm, { capital: cfg.sim.capital, ...span });
  return { ideal, broker, bm, span, regimes: groupMetrics(bm, (t) => t.regime), sessions: groupMetrics(bm, (t) => t.session), hours: groupMetrics(bm, (t) => String(t.hour)), directions: groupMetrics(bm, (t) => (t.dir > 0 ? 'BUY' : 'SELL')) };
}
const keep = (m) => m && { ...m }; 

async function runCell({ ctx, strat, pair, tf, range, cfg, env, windowsDefs, dsrTrials, shouldStop }) {
  const S = ctx.S, base = R.paramsFor(strat.id, tf.over), optimiseParams = Object.keys(strat.space).length > 0 && strat.id !== 'ensemble';
  const emb = Math.round(cfg.wf.embargoDays * (1440 / S.baseMinutes));
  const isEval = O.evaluate(env, base, range);
  const wf = O.walkForward(env, range, { ...cfg.wf, embargoBars: emb, method: cfg.method, trials: cfg.trials, seed: cfg.seed + hashSeed(strat.id + pair + tf.key), minTrainTrades: cfg.minTrainTrades, optimiseParams, base, shouldStop });
  return finishCell({ S, strat, pair, tf, range, cfg, env, wf, isEval, base, dsrTrials });
}
const hashSeed = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 100000; };

function finishCell({ S, strat, pair, tf, range, cfg, env, wf, isEval, base, dsrTrials }) {
  const trades = wf.oosTrades, sm = summarise({ S, trades, windows: wf.windows, range, cfg });
  const stressT = O.stressOOS(env, wf.windows, { spreadMult: 2, slipMult: 2 }), stressM = computeMetrics(scaleToBrokerMin(stressT), { capital: cfg.sim.capital, ...sm.span });
  const pnl = sm.bm.map((t) => t.pnlGbp), boot = bootstrapMean(pnl), rs = trades.map((t) => t.r), oosSr = rs.length > 5 ? mean(rs) / (std(rs) || Infinity) : null;
  const mc = V.monteCarlo(sm.bm, { runs: cfg.mcRuns, capital: cfg.sim.capital, ddLimitPct: cfg.gates.maxDDPct });
  const lastActive = [...wf.windows].reverse().find((w) => !w.skipped), finalParams = lastActive ? lastActive.params : base;
  const sens = cfg.sensitivity && lastActive && sm.ideal.n >= cfg.gates.minTradesAbsolute ? O.sensitivity(env, finalParams, range) : null;
  const modeled = modeledShare(S, range[0], range[1]), doc = {
    scope: 'CELL', strategy: strat.id, name: strat.name, family: strat.family, pair, tfKey: tf.key, provenance: S.provenance, costModel: modeled > 0.5 ? 'MODELED_SPREAD' : modeled > 0 ? 'PARTLY_MODELED_SPREAD' : 'OBSERVED_BID_ASK', calendar: (env.calendar && env.calendar.coverage) || 'NONE',
    gbpConversion: env.gbp || pair === 'GBPUSD' ? 'GBPUSD_SERIES' : 'CONSTANT_FALLBACK', dataFrom: S.t[range[0]] || null, dataTo: S.t[range[1] - 1] || null, bars: range[1] - range[0],
    status: sm.broker.n < cfg.gates.minTradesAbsolute ? 'INSUFFICIENT_DATA' : 'PENDING_GATES', gates: { pass: [], fail: [], reasons: [] }, oosSr, params: finalParams, nParamsTried: wf.trialScores.length,
    inSample: { ...keepLight(isEval.m) }, oos: { ideal: sm.ideal, brokerMin: sm.broker, stress2x: { n: stressM.n, profitFactor: stressM.profitFactor, net: stressM.net, maxDDPct: stressM.maxDDPct } },
    regimes: sm.regimes, sessions: sm.sessions, hours: sm.hours, directions: sm.directions, bootstrap: boot, dsr: null, mc, sensitivity: sens, capitalForDD5: sm.broker.maxDDGbp ? Math.round(V.capitalForDD(sm.broker.maxDDGbp, 5)) : null,
    windows: wf.windows.map((w) => ({ w: w.w, train: [S.t[w.train[0]], S.t[w.train[1] - 1]], test: [S.t[w.test[0]], S.t[Math.min(S.n - 1, w.test[1] - 1)]], trainN: w.trainN, trainScore: w.trainScore, testN: w.testN, testExpR: w.testExpR, skipped: w.skipped, params: w.params })),
    skips: undefined, createdAt: new Date().toISOString(),
  };
  return { doc, trades: pack(trades, pair), stressTrades: pack(stressT, pair) };
}
const keepLight = (m) => { const o = { ...m }; delete o.equity; delete o.drawdown; return o; };

// Ensemble (walk-forward): in each window, members are the top-K strategies by TRAIN score only; the ensemble is judged on that window's unseen test period.
async function runEnsembleCell({ store, runId, ctx, pair, range, cfg, env, cells, dsrTrials }) {
  const S = ctx.S, strat = R.byId('ensemble'), docs = []; for (const c of cells.filter((x) => x.pair === pair && x.id !== 'ensemble')) { const d = await store.get('results', c.key); if (d && d.windows) docs.push(d); }
  const nW = Math.max(0, ...docs.map((d) => d.windows.length)), windows = [], oos = [];
  for (let w = 0; w < nW; w++) {
    const cand = docs.map((d) => ({ d, win: d.windows[w] })).filter((x) => x.win && !x.win.skipped && x.win.trainScore > 0 && x.win.trainN >= cfg.minTrainTrades).sort((a, b) => b.win.trainScore - a.win.trainScore).slice(0, cfg.ensembleK);
    const ref = docs.find((d) => d.windows[w]).windows[w], test = [S.lowerBound(ref.test[0]), Math.min(S.n, S.lowerBound(ref.test[1]) + 1)];
    if (cand.length < 2) { windows.push({ w, train: [0, 0], test, trainN: 0, trainScore: null, testN: 0, skipped: true, params: {} }); continue; }
    const p = R.paramsFor('ensemble', { members: cand.map((x) => ({ id: x.d.strategy, params: x.win.params })), minVotes: 2 }), res = O.evaluate(env, p, test);
    oos.push(...res.trades); windows.push({ w, train: [0, 0], test, trainN: cand.length, trainScore: mean(cand.map((x) => x.win.trainScore)), testN: res.m.n, testExpR: res.m.expectancyR, skipped: false, params: p, labels: cand.map((x) => x.d.strategy + '/' + x.d.tfKey) });
  }
  const wf = { windows, oosTrades: oos, trialScores: [], trialSharpes: [] }, isEval = { m: { n: 0 } };
  const r = finishCell({ S, strat, pair, tf: { key: 'base', over: {} }, range, cfg, env: { ...env, strat }, wf, isEval, base: strat.defaults, dsrTrials });
  r.doc.windows = windows.map((w) => ({ ...w, train: [0, 0], test: [S.t[w.test[0]], S.t[Math.min(S.n - 1, w.test[1] - 1)]] })); return r;
}

// Multiple-testing correction: we pick winners among N strategy x pair x timeframe cells by OUT-OF-SAMPLE results, so each cell's Sharpe is deflated
// against what the best of N luck-only cells would show (variance taken from the observed cell Sharpes).
async function gateStage({ store, runId, cfg }) {
  const all = (await store.list('results', { prefix: runId + '/' })).filter((x) => x.doc.scope === 'CELL'), enough = all.filter((x) => x.doc.oosSr != null && x.doc.oos && x.doc.oos.brokerMin.n >= cfg.gates.minTradesAbsolute),   // only cells with a trustworthy Sharpe define the luck-only spread
    srs = enough.map((x) => x.doc.oosSr), N = Math.max(2, enough.length);
  for (const { key, doc } of all) { if (doc.status === 'INSUFFICIENT_DATA' || doc.oosSr == null) continue;
    const returns = unpack(await store.get('trades', key) || []).map((t) => t.r); doc.dsr = V.deflatedSharpe({ returns, trials: N, trialSharpes: srs });
    const g = V.evaluateGates({ provenance: doc.provenance, brokerMin: doc.oos.brokerMin, bootstrap: doc.bootstrap, dsr: doc.dsr, regimes: doc.regimes, stress: doc.oos.stress2x, sensitivity: doc.sensitivity, mc: doc.mc }, cfg.gates);
    doc.status = g.stage; doc.gates = { pass: g.pass, fail: g.fail, reasons: g.reasons }; await store.put('results', key, doc); await setStatus(store, doc); }
  return { N, srs };
}

async function pooledStage({ store, runId, cfg, strategies, tfKeysBy, dsrTrials, trialSharpes, provenance, capital }) {
  const out = [];
  for (const id of strategies) for (const tfKey of tfKeysBy[id] || []) {
    const cells = (await store.list('trades', { prefix: `${runId}/${id}/` })).filter((x) => x.key.endsWith('/' + tfKey) && !x.key.includes('/stress/')), stress = (await store.list('trades', { prefix: `${runId}/${id}/stress/` })).filter((x) => x.key.endsWith('/' + tfKey));
    const all = cells.flatMap((c) => unpack(c.doc)); if (!all.length) continue;
    const bm = scaleToBrokerMin(all), lim = applyPortfolioLimits(bm, cfg.portfolio), st = applyPortfolioLimits(scaleToBrokerMin(stress.flatMap((c) => unpack(c.doc))), cfg.portfolio).trades;
    const span = { fromMs: Math.min(...lim.trades.map((t) => t.t0)), toMs: Math.max(...lim.trades.map((t) => t.t1)) }, m = computeMetrics(lim.trades, { capital, ...span }), sm = computeMetrics(st, { capital, ...span });
    const boot = bootstrapMean(lim.trades.map((t) => t.pnlGbp)), dsr = V.deflatedSharpe({ returns: lim.trades.map((t) => t.r), trials: dsrTrials, trialSharpes }), mc = V.monteCarlo(lim.trades, { runs: cfg.mcRuns, capital, ddLimitPct: cfg.gates.maxDDPct });
    const regimes = groupMetrics(lim.trades, (t) => t.regime), gate = V.evaluateGates({ provenance, brokerMin: m, bootstrap: boot, dsr, regimes, stress: { profitFactor: sm.profitFactor, net: sm.net, n: sm.n }, sensitivity: null, mc }, cfg.gates);
    const doc = { scope: 'POOLED', strategy: id, name: R.byId(id).name, family: R.byId(id).family, pair: 'ALL', tfKey, provenance, status: gate.stage, gates: { pass: gate.pass, fail: gate.fail, reasons: gate.reasons }, oos: { brokerMin: m, stress2x: { n: sm.n, profitFactor: sm.profitFactor, net: sm.net } },
      regimes, sessions: groupMetrics(lim.trades, (t) => t.session), hours: groupMetrics(lim.trades, (t) => String(t.hour)), directions: groupMetrics(lim.trades, (t) => (t.dir > 0 ? 'BUY' : 'SELL')), byPair: groupMetrics(lim.trades, (t) => t.pair), bootstrap: boot, dsr, mc,
      portfolioSkipped: lim.skipped, capitalForDD5: m.maxDDGbp ? Math.round(V.capitalForDD(m.maxDDGbp, 5)) : null, createdAt: new Date().toISOString() };
    await store.put('results', `${runId}/${id}/ALL/${tfKey}`, doc); out.push(doc);
  }
  return out;
}

async function setStatus(store, doc) {
  const key = `${doc.strategy}|${doc.pair}|${doc.tfKey}`, ex = await store.get('status', key) || { history: [], stage: 'RESEARCH', role: 'NONE' }, advanced = ['HOLDOUT_PASSED', 'FORWARD_TESTING', 'VALIDATED'].includes(ex.stage);
  const next = advanced && doc.status === 'REJECTED' ? 'DETERIORATING' : advanced ? ex.stage : doc.status;
  if (next !== ex.stage) ex.history.push({ at: new Date().toISOString(), from: ex.stage, to: next, why: (doc.gates.reasons || []).slice(0, 3).join('; ') || 'gates evaluated' });
  Object.assign(ex, { strategy: doc.strategy, pair: doc.pair, tfKey: doc.tfKey, stage: next, params: doc.params || ex.params, provenance: doc.provenance, costModel: doc.costModel, updatedAt: new Date().toISOString() }); ex.history = ex.history.slice(-30);
  await store.put('status', key, ex);
}

async function runTournament({ store, runId, universe, config = {}, calendar = null, onProgress = () => {}, shouldStop = () => false }) {
  const cfg = merge(DEFAULTS, config), t0 = Date.now(), split = await ensureSplit(store, universe, cfg), pairs = cfg.pairs.filter((p) => universe[p]);
  const ids = (cfg.strategies || R.ids()).filter((i) => i !== 'ensemble'), withEns = !cfg.strategies || cfg.strategies.includes('ensemble'), cells = [], skippedCells = [], tfKeysBy = {};
  for (const pair of pairs) for (const id of ids) { const st = R.byId(id), combos = tfCombos(st, cfg.baseMinutes); if (!combos.length) { skippedCells.push({ id, pair, why: `needs a ${st.tfs.map((t) => t[0]).join('/')}m base series (base is ${cfg.baseMinutes}m)` }); continue; }
    if (st.needsUniverse && pairs.length < 6) { skippedCells.push({ id, pair, why: 'needs at least 6 pairs loaded' }); continue; }
    for (const c of combos) { cells.push({ id, pair, tf: c, key: `${runId}/${id}/${pair}/${c.key}` }); (tfKeysBy[id] ||= new Set()).add(c.key); } }
  const dsrTrials = Math.max(2, cells.length * cfg.trials), total = cells.length + (withEns ? pairs.length : 0); let done = 0, stopped = false;
  const ctxs = {}, envs = {}; const gbpS = universe.GBPUSD || null, cal = calendar || await loadCalendar(store);
  for (const pair of pairs) { const S = universe[pair], ctx = new Ctx(S, { universe }), end = Math.min(S.n, S.lowerBound(split.holdoutStartMs)), a = Math.max(0, S.lowerBound(cfg.startMs || 0)); ctxs[pair] = ctx; envs[pair] = { ctx, range: [a, end], cfg: cfg.sim, regimes: null, calendar: cal, gbp: pair === 'GBPUSD' ? null : gbpS }; }
  await store.put('runs', runId, { runId, status: 'RUNNING', cfg: { ...cfg, gates: undefined }, split, total, done, skippedCells, startedAt: new Date().toISOString() }); await audit(store, 'TOURNAMENT_START', { runId, total, pairs, ids });
  const overBudget = () => shouldStop() || (cfg.maxMinutes > 0 && Date.now() - t0 > cfg.maxMinutes * 60000);
  let lastPair = null; const release = (pair) => { const c = pair && ctxs[pair]; if (c) { c._tf.clear(); c._reg = null; if (c._u) c._u.clear(); } };   // cells are grouped by pair: free that pair's indicator caches when moving on (Render memory)
  for (const c of cells) {
    if (c.pair !== lastPair) { release(lastPair); lastPair = c.pair; }
    if (overBudget()) { stopped = true; break; }
    if (await store.get('results', c.key)) { done++; continue; }
    const env = { ...envs[c.pair], strat: R.byId(c.id) }; if (!env.regimes) envs[c.pair].regimes = env.regimes = computeRegimes(ctxs[c.pair], cal);
    const range = env.range; if (range[1] - range[0] < 2000) { const doc = { scope: 'CELL', strategy: c.id, pair: c.pair, tfKey: c.tf.key, status: 'INSUFFICIENT_DATA', gates: { pass: [], fail: [], reasons: ['not enough history before the holdout'] }, provenance: universe[c.pair].provenance, createdAt: new Date().toISOString() }; await store.put('results', c.key, doc); done++; continue; }
    let interrupted = false; const watch = () => { if (overBudget()) { interrupted = true; return true; } return false; };
    const r = await runCell({ ctx: ctxs[c.pair], strat: env.strat, pair: c.pair, tf: c.tf, range, cfg, env, dsrTrials, shouldStop: watch });
    if (interrupted) { stopped = true; break; }                         // a partially computed cell is DISCARDED (recomputed on resume), never stored
    await store.put('results', c.key, r.doc); await store.put('trades', c.key, r.trades); await store.put('trades', `${runId}/${c.id}/stress/${c.pair}/${c.tf.key}`, r.stressTrades);
    done++; await store.put('runs', runId, { ...(await store.get('runs', runId)), done, lastCell: c.key, heartbeat: Date.now() }); onProgress({ done, total, cell: c.key, status: r.doc.status }); await tick();
  }
  if (withEns && !stopped) for (const pair of pairs) {
    const key = `${runId}/ensemble/${pair}/base`; if (await store.get('results', key)) { done++; continue; } if (overBudget()) { stopped = true; break; }
    const env = { ...envs[pair], strat: R.byId('ensemble') }; if (!envs[pair].regimes) envs[pair].regimes = env.regimes = computeRegimes(ctxs[pair], cal);
    const r = await runEnsembleCell({ store, runId, ctx: ctxs[pair], pair, range: env.range, cfg, env, cells, dsrTrials }); await store.put('results', key, r.doc); await store.put('trades', key, r.trades); await store.put('trades', `${runId}/ensemble/stress/${pair}/base`, r.stressTrades); (tfKeysBy.ensemble ||= new Set()).add('base'); done++; onProgress({ done, total, cell: key, status: r.doc.status }); await tick();
  }
  let pooled = []; if (!stopped) { const gs = await gateStage({ store, runId, cfg }); const prov = [...new Set(Object.values(universe).map((S) => S.provenance))].sort().join('+'), tk = Object.fromEntries(Object.entries(tfKeysBy).map(([k, v]) => [k, [...v]]));
    pooled = await pooledStage({ store, runId, cfg, strategies: [...ids, ...(withEns ? ['ensemble'] : [])], tfKeysBy: tk, dsrTrials: gs.N, trialSharpes: gs.srs, provenance: prov, capital: cfg.sim.capital }); for (const d of pooled) await setStatus(store, d); }
  const final = { ...(await store.get('runs', runId)), status: stopped ? 'STOPPED' : 'DONE', done, total, finishedAt: new Date().toISOString(), pooled: pooled.length };
  await store.put('runs', runId, final); await audit(store, 'TOURNAMENT_' + final.status, { runId, done, total }); return final;
}

// ---- one-shot evaluation on the untouched holdout. Records the look so a second, parameter-tweaked look is visibly "contaminated". ----
async function evaluateHoldout({ store, universe, doc, cfg = {}, calendar = null }) {
  const c = merge(DEFAULTS, cfg), split = await store.get('state', 'split'); if (!split) throw new Error('No holdout is locked yet: run a tournament first');
  if (doc.status !== 'CANDIDATE') throw new Error(`Only CANDIDATE strategies may be evaluated on the holdout (this one is ${doc.status})`);
  const key = `${doc.strategy}|${doc.pair}|${doc.tfKey}`, prior = await store.list('holdout', { prefix: key + '|' }), phash = hashObj(doc.params);
  const same = prior.find((p) => p.key === `${key}|${phash}`); if (same) return { ...same.doc, repeated: true };
  const S = universe[doc.pair]; if (!S) throw new Error('pair not loaded'); const a = S.lowerBound(split.holdoutStartMs), ctx = new Ctx(S, { universe }), strat = R.byId(doc.strategy), cal = calendar || await loadCalendar(store);
  const env = { ctx, strat, cfg: c.sim, regimes: computeRegimes(ctx, cal), calendar: cal, gbp: doc.pair === 'GBPUSD' ? null : universe.GBPUSD || null }, res = O.evaluate(env, doc.params, [a, S.n]), bm = scaleToBrokerMin(res.trades), m = computeMetrics(bm, { capital: c.sim.capital });
  const pass = m.n >= 30 && m.expectancyGbp > 0 && (m.profitFactor || 0) > 1.0, out = { strategy: doc.strategy, pair: doc.pair, tfKey: doc.tfKey, params: doc.params, n: m.n, net: m.net, profitFactor: m.profitFactor, expectancyGbp: m.expectancyGbp, maxDDPct: m.maxDDPct, pass, insufficient: m.n < 30,
    contaminated: prior.length > 0, priorLooks: prior.length, at: new Date().toISOString(), holdoutFrom: split.holdoutStartMs, provenance: S.provenance };
  await store.put('holdout', `${key}|${phash}`, out); await audit(store, 'HOLDOUT_EVALUATED', { key, pass, n: m.n, contaminated: out.contaminated });
  const st = await store.get('status', key) || { history: [], stage: doc.status };
  if (!out.contaminated) { const next = pass ? 'HOLDOUT_PASSED' : 'REJECTED'; st.history.push({ at: out.at, from: st.stage, to: next, why: `holdout n=${m.n} net=${m.net} pf=${m.profitFactor}` }); st.stage = next; } else st.history.push({ at: out.at, from: st.stage, to: st.stage, why: 'holdout looked at AGAIN with different parameters: result is contaminated and ignored for promotion' });
  await store.put('status', key, st); return out;
}
module.exports = { loadCalendar, runTournament, evaluateHoldout, loadUniverse, ensureSplit, tfCombos, pack, unpack, DEFAULTS, setStatus, audit, merge };
