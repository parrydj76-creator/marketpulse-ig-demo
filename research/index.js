'use strict';
// Boots the research platform inside the live app. RESEARCH ONLY: it never places orders by itself (see src/bridge.js for the single, heavily gated path).
const { PgDocStore } = require('./src/store');
const { ShadowRunner } = require('./src/shadow');
const { createResearchApi } = require('./src/api');
const { createBridge } = require('./src/bridge');
const J = require('./src/jobs');
const M = require('./src/monitor');
const { pairOfEpic } = require('./src/candles');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function bootResearch({ app, auth, log = console.log, getExec = () => null, env = process.env, pool = null }) {
  if (!pool) { const { Pool } = require('pg'); pool = new Pool({ connectionString: env.DATABASE_URL, max: 3, connectionTimeoutMillis: 8000, statement_timeout: 20000 }); }
  const store = new PgDocStore(pool), logger = { log, error: (m) => log(String(m)) };
  const shadow = new ShadowRunner({ store, baseMinutes: Number(env.RESEARCH_SHADOW_BASE) || 15, logger, persistBars: env.RESEARCH_PERSIST_BARS !== 'false' });
  const exec = { executeSignal: async (s) => { const e = getExec(); return e ? e.engine.executeSignal(s) : { ok: false, reason: 'NO_EXEC_ENGINE' }; } };
  const bridge = createBridge({ store, engine: exec, env, shadow, logger });
  shadow.onSignal = (ev) => { bridge.forward(ev).then((r) => { if (r.forwarded) log('RESEARCH bridge forwarded ' + ev.key); }).catch(() => {}); };
  const startJob = async (job) => { J.spawnWorker(job.id, { env, heapMb: Number(env.RESEARCH_WORKER_HEAP_MB) || 256 }); };
  const api = createResearchApi({ store, shadow, startJob, env,
    execStatus: async () => { const e = getExec(); return e ? e.engine.status() : null; }, execKill: async () => { const e = getExec(); if (!e) throw new Error('execution module not running'); return e.engine.kill({ closeAll: true, reason: 'research-dashboard' }); },
    brokerReport: async () => { const e = getExec(); return e && e.report ? e.report() : null; } });
  api.mountExpress(app, auth, '/api/research');
  const handle = { store, shadow, api, ready: false, error: null };
  (async () => { for (let n = 0; ; n++) { try { await store.migrate(); const rec = await J.recoverStale(store); if (rec.length) log('research: marked interrupted jobs ' + rec.join(', ')); await shadow.init(); handle.ready = true; log('research ready: ' + shadow.sims.size + ' shadow strategies enrolled'); break; }
    catch (e) { handle.error = e.message; log('research init failed: ' + e.message); await sleep(Math.min(300000, 5000 * 2 ** n)); } } })();
  const t1 = setInterval(() => { if (handle.ready) shadow.flush().catch((e) => log('shadow flush: ' + e.message)); }, 5000); t1.unref?.();
  const t2 = setInterval(() => { if (handle.ready) M.evaluateStrategies({ store }).catch((e) => log('research monitor: ' + e.message)); }, 6 * 3600 * 1000); t2.unref?.();
  handle.onQuote = (epic, bid, ask, at) => { if (handle.ready) shadow.onQuote(pairOfEpic(epic), bid, ask, at); };
  return handle;
}
module.exports = { bootResearch };
