'use strict';
const path = require('path');
const T = require('./tournament');
const M = require('./monitor');
const { PAIRS } = require('./candles');
const STALE_MS = 5 * 60000;
const KINDS = ['tournament', 'holdout', 'monitor', 'backfill'];
const rid = () => 'job-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);

async function createJob(store, kind, params = {}) { if (!KINDS.includes(kind)) throw new Error('unknown job kind ' + kind); const job = { id: rid(), kind, params, status: 'queued', progress: { done: 0, total: 0 }, createdAt: new Date().toISOString(), heartbeatAt: Date.now() }; await store.put('jobs', job.id, job); return job; }
const patch = async (store, id, p) => { const j = await store.get('jobs', id); const n = { ...j, ...p, heartbeatAt: Date.now() }; await store.put('jobs', id, n); return n; };
async function activeJob(store, now = Date.now()) { return (await store.list('jobs')).map((x) => x.doc).find((j) => ['queued', 'running'].includes(j.status) && now - j.heartbeatAt < STALE_MS) || null; }
// A worker that died leaves a 'running' job with an old heartbeat. Mark it interrupted so it can be resumed (tournaments resume from stored cells).
async function recoverStale(store, now = Date.now()) { const out = []; for (const { doc } of await store.list('jobs')) if (['queued', 'running'].includes(doc.status) && now - doc.heartbeatAt >= STALE_MS) { await patch(store, doc.id, { status: 'interrupted', error: 'worker stopped without finishing; resume to continue' }); out.push(doc.id); } return out; }

async function runJob(store, jobId, { makeIg = null, log = console } = {}) {
  let job = await store.get('jobs', jobId); if (!job) throw new Error('no such job'); job = await patch(store, jobId, { status: 'running', startedAt: job.startedAt || new Date().toISOString(), error: null });
  const hb = setInterval(() => patch(store, jobId, {}).catch(() => {}), 30000); hb.unref?.(); const shouldStop = async () => !!(await store.get('jobctl', jobId));
  let stopFlag = await shouldStop(); const poll = setInterval(async () => { stopFlag = await shouldStop(); }, 2000); poll.unref?.();
  try {
    const p = job.params; let result;
    if (job.kind === 'tournament') {
      const base = p.baseMinutes || 15, pairs = (p.pairs && p.pairs.length ? p.pairs : Object.keys(PAIRS)), U = await T.loadUniverse(store, pairs, base);
      if (!Object.keys(U).length) throw new Error(`no ${base}-minute candles in the database for ${pairs.join(', ')}: import data first (see docs)`);
      const runId = p.runId || 'run-' + new Date().toISOString().slice(0, 10) + '-' + job.id.slice(-4);
      result = await T.runTournament({ store, runId, universe: U, config: { ...p.config, gates: { ...require('./validation').gatesFromEnv(), ...((p.config || {}).gates || {}) }, baseMinutes: base, pairs }, shouldStop: () => stopFlag, onProgress: (e) => patch(store, jobId, { progress: { done: e.done, total: e.total, cell: e.cell, rssMb: Math.round(process.memoryUsage().rss / 1048576) } }).catch(() => {}) });
    } else if (job.kind === 'holdout') {
      const runs = (await store.list('runs', { desc: true })).map((x) => x.doc).filter((r) => r.status === 'DONE'); const run = p.runId ? runs.find((r) => r.runId === p.runId) : runs[0]; if (!run) throw new Error('no completed tournament run');
      const base = (run.cfg && run.cfg.baseMinutes) || 15, U = await T.loadUniverse(store, Object.keys(PAIRS), base), docs = (await store.list('results', { prefix: run.runId + '/' })).map((x) => x.doc).filter((d) => d.scope === 'CELL' && d.status === 'CANDIDATE'), out = [];
      for (const d of docs) out.push(await T.evaluateHoldout({ store, universe: U, doc: d, cfg: { sim: run.cfg && run.cfg.sim } })); result = { evaluated: out.length, passed: out.filter((x) => x.pass).length };
    } else if (job.kind === 'monitor') result = await M.evaluateStrategies({ store });
    else if (job.kind === 'backfill') { if (!makeIg) throw new Error('IG client not available in this process'); const { backfill } = require('./ig-history'), ig = await makeIg(); result = []; for (const pair of p.pairs || ['EURUSD']) { if (stopFlag) break; result.push(await backfill({ store, ig, pair, baseMinutes: p.baseMinutes || 15, from: p.from ? Date.parse(p.from) : Date.now() - 90 * 864e5, reserve: p.reserve || 600, shouldStop: () => stopFlag })); } }
    const status = stopFlag || (result && result.status === 'STOPPED') ? 'stopped' : 'done'; await patch(store, jobId, { status, result: JSON.parse(JSON.stringify(result || {}, (k, v) => (v === Infinity ? 'Infinity' : v))), finishedAt: new Date().toISOString() });
  } catch (e) { log.error('[research job] ' + e.message); await patch(store, jobId, { status: 'failed', error: e.message, finishedAt: new Date().toISOString() }); throw e; }
  finally { clearInterval(hb); clearInterval(poll); }
}
// Heavy work runs in a SEPARATE process with a capped heap so it can never stall or OOM the live trading app.
function spawnWorker(jobId, { env = process.env, heapMb = 320 } = {}) { const { fork } = require('child_process'); const c = fork(path.join(__dirname, 'worker.js'), [jobId], { env, execArgv: [`--max-old-space-size=${heapMb}`], stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }); c.unref?.(); return c; }
module.exports = { createJob, runJob, recoverStale, activeJob, spawnWorker, KINDS, STALE_MS };
