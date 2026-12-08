'use strict';
// Full signal -> demo-execution lifecycle against the project's mock IG server and the REAL ExecutionEngine + store.
// The "provider" is a test double that returns whatever snapshot the test sets; it stands in for a licensed feed and is never used outside tests.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMockIg } = require('../../ig-exec/test/mockIg');
const { IgClient } = require('../../ig-exec/src/ig/igClient');
const { MemStore } = require('../../ig-exec/src/execution/store');
const { ExecutionEngine } = require('../../ig-exec/src/execution/engine');
const { CopyEngine, HARD_CAPS } = require('../src/engine');

const EPICS = { 'GBP/USD': 'CS.D.GBPUSD.MINI.IP', 'EUR/USD': 'CS.D.EURUSD.MINI.IP', 'USD/JPY': 'CS.D.USDJPY.MINI.IP' };
const clock = { t: Date.UTC(2026, 11, 7, 10, 0, 0) };
const quiet = { error() {}, log() {} };

function feed(initial = []) { const f = { positions: initial, fail: 0, mode: 'poll', name: 'test', async fetchPositions() { if (f.fail > 0) { f.fail--; throw new Error('feed down'); } return f.positions.map((p) => ({ ...p })); } }; return f; }
const opened = new Map();   // a position keeps ONE open time, exactly like a real trade
const pos = (o = {}) => { const id = String(o.positionId ?? '100'); if (!opened.has(id)) opened.set(id, clock.t - 5000);
  return { positionId: id, pair: 'GBP/USD', direction: 'BUY', openRate: 1.25, stopRate: 1.249, tpRate: 1.252, openedAt: opened.get(id), sizePct: 2, leverage: 10, isMirror: false, ...o }; };

async function build({ mock, store = new MemStore(), traders, f = feed(), risk = { maxRiskPerTradeGbp: 60, maxOpenRiskGbp: 200 }, apply = true } = {}) {
  opened.clear(); mock = mock || (await createMockIg().start()); mock.bid = 1.25; mock.offer = 1.25005;       // 0.5 pip spread
  const ig = new IgClient({ baseUrl: mock.url, apiKey: 'k', identifier: 'u', password: 'p', accountId: 'DEMO1', minGapMs: 0, timeoutMs: 2000 });
  const exec = new ExecutionEngine({ ig, store, epicMap: EPICS, armed: true, confirmDelayMs: 5, confirmRetries: 3, logger: quiet }); await exec.init(); await exec.resume();
  const copy = new CopyEngine({ exec, store, providers: { test: f }, epicMap: EPICS, pipValueFn: async () => 7.6, now: () => clock.t, logger: quiet,
    traders: traders || [{ provider: 'test', id: 'T1', username: 'T1', group: 'g1', score: { total: 90 }, status: 'APPROVED' }] });
  await copy.init(); if (risk) await copy.setRisk(risk); if (apply) await copy.applyExecRiskProfile({ maxSizePerTrade: 1 });
  return { mock, ig, exec, copy, store, f };
}
const tick = async (c) => { clock.t += 1000; return c.tick(); };
const reasons = (c) => c.st.rejections.map((r) => r.reasons.join('+'));

test('lifecycle: baseline is ignored, new signal opens a confirmed demo position with broker-side stop and limit, stop tightens, close mirrors, trade is recorded', async () => {
  const f = feed([pos({ positionId: '1', openedAt: clock.t - 86400000 })]), { mock, copy, exec, store } = await build({ f });
  await copy.setEnabled(true);
  await tick(copy); assert.equal(mock.createCalls, 0, 'positions already open at start are never copied'); assert.equal(copy.st.events.some((e) => e.kind === 'BASELINE'), true);

  f.positions.push(pos({ positionId: '100' })); await tick(copy);
  assert.equal(mock.createCalls, 1, JSON.stringify(copy.st.rejections.slice(-1)));
  const link = Object.values(copy.st.links)[0]; assert.ok(link.dealId); assert.equal(link.pair, 'GBP/USD');
  assert.ok(Math.abs(mock.lastCreate.stopDistance - 10.5) < 0.2, 'stop distance preserves the source stop LEVEL from our entry price: ' + mock.lastCreate.stopDistance);
  assert.ok(mock.lastCreate.limitDistance > 0 && mock.lastCreate.stopDistance > 0, 'broker-side stop and limit');
  assert.ok(link.riskGbp <= 60, 'risk within budget: ' + link.riskGbp); assert.equal(link.size, mock.lastCreate.size);
  assert.ok(link.latencyMs.sourceToReceipt >= 0 && Number.isFinite(link.slippagePips) && link.spreadPips <= 1);
  const open = await store.listPositions('OPEN'); assert.equal(open.length, 1); assert.equal(open[0].dealId, link.dealId);

  const stop0 = mock.positions.get(link.dealId).position.stopLevel;
  f.positions[1] = pos({ positionId: '100', stopRate: 1.2495 }); await tick(copy);                // tighter than 1.249 for a BUY
  assert.equal(mock.positions.get(link.dealId).position.stopLevel, 1.2495); assert.ok(1.2495 > stop0);
  f.positions[1] = pos({ positionId: '100', stopRate: 1.2480 }); await tick(copy);                // widening is refused
  assert.equal(mock.positions.get(link.dealId).position.stopLevel, 1.2495, 'copy never widens a stop'); assert.ok(copy.st.events.some((e) => e.kind === 'MODIFY_NOT_APPLIED' && e.reason === 'WOULD_WIDEN_STOP'));
  f.positions[1] = pos({ positionId: '100', stopRate: null, tpRate: null }); await tick(copy);     // source removes its stop: ours stays
  assert.equal(mock.positions.get(link.dealId).position.stopLevel, 1.2495); assert.ok(copy.st.events.some((e) => e.kind === 'SOURCE_REMOVED_STOP_IGNORED'));

  f.positions[1] = pos({ positionId: '100', stopRate: 1.2495, sizePct: 1 }); await tick(copy);     // partial close at source
  assert.ok(copy.st.events.some((e) => e.kind === 'PARTIAL_CLOSE_NOT_COPIED')); assert.equal(Object.keys(copy.st.links).length, 1);

  f.positions = [f.positions[0]]; await tick(copy);                                                // source closes
  assert.equal(mock.closeCalls, 1); assert.equal(mock.positions.size, 0); assert.equal(Object.keys(copy.st.links).length, 0);
  const tr = copy.st.trades[0]; assert.equal(tr.closeReason, 'SOURCE_CLOSED'); assert.equal(tr.source.entry, 1.25); assert.ok(Number.isFinite(tr.pnlGbp));
  assert.equal((await store.listPositions('OPEN')).length, 0); await mock.stop();
});

test('lifecycle: replayed signals never create a second order (ledger + engine idempotency + broker check)', async () => {
  const f = feed([]), { mock, copy, exec } = await build({ f }); await copy.setEnabled(true); await tick(copy);
  f.positions = [pos()]; await tick(copy); assert.equal(mock.createCalls, 1);
  copy.differ.snaps = {}; await tick(copy); await tick(copy);                                       // snapshot lost: same position looks "new" again
  assert.equal(mock.createCalls, 1, 'seen-ledger blocks it');
  copy.st.seen = {}; copy.differ.snaps = {}; await tick(copy); copy.st.seen = {}; f.positions = []; copy.differ.snaps = {}; await tick(copy);
  f.positions = [pos()]; copy.st.seen = {}; await tick(copy);
  assert.equal(mock.createCalls, 1, 'even with both ledgers wiped the engine idempotency key / broker position check refuses a second order');
  await mock.stop();
});

test('lifecycle: restart recovery — links, ledger and snapshots persist; a close during/after downtime is honoured; nothing is duplicated', async () => {
  const store = new MemStore(), f = feed([]); let b = await build({ store, f }); const mock = b.mock; await b.copy.setEnabled(true); await tick(b.copy);
  f.positions = [pos()]; await tick(b.copy); assert.equal(mock.createCalls, 1); const dealId = Object.values(b.copy.st.links)[0].dealId;
  // "crash": discard both engines, keep the database (store) and the broker
  b = await build({ store, f, mock, risk: null, apply: false });
  assert.equal(Object.keys(b.copy.st.links).length, 1, 'link restored from storage'); assert.equal(b.copy.st.enabled, true, 'enabled state restored'); assert.equal(b.copy.cfg().maxRiskPerTradeGbp, 60, 'risk limits persisted across restarts');
  await tick(b.copy); assert.equal(mock.createCalls, 1, 'the still-open source trade is not re-opened after restart');
  f.positions = []; await tick(b.copy);                                                              // source closed while we were down / now
  assert.equal(mock.closeCalls, 1); assert.equal(mock.positions.has(dealId), false); assert.equal(Object.keys(b.copy.st.links).length, 0);
  assert.equal((await b.exec.reconcile()).live, 0); await mock.stop();
});

test('lifecycle: broker-side exit (stop hit) and kill switch release links and are recorded', async () => {
  const f = feed([]), { mock, copy, exec } = await build({ f }); await copy.setEnabled(true); await tick(copy);
  f.positions = [pos()]; await tick(copy); const id1 = Object.values(copy.st.links)[0].dealId;
  mock.brokerClose(id1); await exec.reconcile(); await tick(copy);
  assert.equal(Object.keys(copy.st.links).length, 0); assert.equal(copy.st.trades.at(-1).dealId, id1); assert.match(copy.st.trades.at(-1).closeReason, /BROKER|CLOSED/);
  f.positions = [pos(), pos({ positionId: '200', pair: 'EUR/USD', openRate: 1.25, stopRate: 1.249, tpRate: 1.252, openedAt: clock.t })]; mock.bid = 1.25; mock.offer = 1.25005; await tick(copy);
  await exec.kill({ closeAll: true, reason: 'test' }); await tick(copy); assert.equal(mock.positions.size, 0); assert.equal(Object.keys(copy.st.links).length, 0);
  f.positions = [pos({ positionId: '300', openedAt: clock.t })]; const before = mock.createCalls; await tick(copy);
  assert.equal(mock.createCalls, before, 'kill switch blocks new copies'); assert.ok(reasons(copy).some((r) => /KILL_SWITCH/.test(r))); await mock.stop();
});

test('lifecycle: feed outage blocks NEW positions but existing ones are still managed when the feed returns', async () => {
  const f = feed([]), { mock, copy } = await build({ f }); await copy.setEnabled(true); await tick(copy);
  f.positions = [pos()]; await tick(copy); assert.equal(mock.createCalls, 1);
  f.fail = 3; for (let i = 0; i < 3; i++) await tick(copy); assert.equal(copy.providerHealthy('test'), false);
  const evNew = { ...pos({ positionId: '777', pair: 'EUR/USD', openedAt: clock.t }), type: 'OPEN', provider: 'test', traderId: 'T1', receivedAt: clock.t, key: 'test:T1:777:' + clock.t };
  const r = await copy.ingest(evNew); assert.ok(r.reasons.includes('PROVIDER_UNHEALTHY'), 'no new positions while the feed is unhealthy'); assert.equal(mock.createCalls, 1);
  f.positions = []; await tick(copy); assert.equal(mock.closeCalls, 1, 'existing position still closed once the feed is back'); assert.equal(copy.providerHealthy('test'), true);
  assert.ok(copy.st.events.some((e) => e.kind === 'POLL_FAILED')); await mock.stop();
});

test('lifecycle: every hard filter rejects with an explicit reason and places no order', async () => {
  const f = feed([]), { mock, copy } = await build({ f }); await copy.setEnabled(true); await tick(copy);
  const open = async (o) => { f.positions = [pos(o)]; await tick(copy); f.positions = []; await tick(copy); };
  await open({ positionId: '1', openedAt: clock.t - 600000 }); await open({ positionId: '2', stopRate: null }); await open({ positionId: '3', pair: null });
  await open({ positionId: '4', openRate: 1.2400, stopRate: 1.2390, tpRate: 1.2520 });                                                    // 100 pips adverse of the live price -> deviation
  await open({ positionId: '5', stopRate: 1.24999 });                                                   // stop effectively at price
  mock.bid = 1.25; mock.offer = 1.2505; await open({ positionId: '6' }); mock.offer = 1.25005;          // 5 pip spread
  await open({ positionId: '7', direction: 'BUY', tpRate: 1.25006 });                                   // reward:risk
  const rs = reasons(copy).join(' | '); for (const w of ['STALE_SIGNAL', 'INCOMPLETE_NO_STOP', 'UNSUPPORTED_INSTRUMENT', 'ENTRY_DEVIATION_TOO_LARGE', 'SPREAD_TOO_WIDE']) assert.match(rs, new RegExp(w), w + ' in ' + rs);
  assert.equal(mock.createCalls, 0); await mock.stop();
});

test('lifecycle: disabled by default, unapproved/paused traders rejected, pause/resume works', async () => {
  const f = feed([]), { mock, copy } = await build({ f }); await tick(copy); f.positions = [pos()]; await tick(copy); assert.match(reasons(copy).join(), /COPY_TRADING_DISABLED/); assert.equal(mock.createCalls, 0);
  await copy.setEnabled(true); await copy.setTraderStatus('test', 'T1', 'PAUSED'); f.positions = [pos({ positionId: '2' })]; await tick(copy); assert.match(reasons(copy).join(), /TRADER_PAUSED/);
  const ev = { ...pos({ positionId: '9' }), type: 'OPEN', provider: 'test', traderId: 'GHOST', receivedAt: clock.t, key: 'test:GHOST:9:1' }; assert.ok((await copy.ingest(ev)).reasons.includes('TRADER_NOT_APPROVED'));
  await copy.setTraderStatus('test', 'T1', 'APPROVED'); f.positions = [pos({ positionId: '3', openedAt: clock.t })]; await tick(copy); assert.equal(mock.createCalls, 1); await mock.stop();
});

test('lifecycle: at £25 risk the IG minimum size rejects the trade (the real-world finding) and rejection details are surfaced', async () => {
  const f = feed([]), { mock, copy } = await build({ f, risk: { maxRiskPerTradeGbp: 25, maxOpenRiskGbp: 75 } }); await copy.setEnabled(true); await tick(copy);
  f.positions = [pos()]; await tick(copy); const r = copy.st.rejections.at(-1); assert.deepEqual(r.reasons, ['MIN_SIZE_EXCEEDS_RISK']); assert.ok(r.sizing.riskAtMinGbp > 25); assert.equal(mock.createCalls, 0); await mock.stop();
});

test('lifecycle: combined limits — max simultaneous, daily loss, hard caps, and risk never scales up after losses', async () => {
  const f = feed([]), { mock, copy, store } = await build({ f, risk: { maxRiskPerTradeGbp: 60, maxOpenRiskGbp: 200, maxSimultaneous: 2 } }); await copy.setEnabled(true); await tick(copy);
  f.positions = [pos({ positionId: '1' }), pos({ positionId: '2', pair: 'EUR/USD', openedAt: clock.t })]; await tick(copy); assert.equal(mock.createCalls, 2);
  f.positions.push(pos({ positionId: '3', pair: 'USD/JPY', stopRate: 1.2, tpRate: 1.3, openedAt: clock.t })); await tick(copy);
  assert.equal(mock.createCalls, 2); assert.match(reasons(copy).join(), /MAX_SIMULTANEOUS_TRADES|EXEC_MAX_OPEN_POSITIONS/);
  await assert.rejects(copy.setRisk({ maxRiskPerTradeGbp: HARD_CAPS.maxRiskPerTradeGbp + 1, maxOpenRiskGbp: 500 }), /cannot exceed/); await assert.rejects(copy.setRisk({ maxRiskPerTradeGbp: 300 }), /cannot exceed/);
  await assert.rejects(copy.setRisk({ maxRiskPerTradeGbp: 90, maxOpenRiskGbp: 50 }), /cannot exceed maxOpenRiskGbp/); await assert.rejects(copy.setMode('YOLO'), /DIRECT or CONSENSUS/);
  const sizes = []; for (let i = 0; i < 3; i++) { f.positions = []; await tick(copy); copy.st.links = {}; mock.positions.clear(); await store.upsertPosition({ dealId: 'LOSS' + i, epic: 'x', pair: 'GBP/USD', direction: 'BUY', size: 1, status: 'CLOSED', closedAt: new Date(clock.t), pnlGbp: -10 }); copy.st.pnlSeries.push({ at: clock.t, pnl: -10 });
    f.positions = [pos({ positionId: 'r' + i, openedAt: clock.t })]; await tick(copy); if (mock.lastCreate) sizes.push(mock.lastCreate.size); }
  assert.equal(sizes.length, 3); assert.ok(sizes.every((s) => s <= sizes[0] + 1e-9), 'size after losses is never larger than before: ' + sizes);
  await store.upsertPosition({ dealId: 'BIGLOSS', epic: 'x', pair: 'GBP/USD', direction: 'BUY', size: 1, status: 'CLOSED', closedAt: new Date(clock.t), pnlGbp: -150 }); f.positions = []; await tick(copy);
  assert.equal(copy.traderStatus(copy.traders[0]), 'SUSPENDED', 'five consecutive copied losses auto-suspend the trader'); assert.match(copy.st.traderStatus['test:T1'].reason, /CONSECUTIVE_LOSSES/);
  await copy.setTraderStatus('test', 'T1', 'APPROVED', 'manual re-approval');
  const before = mock.createCalls; f.positions = [pos({ positionId: 'dl', openedAt: clock.t })]; await tick(copy); assert.equal(mock.createCalls, before); assert.match(reasons(copy).join(), /DAILY_LOSS_LIMIT/); await mock.stop();
});

test('lifecycle: consensus mode waits for independent agreement, executes once, ignores same-group duplicates and times out otherwise', async () => {
  const traders = [{ provider: 'test', id: 'A', username: 'A', group: 'g1', score: { total: 85 }, status: 'APPROVED' }, { provider: 'test', id: 'B', username: 'B', group: 'g1', score: { total: 80 }, status: 'APPROVED' },
    { provider: 'test', id: 'C', username: 'C', group: 'g2', score: { total: 90 }, status: 'APPROVED' }];
  const f = feed([]), { mock, copy } = await build({ f, traders }); await copy.setMode('CONSENSUS'); await copy.setEnabled(true); await tick(copy);
  const ev = (id, k) => ({ ...pos({ positionId: k, openedAt: clock.t - 2000 }), type: 'OPEN', provider: 'test', traderId: id, receivedAt: clock.t, key: `test:${id}:${k}:1` });
  await copy.ingest(ev('A', 'a1')); await copy.ingest(ev('B', 'b1')); await copy._evaluateConsensus(); assert.equal(mock.createCalls, 0, 'two traders from the same group are one vote');
  await copy.ingest(ev('C', 'c1')); await copy._evaluateConsensus(); await copy._save(); assert.equal(mock.createCalls, 1, 'independent confirmation triggers exactly one trade'); assert.deepEqual(Object.values(copy.st.links)[0].consensus.independent, 2);
  const f2 = feed([]), b2 = await build({ f: f2, traders, mock }); await b2.copy.setMode('CONSENSUS'); await b2.copy.setEnabled(true); await tick(b2.copy); b2.copy.consensus.items = [];
  await b2.copy.ingest({ ...ev('A', 'z1'), pair: 'EUR/USD' }); clock.t += 400000; await b2.copy._evaluateConsensus(); assert.match(reasons(b2.copy).join(), /NO_CONSENSUS_IN_WINDOW/); await mock.stop();
});

test('lifecycle: status report exposes what the dashboard needs, including per-trader contribution', async () => {
  const f = feed([]), { mock, copy } = await build({ f }); await copy.setEnabled(true); await tick(copy); f.positions = [pos()]; await tick(copy); f.positions = []; await tick(copy);
  const s = await copy.status(); assert.equal(s.enabled, true); assert.equal(s.killed, false); assert.ok(s.providers.test.healthy); assert.equal(s.traders[0].copied.n, 1); assert.equal(s.recentTrades.length, 1);
  assert.ok(s.curve.length >= 2 && Number.isFinite(s.drawdownPct)); assert.ok(s.hardCaps.maxRiskPerTradeGbp); assert.match(s.note, /REALISED/); await mock.stop();
});
