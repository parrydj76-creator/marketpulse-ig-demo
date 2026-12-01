'use strict';
const R = require('./strategies');
const M = require('./monitor');
const J = require('./jobs');
const P = require('./policy');
const { readiness } = require('./readiness');
const { PAIRS } = require('./candles');
const { REGIMES } = require('./regime');
const STAGE_RANK = { VALIDATED: 0, HOLDOUT_PASSED: 1, FORWARD_TESTING: 2, CANDIDATE: 3, DETERIORATING: 4, REJECTED: 5, INSUFFICIENT_DATA: 6, SYNTHETIC_INELIGIBLE: 7, PENDING_GATES: 8 };
const confidence = (n) => (n == null ? 'NONE' : n < 100 ? 'VERY_LOW (<100 trades)' : n < 500 ? 'LOW (<500 trades)' : 'ADEQUATE (500+ trades)');
// What kind of evidence is this? Backtested / simulated / shadow-forward / broker-confirmed are never mixed.
const evidenceKind = (d) => (/SYNTHETIC/.test(d.provenance || '') ? 'SYNTHETIC_TEST_DATA' : d.costModel && d.costModel !== 'OBSERVED_BID_ASK' ? 'BACKTEST_MODELED_SPREAD' : 'BACKTEST_REAL_BID_ASK');
const ok = (body) => ({ status: 200, body }), bad = (msg, status = 400) => ({ status, body: { error: msg } });

function createResearchApi({ store, shadow = null, startJob = null, execStatus = null, execKill = null, brokerReport = null, env = process.env, now = () => Date.now() }) {
  const latestRun = async (id) => { const runs = (await store.list('runs', { desc: true })).map((x) => x.doc); return id ? runs.find((r) => r.runId === id) : runs.find((r) => r.status === 'DONE') || runs[0] || null; };
  const resultsOf = async (run) => (run ? (await store.list('results', { prefix: run.runId + '/' })).map((x) => ({ key: x.key, ...x.doc })) : []);
  const row = (d, st) => { const m = d.oos && (d.oos.brokerMin || {}); return { key: d.key, id: `${d.strategy}|${d.pair}|${d.tfKey}`, strategy: d.strategy, name: d.name, family: d.family, pair: d.pair, tfKey: d.tfKey, scope: d.scope, status: (st && st.stage && st.stage !== 'RESEARCH' && d.scope === 'CELL' ? st.stage : d.status), evidence: evidenceKind(d), provenance: d.provenance,
    n: m.n ?? null, net: m.net ?? null, profitFactor: m.profitFactor ?? null, expectancyGbp: m.expectancyGbp ?? null, winRate: m.winRate ?? null, maxDDPct: m.maxDDPct ?? null, sharpe: m.sharpe ?? null, sortino: m.sortino ?? null, calmar: m.calmar ?? null, recoveryFactor: m.recoveryFactor ?? null, avgRR: m.avgRR ?? null,
    maxConsecLosses: m.maxConsecLosses ?? null, monthlyConsistency: m.monthlyConsistency ?? null, dsr: d.dsr ? d.dsr.dsr : null, pZero: d.bootstrap ? d.bootstrap.pZero : null, stressPf: d.oos && d.oos.stress2x ? d.oos.stress2x.profitFactor : null, confidence: confidence(m.n), capitalForDD5: d.capitalForDD5 ?? null,
    topFailure: d.gates && d.gates.reasons && d.gates.reasons[0] || null, forward: st && st.forward ? st.forward : null, role: st ? st.role : null }; };
  const statuses = async () => Object.fromEntries((await store.list('status')).map((x) => [x.key, x.doc]));
  const pooled = async (run) => (await resultsOf(run)).filter((d) => d.scope === 'POOLED');

  const routes = [];
  const on = (method, re, fn) => routes.push({ method, re: new RegExp('^' + re + '$'), fn });

  on('GET', '/overview', async () => {
    const run = await latestRun(), docs = await resultsOf(run), cov = await store.coverage(), split = await store.get('state', 'split'), jobs = (await store.list('jobs', { desc: true, limit: 5 })).map((x) => x.doc), counts = {}; for (const d of docs) counts[d.status] = (counts[d.status] || 0) + 1;
    const ready = readiness(cov, split, { baseMinutes: 15 });
    const warnings = []; if (!ready.possible && cov.length) warnings.push(ready.message); if (run && docs.length && !docs.some(d => d.oos)) warnings.push('Latest run produced no scored results. See data readiness below; do not rerun unchanged data.'); if (!cov.length) warnings.push('No candle data loaded: nothing can be backtested yet. Import bid/ask CSV history or backfill from IG (see docs/DEPLOYMENT).');
    if (cov.some((c) => Object.keys(c.provenance).some((p) => /SYNTHETIC/.test(p)))) warnings.push('Synthetic test data is present. Synthetic results can never validate a strategy.');
    if (cov.some((c) => c.provenance.CSV_MODELED_SPREAD)) warnings.push('Some history uses MODELED spreads (assumed, not historical). Treat those backtests as optimistic until confirmed by live bid/ask.');
    if (run && !split) warnings.push('Holdout not locked.'); if (!run) warnings.push('No tournament has been run yet.');
    return ok({ mode: 'RESEARCH_ONLY: no strategy here sends orders unless it is VALIDATED, CHAMPION and RESEARCH_EXEC_ENABLED=true', run: run && { runId: run.runId, status: run.status, done: run.done, total: run.total, finishedAt: run.finishedAt }, counts, readiness: ready, coverage: cov, holdout: split, jobs, warnings,
      shadow: shadow ? { enrolled: shadow.sims.size, bars: shadow.barsSeen } : null, bridgeEnabled: env.RESEARCH_EXEC_ENABLED === 'true', liveTradingEnabled: false });
  });
  on('GET', '/data-hub', async () => ok({coverage: await store.coverage(), audit: store.db ? await require('./data-hub').audit(store.db) : [], checkpoints: await store.count('hub-days')}));
  on('GET', '/readiness', async () => ok(readiness(await store.coverage(), await store.get('state', 'split'), { baseMinutes: 15 })));
  on('GET', '/leaderboard', async (q) => { const run = await latestRun(q.run), st = await statuses(), scope = q.scope || 'POOLED'; let rows = (await resultsOf(run)).filter((d) => d.scope === scope && d.oos).map((d) => row(d, st[`${d.strategy}|${d.pair}|${d.tfKey}`]));
    if (q.pair) rows = rows.filter((r) => r.pair === q.pair); if (q.status) rows = rows.filter((r) => r.status === q.status); if (q.minN) rows = rows.filter((r) => (r.n || 0) >= Number(q.minN));
    rows.sort((a, b) => (STAGE_RANK[a.status] ?? 9) - (STAGE_RANK[b.status] ?? 9) || (b.expectancyGbp ?? -1e9) - (a.expectancyGbp ?? -1e9)); return ok({ runId: run && run.runId, scope, rows }); });
  on('GET', '/strategies', async () => ok(R.LIST.map((s) => ({ id: s.id, name: s.name, family: s.family, tfs: s.tfs, defaults: s.defaults, searchSpace: Object.keys(s.space), needsUniverse: !!s.needsUniverse }))));
  on('GET', '/strategy/([a-z0-9_]+)', async (q, b, m) => { const run = await latestRun(q.run), st = await statuses(); const docs = (await resultsOf(run)).filter((d) => d.strategy === m[1]); if (!docs.length) return bad('no results for ' + m[1], 404);
    return ok({ strategy: m[1], definition: (({ id, name, family, tfs, defaults, space }) => ({ id, name, family, tfs, defaults, space }))(R.byId(m[1])), rows: docs.map((d) => ({ ...row(d, st[`${d.strategy}|${d.pair}|${d.tfKey}`]), gates: d.gates, regimes: d.regimes, sessions: d.sessions, directions: d.directions, params: d.params, windows: d.windows && d.windows.length, costModel: d.costModel, calendar: d.calendar, gbpConversion: d.gbpConversion })) }); });
  on('GET', '/equity', async (q) => { const run = await latestRun(q.run), d = run && await store.get('results', `${run.runId}/${q.strategy}/${q.pair || 'ALL'}/${q.tfKey}`); if (!d || !d.oos) return bad('not found', 404);
    return ok({ evidence: evidenceKind(d), provenance: d.provenance, brokerMin: { equity: d.oos.brokerMin.equity, drawdown: d.oos.brokerMin.drawdown, monthly: d.oos.brokerMin.monthly }, ideal: d.oos.ideal ? { equity: d.oos.ideal.equity, drawdown: d.oos.ideal.drawdown } : null, inSample: d.inSample ? { net: d.inSample.net, profitFactor: d.inSample.profitFactor, n: d.inSample.n } : null }); });
  on('GET', '/heatmap', async (q) => { const run = await latestRun(q.run), d = run && await store.get('results', `${run.runId}/${q.strategy}/${q.pair || 'ALL'}/${q.tfKey}`); if (!d || !d.oos) return bad('not found', 404); const years = {}; for (const [k, v] of Object.entries(d.oos.brokerMin.monthly || {})) { const [y, mo] = k.split('-'); (years[y] ||= Array(12).fill(null))[Number(mo) - 1] = v; } return ok({ years }); });
  on('GET', '/matrix', async (q) => { const kind = { regime: 'regimes', session: 'sessions', hour: 'hours', direction: 'directions', pair: 'byPair' }[q.kind || 'regime']; if (!kind) return bad('kind must be regime|session|hour|direction|pair'); const docs = await pooled(await latestRun(q.run)), buckets = new Set();
    const rows = docs.filter((d) => d[kind]).map((d) => { Object.keys(d[kind]).forEach((b) => buckets.add(b)); return { strategy: d.strategy, tfKey: d.tfKey, status: d.status, cells: d[kind] }; }); return ok({ kind: q.kind || 'regime', buckets: [...buckets].sort(), rows }); });
  on('GET', '/regimes/best', async (q) => ok(P.bestByRegime(await pooled(await latestRun(q.run)), { minN: Number(q.minN) || 30 })));
  on('GET', '/regime/current', async () => { if (!shadow) return ok({ pairs: [], note: 'shadow runner not running' }); const matrix = P.evidenceMatrix(await pooled(await latestRun())), s = shadow.status();
    return ok({ pairs: Object.entries(s.pairs).map(([pair, v]) => ({ pair, regime: v.regime, bars: v.bars, stale: v.stale, spreadPips: v.spreadPips, decision: P.decide({ regime: v.regime, matrix }) })) }); });
  on('GET', '/shadow', async () => { const trades = (await store.list('shadow', { desc: true, limit: 100 })).map((x) => x.doc), st = await statuses(); return ok({ status: shadow ? shadow.status() : null, recentTrades: trades, enrolled: Object.values(st).filter((s) => s.enrolledAt).map((s) => ({ key: `${s.strategy}|${s.pair}|${s.tfKey}`, stage: s.stage, role: s.role, forward: s.forward, flags: s.flags, promotionProposal: s.promotionProposal, history: (s.history || []).slice(-5) })), evidence: 'SHADOW_FORWARD (hypothetical fills at live bid/ask, no orders sent)' }); });
  on('GET', '/rejections', async (q) => { const rows = (await store.list('rej', { desc: true, limit: Math.min(Number(q.limit) || 200, 1000) })).map((x) => x.doc), by = {}; for (const r of rows) by[r.reason] = (by[r.reason] || 0) + 1; return ok({ byReason: by, rows }); });
  on('GET', '/monitor', async () => { const l = (await store.list('monitor', { desc: true, limit: 1 }))[0]; return ok(l ? l.doc : { note: 'no evaluation yet' }); });
  on('GET', '/broker', async () => ok(brokerReport ? { evidence: 'BROKER_CONFIRMED_DEMO (existing ig-exec trades, exact P&L from IG when matched)', report: await brokerReport() } : { note: 'execution module not running' }));
  on('GET', '/jobs', async () => ok((await store.list('jobs', { desc: true, limit: 20 })).map((x) => x.doc)));
  on('GET', '/health', async () => { const cov = await store.coverage(), t = now(), ex = execStatus ? await execStatus() : null, act = await J.activeJob(store, t), s = shadow ? shadow.status() : null;
    return ok({ db: 'ok', candleFreshness: cov.map((c) => ({ pair: c.pair, base: c.base, bars: c.n, lastBar: new Date(c.to).toISOString(), ageHours: Math.round((t - c.to) / 36e5) })), shadow: s && { ready: s.ready, stalePairs: Object.entries(s.pairs).filter(([, v]) => v.stale).map(([p]) => p) }, activeJob: act && { id: act.id, kind: act.kind, progress: act.progress },
      execution: ex && { armed: ex.armed, killed: ex.killed, degraded: ex.degraded, openPositions: (ex.openPositions || []).length, pnlSync: ex.pnlSync }, reconciliation: ex ? (ex.degraded ? 'DEGRADED' : 'OK') : 'UNKNOWN' }); });
  on('GET', '/docs/strategies', async () => ok(R.LIST.map((s) => ({ id: s.id, name: s.name, family: s.family, tfs: s.tfs, defaults: s.defaults, space: s.space }))));

  // ---- actions (admin) ----
  on('POST', '/jobs', async (q, b) => { if (!startJob) return bad('job runner not available', 503); if (!J.KINDS.includes(b.kind)) return bad('kind must be one of ' + J.KINDS.join(', ')); const act = await J.activeJob(store, now()); if (act) return bad(`job ${act.id} (${act.kind}) is already running`, 409);
    if (b.kind === 'tournament') { const p = b.params || {}; const r = readiness(await store.coverage(), await store.get('state', 'split'), p); if (!r.possible) return bad(r.message, 409); }
    const job = await J.createJob(store, b.kind, b.params || {}); await startJob(job); return ok({ id: job.id }); });
  on('POST', '/jobs/([a-z0-9-]+)/stop', async (q, b, m) => { await store.put('jobctl', m[1], { stop: true, at: new Date().toISOString() }); return ok({ stopping: m[1] }); });
  on('POST', '/jobs/([a-z0-9-]+)/resume', async (q, b, m) => { const j = await store.get('jobs', m[1]); if (!j || !['interrupted', 'stopped', 'failed'].includes(j.status)) return bad('only interrupted/stopped/failed jobs can be resumed'); if (!startJob) return bad('job runner not available', 503);
    await store.del('jobctl', m[1]); const n = await J.createJob(store, j.kind, { ...j.params, runId: j.params.runId || (j.result && j.result.runId) || (await latestRun() || {}).runId }); await startJob(n); return ok({ id: n.id }); });
  on('POST', '/shadow/enroll', async (q, b) => { if (!shadow) return bad('shadow runner not running', 503); const run = await latestRun(), key = (p) => `${b.strategy}|${p}|${b.tfKey}`; const cell = run && await store.get('results', `${run.runId}/${b.strategy}/${b.pair}/${b.tfKey}`);
    if (b.strategy !== 'baseline_v2000') { if (!cell) return bad('no tournament result for that strategy/pair/timeframe'); if (/SYNTHETIC/.test(cell.provenance || '')) return bad('synthetic-data results cannot be enrolled'); if (['REJECTED', 'INSUFFICIENT_DATA'].includes(cell.status) && !b.acceptRejected) return bad(`status is ${cell.status}; pass acceptRejected:true to shadow-test it for research only`); }
    let params = (cell && cell.params) || R.byId(b.strategy).defaults; if (b.useRegimeEvidence !== false && cell) { const pd = (await pooled(run)).find((d) => d.strategy === b.strategy && d.tfKey === b.tfKey), allowed = pd ? P.allowedRegimes({ regimes: pd.regimes }) : []; if (pd && !allowed.length) return bad('no market regime has positive, adequately-sampled evidence for this strategy: the policy says NO_TRADE'); if (allowed.length) params = { ...params, filters: { ...(params.filters || {}), regimes: allowed } }; }
    try { return ok(await shadow.enroll({ strategy: b.strategy, pair: b.pair, tfKey: b.tfKey, params, role: b.role || 'SHADOW', baseMinutes: run && run.cfg && run.cfg.baseMinutes })); } catch (e) { return bad(e.message); } });
  on('POST', '/shadow/unenroll', async (q, b) => { if (!shadow) return bad('shadow runner not running', 503); await shadow.unenroll(b.key); return ok({ removed: b.key }); });
  on('POST', '/promote', async (q, b) => { try { return ok(await M.promote({ store, key: b.key, approvedBy: b.approvedBy, reason: b.reason })); } catch (e) { return bad(e.message); } });
  on('POST', '/role', async (q, b) => { try { return ok(await M.setRole({ store, key: b.key, role: b.role, approvedBy: b.approvedBy })); } catch (e) { return bad(e.message); } });
  on('POST', '/exec/kill', async () => { if (!execKill) return bad('execution module not running', 503); return ok(await execKill()); });

  async function handle(method, path, query = {}, body = {}) { path = path.replace(/\/+$/, '') || '/'; for (const r of routes) { if (r.method !== method) continue; const m = path.match(r.re); if (m) { try { return await r.fn(query || {}, body || {}, m); } catch (e) { return { status: 500, body: { error: e.message } }; } } } return bad('not found: ' + method + ' ' + path, 404); }
  function mountExpress(app, auth, prefix = '/api/research') { const express = require('express'), r = express.Router(); r.use(auth); r.use(express.json({ limit: '50kb' })); r.use(async (req, res) => { const out = await handle(req.method, req.path, req.query, req.body); res.status(out.status).json(out.body); }); app.use(prefix, r); }
  return { handle, mountExpress, routes: routes.map((r) => r.method + ' ' + r.re.source) };
}
module.exports = { createResearchApi, evidenceKind, confidence };
