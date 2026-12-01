'use strict';
// Demonstrates the machinery end to end on SYNTHETIC data (no database). These numbers say NOTHING about real markets.
//   node research/scripts/demo-synthetic.js [planted|random]
const { MemDocStore } = require('../src/store'); const { genSynthetic } = require('../src/synthetic'); const T = require('../src/tournament');
(async () => { const mode = process.argv[2] || 'planted', store = new MemDocStore();
  for (const [pair, sd, dr] of [['EURUSD', 203, mode === 'planted' ? 0.35 : 0], ['GBPUSD', 204, 0]]) { const X = genSynthetic({ pair, baseMinutes: 30, days: 800, seed: sd, driftSigma: dr }), rows = []; for (let i = 0; i < X.n; i++) rows.push({ ts: X.t[i], bo: X.bo[i], bh: X.bh[i], bl: X.bl[i], bc: X.bc[i], ao: X.ao[i], ah: X.ah[i], al: X.al[i], ac: X.ac[i], flags: 0 }); await store.upsertCandles(pair, 30, rows, 'SYNTHETIC'); }
  const U = await T.loadUniverse(store, ['EURUSD', 'GBPUSD'], 30); console.log(`SYNTHETIC DATA (${mode === 'planted' ? 'trend edge deliberately planted' : 'pure random walk, no edge'}). Illustration only.\n`);
  await T.runTournament({ store, runId: 'demo', universe: U, config: { pairs: ['EURUSD'], baseMinutes: 30, strategies: ['donchian_breakout', 'ema_cross_mom', 'macd_mom', 'bb_meanrev', 'atr_breakout'], trials: 8, mcRuns: 300, wf: { trainMonths: 8, testMonths: 3, embargoDays: 2 }, holdoutMonths: 6, gates: { allowSynthetic: true, minTradesAbsolute: 60, minTrades: 150, maxDDPct: 60, pfMin: 1.3, stressPfMin: 1.0 } } });
  const rows = (await store.list('results', { prefix: 'demo/' })).map((x) => x.doc).filter((d) => d.scope === 'POOLED' && d.oos).sort((a, b) => b.oos.brokerMin.expectancyGbp - a.oos.brokerMin.expectancyGbp);
  console.log('strategy'.padEnd(20) + 'tf'.padEnd(8) + 'status'.padEnd(22) + 'trades  net GBP  PF    exp/trade  maxDD%  DSR');
  for (const d of rows) { const m = d.oos.brokerMin; console.log(d.strategy.padEnd(20) + d.tfKey.padEnd(8) + d.status.padEnd(22) + String(m.n).padEnd(8) + String(m.net).padEnd(10) + String(m.profitFactor).padEnd(6) + String(m.expectancyGbp).padEnd(11) + String(m.maxDDPct).padEnd(8) + (d.dsr ? d.dsr.dsr.toFixed(2) : '-')); } })();
