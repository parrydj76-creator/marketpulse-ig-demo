'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MemDocStore } = require('../src/store');
const { genSynthetic } = require('../src/synthetic');
const { ShadowRunner, FWD_CFG } = require('../src/shadow');
const { Ctx } = require('../src/context');
const { computeRegimes } = require('../src/regime');
const { runBacktest } = require('../src/backtest');
const R = require('../src/strategies');
const M = require('../src/monitor');
const { decide, bestByRegime, allowedRegimes } = require('../src/policy');
const { createBridge } = require('../src/bridge');
const DAY = 86400000;

async function feed(runner, S, { from = 0, to = S.n, clock } = {}) {
  for (let i = from; i < to; i++) { const t = S.t[i]; const ticks = [[S.bo[i], S.ao[i]], [S.bl[i], S.al[i]], [S.bh[i], S.ah[i]], [S.bc[i], S.ac[i]]];
    for (let k = 0; k < 4; k++) { clock.t = t + (k + 1) * 1000; runner.onQuote(S.pair, ticks[k][0], ticks[k][1], clock.t); } await runner.drain(); }
}
const mkRunner = (store, clock, extra = {}) => new ShadowRunner({ store, baseMinutes: 15, maxBars: 100000, persistBars: true, logger: { error() {}, log() {} }, now: () => clock.t, ...extra });

test('PARITY: live shadow runner reproduces the backtest trade-for-trade on the same bars', async () => {
  const S = genSynthetic({ days: 36, baseMinutes: 15, seed: 21, driftSigma: 0.3 }), store = new MemDocStore(), clock = { t: 0 }, runner = mkRunner(store, clock);
  const cases = [['ema_cross_mom', '15', {}], ['atr_breakout', '15', { mult: 1.2 }], ['donchian_breakout', '60', { len: 12 }]]; let total = 0;
  for (const [id, tfKey, over] of cases) await runner.enroll({ strategy: id, pair: 'EURUSD', tfKey, params: R.paramsFor(id, { tf: Number(tfKey), ...over }) });
  await feed(runner, S, { clock }); clock.t = S.t[S.n - 1] + 15 * 60000 + 5000; await runner.flush(clock.t);
  for (const [id, tfKey, over] of cases) {
    const p = R.paramsFor(id, { tf: Number(tfKey), ...over }), ctx = new Ctx(S), bt = runBacktest({ ctx, strat: R.byId(id), p, cfg: FWD_CFG, regimes: computeRegimes(ctx, null) });
    const live = (await store.list('shadow', { prefix: `${id}|EURUSD|${tfKey}/` })).map((x) => x.doc), key = (t) => [t.t0, Math.round(t.t1), t.dir, Math.round(t.pnlGbp * 1e6) / 1e6].join(',');
    assert.deepEqual(live.map(key), bt.trades.map(key), `${id}: live trades differ from the backtest`); total += bt.trades.length;
  }
  assert.ok(total >= 6, 'parity test needs real trades to mean anything, got ' + total);
  assert.equal((await store.loadSeries('EURUSD', 15)).n, S.n - 0, 'every closed live bar is persisted as research data');
  assert.ok((await store.coverage())[0].provenance.LIVE_STREAM > 0);
});

test('bar builder: bid/ask OHLC from ticks, late quotes ignored, empty intervals leave gaps, flush closes quiet bars', async () => {
  const store = new MemDocStore(), clock = { t: 0 }, r = mkRunner(store, clock), t0 = Date.UTC(2026, 10, 30, 10, 0);
  r.onQuote('EURUSD', 1.1000, 1.1001, t0 + 1000); r.onQuote('EURUSD', 1.1010, 1.1011, t0 + 2000); r.onQuote('EURUSD', 1.0995, 1.0996, t0 + 3000); r.onQuote('EURUSD', 1.1004, 1.1005, t0 + 4000);
  r.onQuote('EURUSD', 9, 9.1, t0 - 60000);                                                         // late quote from an earlier bucket: ignored
  r.onQuote('EURUSD', 1.2, 1.2001, t0 + 45 * 60000);                                               // next bucket after a 30-minute hole
  await r.drain(); const b = r.buf.EURUSD; assert.equal(b.t.length, 1);
  assert.deepEqual([b.bo[0], b.bh[0], b.bl[0], b.bc[0]], [1.1, 1.101, 1.0995, 1.1004]); assert.deepEqual([b.ao[0], b.ah[0], b.al[0], b.ac[0]], [1.1001, 1.1011, 1.0996, 1.1005]);
  await r.flush(t0 + 45 * 60000 + 16 * 60000); assert.equal(b.t.length, 2); assert.equal(b.t[1] - b.t[0], 45 * 60000, 'no synthetic bars invented for the closed interval');
  assert.equal(r.status().pairs.EURUSD.bars, 2);
  assert.equal(r.status().pairs.GBPUSD.lastQuoteAt, null);
});

test('stale market data blocks new shadow decisions and the rejection is explained', async () => {
  const S = genSynthetic({ days: 25, baseMinutes: 15, seed: 5, driftSigma: 0.3 }), clock = { t: 0 };
  const run = async (staleOffset) => { const store = new MemDocStore(), runner = mkRunner(store, clock, { staleMs: 60000 }); runner.now = () => clock.t + staleOffset;   // staleOffset = how old the last quote looks when the bar is processed
    await runner.enroll({ strategy: 'ema_cross_mom', pair: 'EURUSD', tfKey: '15', params: R.paramsFor('ema_cross_mom', {}) }); await feed(runner, S, { clock }); return { store, runner }; };
  const fresh = await run(0), stale = await run(10 * 60000);
  assert.ok(fresh.runner.status().sims[0].trades > 0, 'control: with fresh data the strategy trades');
  assert.equal(stale.runner.status().sims[0].trades, 0, 'with stale data it must not open anything');
  const reasons = (await stale.store.list('rej')).map((x) => x.doc.reason); assert.ok(reasons.length > 0 && reasons.every((r) => r === 'STALE_MARKET_DATA'), 'every blocked signal is explained: ' + [...new Set(reasons)]);
  assert.equal((await fresh.store.list('rej')).filter((x) => x.doc.reason === 'STALE_MARKET_DATA').length, 0);
});

test('restart: an open shadow position cannot be resumed, so it is recorded as ABANDONED and excluded from statistics', async () => {
  const store = new MemDocStore(), clock = { t: 5e12 }, a = mkRunner(store, clock); await a.enroll({ strategy: 'donchian_breakout', pair: 'EURUSD', tfKey: '60', params: R.paramsFor('donchian_breakout', {}) });
  await store.put('shadowstate', 'donchian_breakout|EURUSD|60', { strategy: 'donchian_breakout', pair: 'EURUSD', tfKey: '60', t0: 4e12, open: true });
  const b = mkRunner(store, clock); await b.init();
  const docs = (await store.list('shadow')).map((x) => x.doc); assert.equal(docs.length, 1); assert.equal(docs[0].abandoned, true); assert.equal(await store.get('shadowstate', 'donchian_breakout|EURUSD|60'), null); assert.equal(b.sims.size, 1, 'enrolment survives restart');
});

test('sliding window: dropping old bars keeps the buffer bounded and open positions consistent', async () => {
  const S = genSynthetic({ days: 40, baseMinutes: 15, seed: 31, driftSigma: 0.3 }), store = new MemDocStore(), clock = { t: 0 }, runner = mkRunner(store, clock, { maxBars: 600, persistBars: false });
  await runner.enroll({ strategy: 'ema_cross_mom', pair: 'EURUSD', tfKey: '15', params: R.paramsFor('ema_cross_mom', {}) });
  await feed(runner, S, { clock }); assert.ok(runner.buf.EURUSD.t.length <= 1100 && runner.buf.EURUSD.t.length >= 600); const st = runner.status().sims[0]; assert.ok(st.trades > 0, 'still trading after window shifts');
});

// ---------------- monitor / promotion / policy / bridge ----------------
async function seedForward(store, key, pnls, { startMs, spread = 0.9 }) { const [strategy, pair, tfKey] = key.split('|'); for (let i = 0; i < pnls.length; i++) { const t1 = startMs + i * DAY + 3600000; await store.put('shadow', `${key}/${String(t1).padStart(15, '0')}`, { strategy, pair, tfKey, t0: t1 - 3600000, t1, dir: 1, pnlGbp: pnls[i], r: pnls[i] / 92, spreadPips: spread, finGbp: 0, riskGbp: 92, size: 1 }); } }
const seedResult = (store, key, extra = {}) => { const [strategy, pair, tfKey] = key.split('|'); return store.put('results', `r1/${strategy}/${pair}/${tfKey}`, { scope: 'CELL', strategy, pair, tfKey, status: 'CANDIDATE', oos: { brokerMin: { expectancyGbp: 20, avgSpreadPips: 0.9 }, ideal: { expectancyR: 0.3 } }, inSample: { expectancyR: 0.35 }, mc: { full: { ddP95Pct: 4 } }, windows: [], ...extra }); };
const seedRun = (store) => store.put('runs', 'r1', { runId: 'r1', status: 'DONE' });
const rng = (seed) => { let a = seed; return () => (a = (a * 1664525 + 1013904223) % 4294967296) / 4294967296; };

test('monitor: deterioration needs TWO consecutive bad evaluations; demotion is automatic, promotion never is', async () => {
  const store = new MemDocStore(), key = 'donchian_breakout|EURUSD|60', now = Date.UTC(2026, 11, 20); await seedRun(store); await seedResult(store, key);
  await store.put('status', key, { stage: 'FORWARD_TESTING', role: 'NONE', pair: 'EURUSD', strategy: 'donchian_breakout', tfKey: '60', enrolledAt: new Date(now - 40 * DAY).toISOString(), history: [], provenance: 'IG_HISTORICAL' });
  const r = rng(1); await seedForward(store, key, Array.from({ length: 40 }, () => -30 + 20 * r()), { startMs: now - 40 * DAY });                 // backtest promised +20/trade, forward is losing
  let ev = await M.evaluateStrategies({ store, now }); assert.ok(ev.reports[0].flags.some((f) => f.flag === 'FORWARD_UNDERPERFORMS_BACKTEST')); assert.equal((await store.get('status', key)).stage, 'FORWARD_TESTING', 'one bad evaluation is not enough');
  ev = await M.evaluateStrategies({ store, now }); assert.equal((await store.get('status', key)).stage, 'DETERIORATING');
});

test('monitor: promotion is only PROPOSED after 90 days + 30 trades + positive expectancy, and needs explicit human approval; synthetic can never be promoted', async () => {
  const store = new MemDocStore(), key = 'donchian_breakout|EURUSD|60', now = Date.UTC(2026, 11, 20); await seedRun(store); await seedResult(store, key);
  const base = { stage: 'HOLDOUT_PASSED', role: 'NONE', pair: 'EURUSD', strategy: 'donchian_breakout', tfKey: '60', history: [], provenance: 'IG_HISTORICAL' };
  await store.put('status', key, { ...base, enrolledAt: new Date(now - 100 * DAY).toISOString() }); const r = rng(2); await seedForward(store, key, Array.from({ length: 45 }, () => 5 + 30 * r()), { startMs: now - 95 * DAY });
  await M.evaluateStrategies({ store, now }); let st = await store.get('status', key); assert.equal(st.stage, 'FORWARD_TESTING'); assert.ok(st.promotionProposal && st.promotionProposal.requiresManualApproval); assert.notEqual(st.stage, 'VALIDATED');
  await assert.rejects(M.promote({ store, key, approvedBy: '', reason: 'x' }), /required/);
  await assert.rejects(M.setRole({ store, key, role: 'CHAMPION' }), /VALIDATED/);
  st = await M.promote({ store, key, approvedBy: 'owner', reason: 'reviewed 95 days forward evidence' }); assert.equal(st.stage, 'VALIDATED'); assert.equal((await M.setRole({ store, key, role: 'CHAMPION', approvedBy: 'owner' })).role, 'CHAMPION');
  assert.ok((await store.list('audit')).some((a) => a.doc.event === 'PROMOTED'));
  const k2 = 'macd_mom|EURUSD|30-240'; await store.put('status', k2, { ...base, strategy: 'macd_mom', tfKey: '30-240', provenance: 'SYNTHETIC', promotionProposal: { to: 'VALIDATED' } }); await assert.rejects(M.promote({ store, key: k2, approvedBy: 'o', reason: 'r' }), /synthetic/);
  const early = 'atr_breakout|EURUSD|60'; await seedResult(store, early); await store.put('status', early, { ...base, strategy: 'atr_breakout', tfKey: '60', enrolledAt: new Date(now - 30 * DAY).toISOString() }); await seedForward(store, early, Array.from({ length: 50 }, () => 20), { startMs: now - 30 * DAY });
  await M.evaluateStrategies({ store, now }); assert.equal((await store.get('status', early)).promotionProposal, null, '30 days is not 90');
});

test('monitor: flags correlated strategies and rising execution costs; champion/challenger needs significant, sustained advantage', async () => {
  const store = new MemDocStore(), now = Date.UTC(2026, 11, 20), a = 'donchian_breakout|EURUSD|60', b = 'atr_breakout|EURUSD|60', c = 'macd_mom|EURUSD|30-240'; await seedRun(store);
  const r = rng(3), series = Array.from({ length: 100 }, () => -10 + 40 * r());
  for (const [k, pn, role, sp] of [[a, series, 'CHAMPION', 0.9], [b, series.map((x) => x * 0.9 + 1), 'NONE', 2.4], [c, series.map((x) => x + 12 + 5 * r()), 'CHALLENGER', 0.9]]) { const [s, p, t] = k.split('|'); await seedResult(store, k); await store.put('status', k, { stage: 'FORWARD_TESTING', role, pair: p, strategy: s, tfKey: t, history: [], enrolledAt: new Date(now - 100 * DAY).toISOString() }); await seedForward(store, k, pn, { startMs: now - 100 * DAY, spread: sp }); }
  const ev = await M.evaluateStrategies({ store, now }); assert.ok(ev.correlations.some((x) => x.flag && x.r > 0.9), 'near-identical P&L streams are flagged');
  assert.ok(ev.reports.find((x) => x.key === b).flags.some((f) => f.flag === 'EXECUTION_COSTS_RISING'));
  assert.equal(ev.championProposals.length, 1); assert.equal(ev.championProposals[0].challenger, c); assert.ok(ev.championProposals[0].requiresManualApproval);
  assert.ok(Math.abs(M.pearson([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], [2, 4, 6, 8, 10, 12, 14, 16, 18, 20]) - 1) < 1e-9);
});

test('policy: "no trade" is a first-class decision; strategies only trade in regimes with positive, adequately-sampled evidence', () => {
  const pooled = [{ strategy: 'donchian_breakout', tfKey: '60', status: 'CANDIDATE', regimes: { STRONG_BULL: { n: 80, expectancyGbp: 12, net: 960 }, RANGE: { n: 90, expectancyGbp: -9, net: -810 }, STRONG_BEAR: { n: 10, expectancyGbp: 50, net: 500 } } },
    { strategy: 'bb_meanrev', tfKey: '15', status: 'REJECTED', regimes: { RANGE: { n: 100, expectancyGbp: 8, net: 800 } } }];
  const matrix = Object.fromEntries(pooled.map((d) => [`${d.strategy}|${d.tfKey}`, { status: d.status, regimes: d.regimes }]));
  assert.deepEqual(allowedRegimes(matrix['donchian_breakout|60']), ['STRONG_BULL'], 'n<30 and negative regimes are excluded');
  assert.equal(decide({ regime: 'STRONG_BULL', matrix }).action, 'TRADE'); assert.equal(decide({ regime: 'RANGE', matrix }).action, 'NO_TRADE', 'rejected strategy evidence is ignored');
  for (const r of ['UNSTABLE', 'ABNORMAL_SPREAD', 'EVENT', 'UNKNOWN']) assert.equal(decide({ regime: r, matrix }).action, 'NO_TRADE');
  const best = bestByRegime(pooled); assert.equal(best.STRONG_BULL.best[0].strategy, 'donchian_breakout'); assert.equal(best.STRONG_BEAR.note, 'insufficient evidence', 'n=10 is below the minimum sample so it is not reported as a result'); assert.ok(best.LOW_VOL_CONSOLIDATION.note === 'insufficient evidence');
});

test('bridge: forwards to the IG engine only when every gate is satisfied', async () => {
  const store = new MemDocStore(), key = 'donchian_breakout|EURUSD|60', calls = [], engine = { executeSignal: async (s) => { calls.push(s); return { ok: true }; } }, shadow = { lastQuote: { EURUSD: 1000 } };
  const env = { RESEARCH_EXEC_ENABLED: 'true', RESEARCH_EXEC_STRATEGY: key, IG_EXEC_SIZE: '1' }, clock = { t: 1500 }, ev = { key, strategy: 'donchian_breakout', pair: 'EURUSD', tfKey: '60', dir: -1, stopPips: 14, tpPips: 21, barIndex: 99, at: 1500 };
  const mk = (e = env, s = shadow) => createBridge({ store, engine, env: e, shadow: s, now: () => clock.t, staleMs: 60000, logger: { error() {} } });
  assert.equal((await mk({ ...env, RESEARCH_EXEC_ENABLED: 'false' }).forward(ev)).reason, 'RESEARCH_EXEC_DISABLED');
  assert.equal((await mk({ ...env, RESEARCH_EXEC_STRATEGY: 'other|EURUSD|60' }).forward(ev)).reason, 'NOT_THE_CONFIGURED_STRATEGY');
  assert.equal((await mk().forward(ev)).reason, 'NO_STATUS');
  for (const stage of ['CANDIDATE', 'HOLDOUT_PASSED', 'FORWARD_TESTING', 'DETERIORATING', 'REJECTED']) { await store.put('status', key, { stage, role: 'CHAMPION', provenance: 'IG_HISTORICAL' }); assert.equal((await mk().forward(ev)).reason, `STAGE_${stage}_NOT_VALIDATED`); }
  await store.put('status', key, { stage: 'VALIDATED', role: 'CHALLENGER', provenance: 'IG_HISTORICAL' }); assert.equal((await mk().forward(ev)).reason, 'NOT_CHAMPION');
  await store.put('status', key, { stage: 'VALIDATED', role: 'CHAMPION', provenance: 'SYNTHETIC' }); assert.equal((await mk().forward(ev)).reason, 'SYNTHETIC_DATA');
  await store.put('status', key, { stage: 'VALIDATED', role: 'CHAMPION', provenance: 'IG_HISTORICAL', flags: [{ flag: 'OVERFIT_SUSPECT' }] }); assert.equal((await mk().forward(ev)).reason, 'OPEN_MONITOR_FLAGS');
  await store.put('status', key, { stage: 'VALIDATED', role: 'CHAMPION', provenance: 'IG_HISTORICAL', flags: [] });
  clock.t = 1000 + 61000; assert.equal((await mk().forward(ev)).reason, 'STALE_MARKET_DATA'); clock.t = 1500;
  assert.equal((await mk({ ...env, IG_EXEC_SIZE: '' }).forward(ev)).reason, 'IG_EXEC_SIZE_NOT_SET'); assert.equal(calls.length, 0, 'nothing was forwarded by any failing gate');
  const ok = await mk().forward(ev); assert.equal(ok.forwarded, true); assert.equal(calls.length, 1); assert.deepEqual([calls[0].epic, calls[0].direction, calls[0].stopPips, calls[0].targetPips, calls[0].size], ['CS.D.EURUSD.CFD.IP', 'SELL', 14, 21, 1]);
});
