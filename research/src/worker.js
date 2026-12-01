'use strict';
// node research/src/worker.js <jobId>   (spawned by the API; also runnable by hand in the Render shell)
const { runJob } = require('./jobs');
const { PgDocStore } = require('./store');
(async () => {
  const jobId = process.argv[2]; if (!jobId) { console.error('usage: worker.js <jobId>'); process.exit(2); }
  const { Pool } = require('pg'); const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2, connectionTimeoutMillis: 8000 }), store = new PgDocStore(pool); await store.migrate();
  const makeIg = async () => { const { assertDemoConfig } = require('../../ig-exec/src/ig/guard'); assertDemoConfig(process.env); const { IgClient } = require('../../ig-exec/src/ig/igClient'); const ig = new IgClient({ baseUrl: 'https://demo-api.ig.com/gateway/deal', apiKey: process.env.IG_API_KEY, identifier: process.env.IG_USERNAME, password: process.env.IG_PASSWORD, accountId: process.env.IG_DEMO_ACCOUNT_ID }); await ig.login(); return ig; };
  process.on('SIGTERM', async () => { try { const j = await store.get('jobs', jobId); await store.put('jobs', jobId, { ...j, status: 'interrupted', error: 'worker received SIGTERM (deploy/restart); resume to continue', heartbeatAt: Date.now() }); } finally { process.exit(0); } });
  try { await runJob(store, jobId, { makeIg }); await pool.end(); process.exit(0); } catch (e) { console.error(e.message); try { await pool.end(); } catch { /* ignore */ } process.exit(1); }
})();
