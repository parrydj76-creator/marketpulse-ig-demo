'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MemDocStore } = require('../src/store');
const { genSynthetic } = require('../src/synthetic');
const T = require('../src/tournament');

const STRATS = ['ema_cross_mom', 'donchian_breakout', 'macd_mom', 'bb_meanrev', 'atr_breakout'];
const RELAXED = { allowSynthetic: true, minTradesAbsolute: 60, minTrades: 150, maxDDPct: 60, pfMin: 1.3, stressPfMin: 1.0 };   // TEST-ONLY: lets synthetic data through the gates
const CFG = (gates) => ({ pairs: ['EURUSD'], baseMinutes: 30, strategies: STRATS, trials: 8, mcRuns: 200, wf: { trainMonths: 8, testMonths: 3, embargoDays: 2 }, holdoutMonths: 6, gates });
async function seedStore(drift, seed) {
  const store = new MemDocStore();
  for (const [pair, sd, dr] of [['EURUSD', seed, drift], ['GBPUSD', seed + 1, 0]]) { const X = genSynthetic({ pair, baseMinutes: 30, days: 1000, seed: sd, driftSigma: dr }), rows = [];
    for (let i = 0; i < X.n; i++) rows.push({ ts: X.t[i], bo: X.bo[i], bh: X.bh[i], bl: X.bl[i], bc: X.bc[i], ao: X.ao[i], ah: X.ah[i], al: X.al[i], ac: X.ac[i], flags: 0 }); await store.upsertCandles(pair, 30, rows, 'SYNTHETIC'); }
  return store;
}
const results = async (store, runId = 'r') => (await store.list('results', { prefix: runId + '/' })).map((x) => ({ key: x.key, ...x.doc }));

test('SAFETY: with default gates, synthetic data can never produce a candidate or validated strategy', async () => {
  const store = await seedStore(0.35, 203), U = await T.loadUniverse(store, ['EURUSD', 'GBPUSD'], 30);
  await T.runTournament({ store, runId: 'r', universe: U, config: CFG({}) });
  const docs = (await results(store)).filter((d) => d.status);
  assert.ok(docs.length > 5); assert.ok(docs.every((d) => !['CANDIDATE', 'HOLDOUT_PASSED', 'VALIDATED'].includes(d.status)), 'no synthetic result may advance');
  assert.ok(docs.some((d) => d.status === 'SYNTHETIC_INELIGIBLE')); assert.ok(docs.every((d) => /SYNTHETIC/.test(d.provenance)));
});

test('a planted trend edge is discovered (by trend strategies) while pure random walks yield no candidate', async () => {
  const sc = await seedStore(0.35, 203), run = async (store) => { await T.runTournament({ store, runId: 'r', universe: await T.loadUniverse(store, ['EURUSD', 'GBPUSD'], 30), config: CFG(RELAXED) }); return results(store); };
  const planted = await run(sc), cands = planted.filter((d) => d.status === 'CANDIDATE');
  assert.ok(cands.length >= 1, 'planted edge should be found'); assert.ok(cands.every((d) => ['trend', 'breakout', 'volatility', 'momentum'].includes(d.family)), 'only trend-type strategies should win: ' + cands.map((d) => d.strategy));
  assert.ok(planted.filter((d) => d.strategy === 'bb_meanrev' && d.oos).every((d) => d.oos.brokerMin.net < 0), 'mean reversion must lose on a trend-planted market');
  for (const seed of [101, 104]) { const rw = await run(await seedStore(0, seed)); assert.equal(rw.filter((d) => d.status === 'CANDIDATE').length, 0, 'random walk seed ' + seed + ' must not yield a candidate'); const cells = rw.filter((d) => d.scope === 'CELL' && d.oos); assert.ok(cells.reduce((a, d) => a + d.oos.brokerMin.expectancyGbp, 0) / cells.length < 5, 'no systematic profit without an edge'); }
  const d = cands.find((x) => x.scope === 'CELL'); assert.ok(d.gates.pass.length >= 8 && d.dsr.dsr >= 0.95 && d.bootstrap.pZero <= 0.05); assert.equal(d.costModel, 'OBSERVED_BID_ASK'); assert.equal(d.calendar.startsWith('NFP_RULE_ONLY'), true);
});

test('HOLDOUT: locked before research, cannot be moved earlier, never used in optimisation, evaluated once; second look is flagged contaminated', async () => {
  const store = await seedStore(0.35, 203), U = await T.loadUniverse(store, ['EURUSD', 'GBPUSD'], 30);
  await T.runTournament({ store, runId: 'r', universe: U, config: CFG(RELAXED) });
  const split = await store.get('state', 'split'); assert.ok(split.holdoutStartMs > 0);
  await T.runTournament({ store, runId: 'r2', universe: U, config: { ...CFG(RELAXED), holdoutStartMs: split.holdoutStartMs - 90 * 86400000, strategies: ['donchian_breakout'] } });
  assert.equal((await store.get('state', 'split')).holdoutStartMs, split.holdoutStartMs, 'holdout must not move earlier');
  assert.ok((await store.list('audit')).some((a) => a.doc.event === 'HOLDOUT_MOVE_REFUSED'));
  const docs = await results(store); for (const d of docs.filter((x) => x.windows)) for (const w of d.windows) assert.ok(w.test[1] <= split.holdoutStartMs, `window ${w.w} of ${d.strategy} touches the holdout`);
  const cand = docs.find((d) => d.scope === 'CELL' && d.status === 'CANDIDATE'); assert.ok(cand);
  const h1 = await T.evaluateHoldout({ store, universe: U, doc: cand, cfg: { gates: RELAXED } }); assert.ok(h1.n > 0 && h1.contaminated === false);
  const h2 = await T.evaluateHoldout({ store, universe: U, doc: cand }); assert.equal(h2.repeated, true, 'same params: returns the recorded result, no second look');
  const h3 = await T.evaluateHoldout({ store, universe: U, doc: { ...cand, params: { ...cand.params, len: 18 } } }); assert.equal(h3.contaminated, true); assert.equal(h3.priorLooks, 1);
  const st = await store.get('status', `${cand.strategy}|${cand.pair}|${cand.tfKey}`); assert.ok(['HOLDOUT_PASSED', 'REJECTED'].includes(st.stage)); assert.ok(st.history.some((x) => /AGAIN/.test(x.why)));
  await assert.rejects(T.evaluateHoldout({ store, universe: U, doc: docs.find((d) => d.status === 'REJECTED') }), /Only CANDIDATE/);
});

test('CRASH-SAFE: an interrupted tournament resumes from stored cells and reproduces an uninterrupted run exactly', async () => {
  const a = await seedStore(0.2, 305), b = await seedStore(0.2, 305), Ua = await T.loadUniverse(a, ['EURUSD', 'GBPUSD'], 30), Ub = await T.loadUniverse(b, ['EURUSD', 'GBPUSD'], 30);
  await T.runTournament({ store: a, runId: 'r', universe: Ua, config: CFG(RELAXED) });
  let finished = 0; const part = await T.runTournament({ store: b, runId: 'r', universe: Ub, config: CFG(RELAXED), onProgress: () => finished++, shouldStop: () => finished >= 3 });
  assert.equal(part.status, 'STOPPED'); const doneBefore = (await results(b)).length; assert.ok(doneBefore > 0 && doneBefore < (await results(a)).length);
  const full = await T.runTournament({ store: b, runId: 'r', universe: Ub, config: CFG(RELAXED) }); assert.equal(full.status, 'DONE');
  const ra = await results(a), rb = await results(b); assert.equal(rb.length, ra.length);
  for (const x of ra) { const y = rb.find((z) => z.key === x.key); assert.ok(y, 'missing ' + x.key); assert.equal(y.status, x.status, x.key); if (x.oos) assert.equal(y.oos.brokerMin.n, x.oos.brokerMin.n, x.key); }
});

test('ensemble: members are picked from TRAIN evidence only; with no edge it does not become a candidate', async () => {
  const store = await seedStore(0, 102), U = await T.loadUniverse(store, ['EURUSD', 'GBPUSD'], 30);
  await T.runTournament({ store, runId: 'r', universe: U, config: { ...CFG(RELAXED), strategies: [...STRATS, 'ensemble'] } });
  const ens = (await results(store)).find((d) => d.strategy === 'ensemble' && d.scope === 'CELL'); assert.ok(ens, 'ensemble cell exists');
  assert.notEqual(ens.status, 'CANDIDATE'); assert.ok(ens.windows.every((w) => w.skipped || (w.params.members && w.params.members.length >= 2)));
  assert.ok(ens.windows.every((w) => !w.skipped || w.testN === 0), 'windows with fewer than 2 train-qualified members do not trade');
});
