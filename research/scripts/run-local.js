'use strict';
// Run a tournament on YOUR computer against the Render database (keeps Render's small instance free for trading):
//   DATABASE_URL=<external url> node research/scripts/run-local.js --pairs EURUSD,GBPUSD,USDJPY --base 15 --trials 30 --maxMinutes 240
// Resumable: re-run with the same --run id to continue after an interruption.
const { openStore, args } = require('./_db'); const T = require('../src/tournament'); const { PAIRS } = require('../src/candles');
(async () => { const a = args(), { store, pool } = await openStore(), base = Number(a.base) || 15, pairs = (a.pairs ? a.pairs.split(',') : Object.keys(PAIRS)), runId = a.run || 'run-' + new Date().toISOString().slice(0, 10);
  const U = await T.loadUniverse(store, pairs, base); if (!Object.keys(U).length) throw new Error(`no ${base}m candles for ${pairs.join(',')}: import data first`);
  console.log('data:', Object.entries(U).map(([p, S]) => `${p} ${S.n} bars (${S.provenance})`).join(' | '));
  const res = await T.runTournament({ store, runId, universe: U, config: { gates: require('../src/validation').gatesFromEnv(), baseMinutes: base, pairs, trials: Number(a.trials) || 40, method: a.method || 'random', maxMinutes: Number(a.maxMinutes) || 0, strategies: a.strategies ? a.strategies.split(',') : null, wf: { trainMonths: Number(a.train) || 12, testMonths: Number(a.test) || 3 } },
    onProgress: (e) => console.log(`[${e.done}/${e.total}] ${e.cell} -> ${e.status}  rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`) });
  console.log('\nrun', res.runId, res.status, res.done + '/' + res.total); await pool.end(); })().catch((e) => { console.error(e.message); process.exit(1); });
