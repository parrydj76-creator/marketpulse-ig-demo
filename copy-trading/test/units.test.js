'use strict';
// NOTE: every trade history below is a TEST FIXTURE built to exercise the screening rules. None of it is, or pretends to be, a real trader.
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const S = require('../src/scoring');
const { SnapshotDiffer, validateOpen, fromEtoro } = require('../src/signals');
const { sizeForRisk } = require('../src/sizing');
const { checkPortfolio, DEFAULT_COPY_RISK } = require('../src/risk');
const { confidence, ConsensusTracker } = require('../src/filter');
const { verifyWebhook, parseWebhook } = require('../src/providers/webhook');
const { createEtoroProvider, ProviderError } = require('../src/providers/etoro');
const M = require('../src/monitor');

const NOW = Date.UTC(2026, 11, 7), DAY = 86400000, PAIRS = ['EUR/USD', 'GBP/USD', 'USD/JPY', 'AUD/USD'];
// months of history, 18 trades/month, wins/losses vary by month so returns are positive but not identical
function fixture({ months = 20, win = 0.5, loss = 0.4, escalate = false, grid = false, bigTrade = 0, flat = false, leverage = 10 } = {}) {
  const t = []; let id = 0; const start = NOW - months * 30.4375 * DAY;
  for (let m = 0; m < months; m++) {
    const wins = flat ? 9 : [9, 10, 11, 12, 13][m % 5], seq = [...Array(wins).fill('W'), ...Array(18 - wins).fill('L')]; let size = 1;
    seq.forEach((r, i) => {
      const openT = start + m * 30.4375 * DAY + i * 40 * 3600000, closeT = openT + 4 * 3600000; if (r === 'L' && escalate) size *= 2; if (r === 'W') size = 1;
      const base = flat ? 0.1 : win, ret = r === 'W' ? base : -(flat ? 0.1 : loss);
      t.push({ id: ++id, pair: PAIRS[i % 4], dir: 'BUY', openT, closeT, retPct: ret, size: escalate && r === 'L' ? size : 1, openRate: 1, closeRate: 1, leverage });
    });
    if (grid) for (let g = 0; g < 5; g++) t.push({ id: ++id, pair: 'EUR/USD', dir: 'BUY', openT: start + m * 30.4375 * DAY + 20 * DAY + g * 60000, closeT: start + m * 30.4375 * DAY + 22 * DAY, retPct: 0.05, size: 1, openRate: 1.1 - g * 0.002, closeRate: 1.1, leverage });
  }
  if (bigTrade) t.push({ id: ++id, pair: 'EUR/USD', dir: 'BUY', openT: start + 5 * DAY, closeT: start + 6 * DAY, retPct: bigTrade, size: 1, openRate: 1, closeRate: 1, leverage });
  return t;
}

test('scoring: a steady, controlled trader passes every screen and scores well; weights sum to 100', () => {
  const s = S.computeStats(fixture(), { now: NOW }), sc = S.screen(s); assert.deepEqual(sc.reasons, []); assert.ok(sc.eligible);
  assert.ok(s.n >= 100 && s.historyMonths >= 12 && s.pf > 1.5 && s.maxDDPct < 15);
  assert.equal(Object.values(S.WEIGHTS).reduce((a, b) => a + b, 0), 100);
  const sco = S.score(s, { reliability: 1 }); assert.ok(sco.total > 50 && sco.total <= 100, 'score ' + sco.total);
  for (const [k, v] of Object.entries(sco.parts)) assert.ok(v >= 0 && v <= S.WEIGHTS[k] + 1e-9, k);
  assert.ok(S.score(s, { reliability: null }).parts.reliability === 0, 'unmeasured reliability is never assumed');
});
test('scoring: martingale, grid, single-trade reliance and short history are each rejected with an explicit reason', () => {
  const why = (f, o) => S.screen(S.computeStats(f, { now: NOW, ...o })).reasons.join(' ');
  assert.match(why(fixture({ escalate: true })), /MARTINGALE_PATTERN/);
  assert.match(why(fixture({ grid: true })), /GRID_DEPTH_\d+/);
  assert.match(why(fixture({ flat: true, bigTrade: 30 })), /RELIES_ON_SINGLE_TRADE/);
  assert.match(why(fixture({ months: 5 })), /HISTORY_/);
  assert.match(why(fixture({ leverage: 400 })), /LEVERAGE_400/);
  assert.match(why(fixture({ win: 0.2, loss: 0.4 })), /PF_|NET_NOT_POSITIVE/);
  assert.deepEqual(S.screen({ n: 0 }).reasons, ['NO_TRADES']);
});
test('scoring: ranking puts eligible first, never picks two traders from one strategy group, and skips highly correlated traders', () => {
  const good = fixture(), other = fixture({ win: 0.55, loss: 0.4 }), bad = fixture({ escalate: true });
  const r = S.rankTraders([{ id: 'bad', trades: bad }, { id: 'A', group: 'g1', trades: good }, { id: 'B', group: 'g1', trades: other }, { id: 'C', group: 'g2', trades: fixture({ win: 0.6, loss: 0.4 }) }], { now: NOW, maxCorr: 0.999 });
  assert.equal(r.ranked[r.ranked.length - 1].id, 'bad'); assert.ok(!r.selected.includes('bad'));
  assert.equal(r.selected.filter((id) => id === 'A' || id === 'B').length, 1, 'same group counts once');
  const strict = S.rankTraders([{ id: 'A', group: 'g1', trades: good }, { id: 'C', group: 'g2', trades: fixture({ win: 0.6, loss: 0.4 }) }], { now: NOW, maxCorr: 0.5 });
  assert.equal(strict.selected.length, 1, 'near-identical monthly return streams are not independent');
});

test('signals: first snapshot is a BASELINE (existing trades never copied); OPEN/MODIFY/PARTIAL/CLOSE are detected once', () => {
  const d = new SnapshotDiffer(), p = (o = {}) => ({ positionId: '1', pair: 'EUR/USD', direction: 'BUY', openRate: 1.1, stopRate: 1.09, tpRate: 1.12, openedAt: 1000, sizePct: 2, isMirror: false, ...o });
  let r = d.diff('x', 't', [p()], 5000); assert.ok(r.baseline); assert.equal(r.events.length, 0);
  r = d.diff('x', 't', [p(), p({ positionId: '2', openedAt: 6000 })], 7000); assert.deepEqual(r.events.map((e) => e.type + e.positionId), ['OPEN2']);
  r = d.diff('x', 't', [p({ stopRate: 1.095 }), p({ positionId: '2', openedAt: 6000 })], 8000); assert.deepEqual(r.events.map((e) => e.type), ['MODIFY']); assert.equal(r.events[0].prevStopRate, 1.09);
  r = d.diff('x', 't', [p({ stopRate: 1.095, sizePct: 1 }), p({ positionId: '2', openedAt: 6000 })], 9000); assert.deepEqual(r.events.map((e) => e.type), ['PARTIAL_CLOSE']);
  r = d.diff('x', 't', [p({ stopRate: 1.095, sizePct: 1 })], 9500); assert.deepEqual(r.events.map((e) => e.type + e.positionId), ['CLOSE2']);
  r = d.diff('x', 't', [p({ stopRate: 1.095, sizePct: 1 })], 9900); assert.equal(r.events.length, 0, 'no repeat events on an unchanged snapshot');
  const d2 = new SnapshotDiffer(JSON.parse(JSON.stringify(d.export()))); r = d2.diff('x', 't', [], 12000); assert.deepEqual(r.events.map((e) => e.type), ['CLOSE'], 'a persisted snapshot detects closes that happened while the bot was down');
  const m = new SnapshotDiffer(); m.diff('x', 'm', [], 1); r = m.diff('x', 'm', [p({ isMirror: true })], 2); assert.equal(r.events.length, 0, 'copied-from-others positions are not the trader\'s own decisions');
});
test('signals: stale, incomplete, wrong-side and unsupported signals are rejected', () => {
  const ok = { pair: 'EUR/USD', direction: 'BUY', openRate: 1.1, stopRate: 1.09, tpRate: 1.12, openedAt: 1e6 - 5000 };
  assert.deepEqual(validateOpen(ok, { now: 1e6 }), []);
  assert.deepEqual(validateOpen({ ...ok, openedAt: 1e6 - 500000 }, { now: 1e6 }), ['STALE_SIGNAL']);
  assert.ok(validateOpen({ ...ok, stopRate: null }, { now: 1e6 }).includes('INCOMPLETE_NO_STOP'));
  assert.ok(validateOpen({ ...ok, stopRate: 1.11 }, { now: 1e6 }).includes('INCOMPLETE_STOP_ON_WRONG_SIDE'));
  assert.ok(validateOpen({ ...ok, pair: null }, { now: 1e6 }).includes('UNSUPPORTED_INSTRUMENT'));
  assert.ok(validateOpen({ ...ok, direction: null }, { now: 1e6 }).includes('INCOMPLETE_NO_DIRECTION'));
  assert.ok(validateOpen({ ...ok, openedAt: 1e6 + 120000 }, { now: 1e6 }).includes('FUTURE_TIMESTAMP'));
});
test('eToro field mapping follows the published schema; unknown instruments stay unmapped; zero stop = missing', () => {
  const n = fromEtoro({ positionId: 9, openTimestamp: '2026-12-01T10:00:00Z', openRate: 1.2, instrumentId: 777, isBuy: false, leverage: 10, takeProfitRate: 1.19, stopLossRate: 1.21, investmentPct: 3.5 }, { 777: 'GBP/USD' });
  assert.deepEqual([n.pair, n.direction, n.openRate, n.stopRate, n.tpRate, n.sizePct, n.positionId], ['GBP/USD', 'SELL', 1.2, 1.21, 1.19, 3.5, '9']);
  assert.equal(fromEtoro({ positionId: 1, instrumentId: 5, isBuy: true, stopLossRate: 0 }, {}).pair, null); assert.equal(fromEtoro({ positionId: 1, instrumentId: 5, isBuy: true, stopLossRate: 0 }, {}).stopRate, null);
});

test('sizing: GBP-risk based, includes spread+slippage, and REJECTS when IG minimum size exceeds the risk budget', () => {
  const ok = sizeForRisk({ riskGbp: 25, stopPips: 10, spreadPips: 1, slippagePips: 0, pipValueGbpPerSize: 0.77, minSize: 0.1 }); assert.ok(ok.ok); assert.ok(ok.riskGbp <= 25); assert.ok(ok.size >= 0.1);
  const big = sizeForRisk({ riskGbp: 25, stopPips: 12, spreadPips: 0.9, slippagePips: 0.3, pipValueGbpPerSize: 7.68, minSize: 1 }); assert.equal(big.reason, 'MIN_SIZE_EXCEEDS_RISK'); assert.ok(big.riskAtMinGbp > 90 && big.maxStopPipsAtMin < 3);
  assert.equal(sizeForRisk({ riskGbp: 25, stopPips: 10, pipValueGbpPerSize: 1, minSize: 0 }).reason, 'BROKER_MIN_SIZE_UNKNOWN');
  assert.equal(sizeForRisk({ riskGbp: 0, stopPips: 10, pipValueGbpPerSize: 1, minSize: 1 }).reason, 'RISK_BUDGET_NOT_POSITIVE');
  const a = sizeForRisk({ riskGbp: 50, stopPips: 10, pipValueGbpPerSize: 1, minSize: 0.1 }), b = sizeForRisk({ riskGbp: 50, stopPips: 20, pipValueGbpPerSize: 1, minSize: 0.1 }); assert.ok(a.size > b.size, 'wider stop -> smaller size (risk constant)');
});
test('risk: daily loss, drawdown, simultaneous, combined open risk, duplicates and currency exposure are all enforced', () => {
  const c = DEFAULT_COPY_RISK, base = { cfg: c, open: [], newRiskGbp: 25, pair: 'EUR/USD', direction: 'BUY', dailyPnlGbp: 0, realisedPnlSeries: [] };
  assert.deepEqual(checkPortfolio(base), []);
  assert.ok(checkPortfolio({ ...base, dailyPnlGbp: -100 }).includes('DAILY_LOSS_LIMIT'));
  assert.ok(checkPortfolio({ ...base, realisedPnlSeries: [-300, -250] }).includes('ACCOUNT_DRAWDOWN_LIMIT'));
  const three = [{ pair: 'USD/JPY', direction: 'SELL', riskGbp: 25 }, { pair: 'GBP/USD', direction: 'SELL', riskGbp: 25 }, { pair: 'AUD/USD', direction: 'BUY', riskGbp: 25 }];
  assert.ok(checkPortfolio({ ...base, open: three }).includes('MAX_SIMULTANEOUS_TRADES')); assert.ok(checkPortfolio({ ...base, open: three.slice(0, 2), newRiskGbp: 30 }).includes('MAX_COMBINED_OPEN_RISK'));
  assert.ok(checkPortfolio({ ...base, open: [{ pair: 'EUR/USD', direction: 'BUY', riskGbp: 25 }] }).includes('PAIR_ALREADY_OPEN'));
  const longUsd = [{ pair: 'USD/JPY', direction: 'BUY', riskGbp: 10 }, { pair: 'USD/CAD', direction: 'BUY', riskGbp: 10 }];
  assert.ok(checkPortfolio({ ...base, open: longUsd, pair: 'USD/CHF', direction: 'BUY', newRiskGbp: 10 }).includes('CURRENCY_EXPOSURE_USD'), 'a third long-USD position is correlated exposure');
  assert.ok(!checkPortfolio({ ...base, open: longUsd, pair: 'EUR/USD', direction: 'BUY', newRiskGbp: 10 }).some((x) => x.startsWith('CURRENCY_EXPOSURE_EUR')), 'unrelated currency is fine');
});
test('confidence: hard rejections cannot be outweighed by score; threshold applies to the rest', () => {
  const ev = { pair: 'EUR/USD' }, cfg = DEFAULT_COPY_RISK, ctx = { trader: { score: 95 }, ev, spreadPips: 0.5, deviationPips: 0.2, ageSec: 5, stopPips: 12, tpPips: 24, atrPips: 8, newsEvent: null, cfg };
  const good = confidence(ctx); assert.ok(good.accept && good.score >= 75, 'score ' + good.score);
  for (const [o, why] of [[{ ageSec: 500 }, 'STALE_SIGNAL'], [{ spreadPips: 4 }, 'SPREAD_TOO_WIDE'], [{ deviationPips: 9 }, 'ENTRY_DEVIATION_TOO_LARGE'], [{ tpPips: 6 }, 'REWARD_RISK_TOO_LOW'], [{ newsEvent: { name: 'NFP' } }, 'HIGH_IMPACT_NEWS_WINDOW'], [{ trader: { score: 95, pairStats: { 'EUR/USD': { n: 40, pf: 0.8 } } } }, 'TRADER_LOSES_ON_THIS_PAIR']]) {
    const r = confidence({ ...ctx, ...o }); assert.ok(r.hard.includes(why), why); assert.equal(r.accept, false); }
  assert.equal(confidence({ ...ctx, trader: { score: 20 } }).accept, false, 'a weak trader scores below threshold without any hard failure');
});
test('consensus: traders sharing a strategy group count once; opposing views are surfaced', () => {
  const t = new ConsensusTracker(), e = (id, dir = 'BUY') => ({ key: id, pair: 'EUR/USD', direction: dir, traderId: id });
  t.add(e('a'), 'g1', 80, 1000); t.add(e('b'), 'g1', 70, 1100); let a = t.agreement('EUR/USD', 'BUY', 1200, 300000); assert.equal(a.independent, 1);
  t.add(e('c'), 'g2', 60, 1300); a = t.agreement('EUR/USD', 'BUY', 1400, 300000); assert.equal(a.independent, 2); assert.equal(a.lead.traderId, 'a', 'highest-scoring trader supplies the levels');
  t.add(e('d', 'SELL'), 'g3', 90, 1500); assert.equal(t.agreement('EUR/USD', 'BUY', 1600, 300000).opposed, 1);
  t.prune(1e9, 300000); assert.equal(t.export().length, 0);
});

test('webhook auth: valid HMAC passes; tampering, replay, wrong secret and missing secret fail', () => {
  const secret = 's3cret', body = JSON.stringify({ event: 'OPEN' }), ts = 1e12, sig = (b, t, s) => 'sha256=' + crypto.createHmac('sha256', s).update(`${t}.${b}`).digest('hex');
  const v = (o) => verifyWebhook({ rawBody: body, headers: { 'x-timestamp': String(ts), 'x-signature': sig(body, ts, secret) }, secret, now: ts + 1000, ...o });
  assert.ok(v().ok); assert.equal(v({ rawBody: body + ' ' }).reason, 'BAD_SIGNATURE'); assert.equal(v({ now: ts + 120000 }).reason, 'BAD_OR_STALE_TIMESTAMP');
  assert.equal(v({ secret: 'other' }).reason, 'BAD_SIGNATURE'); assert.equal(v({ secret: '' }).reason, 'WEBHOOK_SECRET_NOT_SET');
  assert.equal(parseWebhook({ event: 'OPEN' }).ok, false); const p = parseWebhook({ provider: 'p', traderId: 't', event: 'OPEN', positionId: 1, pair: 'EUR/USD', direction: 'BUY', entry: 1.1, stop: 1.09, openedAt: '2026-12-01T10:00:00Z' }, { now: 5 });
  assert.ok(p.ok); assert.equal(p.ev.key, 'p:t:1:' + Date.parse('2026-12-01T10:00:00Z'));
});
test('eToro adapter: sends the documented auth headers, backs off on 429, and refuses to run without a verified instrument map', async () => {
  assert.throws(() => createEtoroProvider({ apiKey: 'a', userKey: 'u', instrumentMap: {} }), /ETORO_INSTRUMENT_MAP/); assert.throws(() => createEtoroProvider({ instrumentMap: { 1: 'EUR/USD' } }), /ETORO_API_KEY/);
  let t = 0, calls = [], status = 200; const fetchImpl = async (url, o) => { calls.push({ url, h: o.headers }); return { status, ok: status === 200, headers: { get: (k) => (k === 'retry-after' ? '30' : null) }, json: async () => ({ positions: [{ positionId: 1, instrumentId: 1, isBuy: true, openRate: 1.1, stopLossRate: 1.09, openTimestamp: '2026-12-01T10:00:00Z', investmentPct: 1 }] }) }; };
  const p = createEtoroProvider({ apiKey: 'AK', userKey: 'UK', instrumentMap: { 1: 'EUR/USD' }, fetchImpl, now: () => t });
  const r = await p.fetchPositions('some user'); assert.equal(r[0].pair, 'EUR/USD'); assert.match(calls[0].url, /user-info\/people\/some%20user\/portfolio\/live$/); assert.equal(calls[0].h['x-api-key'], 'AK'); assert.equal(calls[0].h['x-user-key'], 'UK'); assert.match(calls[0].h['x-request-id'], /^[0-9a-f-]{36}$/);
  status = 429; await assert.rejects(p.fetchPositions('u'), (e) => e instanceof ProviderError && e.code === 'RATE_LIMIT' && e.retryAfterSec === 30);
  status = 200; await assert.rejects(p.fetchPositions('u'), (e) => e.code === 'BACKOFF'); t = 31000; assert.equal((await p.fetchPositions('u')).length, 1);
  status = 403; await assert.rejects(p.fetchPositions('u'), (e) => e.code === 'AUTH'); assert.equal(p.minPollGapMs(5), 6250);
});
test('monitor: immediate suspension on risk breaches, hysteresis on performance, behaviour-change detection, replacement only suggested with margin', () => {
  const tr = (n, pnl, o = {}) => Array.from({ length: n }, (_, i) => ({ provider: 'p', traderId: 'T', closedAt: 1000 + i, openedAt: 1000 + i * 1e6, pnlGbp: typeof pnl === 'function' ? pnl(i) : pnl, source: { sizePct: 1 }, ...o }));
  const cfg = { equityGbp: 10000 }, traders = [{ provider: 'p', id: 'T' }], run = (trades, status = {}) => M.evaluateAll({ trades, traders, status, cfg, now: 1e12 }).actions;
  assert.ok(run(tr(5, -10))[0].reasons[0].startsWith('CONSECUTIVE_LOSSES_5')); assert.deepEqual(run(tr(4, -10)), []);
  assert.ok(run([{ ...tr(1, -250)[0] }])[0].reasons.some((r) => r.startsWith('COPY_DRAWDOWN_GBP')), '2% of equity');
  const poor = tr(40, (i) => (i % 3 === 0 ? 20 : -15)); assert.ok(M.copyStats(poor).pf < 0.8); assert.ok(run(poor)[0].reasons.some((r) => r.startsWith('COPY_PF_')));
  assert.deepEqual(run(poor, { 'p:T': { status: 'APPROVED', at: 1e12 - 86400000 } }), [], 'recently re-approved: hysteresis prevents churn');
  assert.deepEqual(run(poor, { 'p:T': { status: 'SUSPENDED', at: 0 } }), [], 'already suspended');
  const shift = tr(20, (i) => (i % 2 ? 5 : -4)).map((t, i) => ({ ...t, source: { sizePct: i >= 10 ? 3 : 1 } })); assert.ok(run(shift)[0].reasons.some((r) => r.startsWith('BEHAVIOUR_CHANGE_SIZE')));
  const rk = [{ id: 'A', eligible: true, score: { total: 60 } }, { id: 'B', eligible: true, score: { total: 65 } }, { id: 'C', eligible: true, score: { total: 90 } }, { id: 'D', eligible: false, score: { total: 99 } }];
  assert.deepEqual(M.suggestReplacements(rk, ['A', 'B']).map((x) => x.id), ['C']); assert.deepEqual(M.suggestReplacements(rk, ['A', 'C'], 40), []);
});
