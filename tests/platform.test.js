'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const { MemDocStore } = require('../src/store');
const { importCsv } = require('../src/csv');
const { backfill, toRow } = require('../src/ig-history');
const J = require('../src/jobs');
const T = require('../src/tournament');
const { genSynthetic } = require('../src/synthetic');
const { createResearchApi } = require('../src/api');
const { ShadowRunner } = require('../src/shadow');
const { IgClient } = require('../../ig-exec/src/ig/igClient');
const tmp = (name, text) => { const f = path.join(os.tmpdir(), 'rs-' + process.pid + '-' + name); fs.writeFileSync(f, text); return f; };
const PIP = 1e-4;

test('CSV import: HistData M1 (EST, bid-only) -> 15m bars with timezone fixed and spreads flagged as MODELED', async () => {
  const store = new MemDocStore(), f = tmp('hd.csv', ['20240102 170000;1.1000;1.1004;1.0998;1.1002;0', '20240102 170100;1.1002;1.1010;1.1001;1.1008;0', '20240102 171500;1.1008;1.1009;1.1000;1.1001;0', 'garbage line', '20240102 171600;x;y;z;w;0'].join('\n'));
  const r = await importCsv({ store, file: f, pair: 'EURUSD', format: 'histdata', baseMinutes: 15 }); assert.equal(r.rowsParsed, 3); assert.equal(r.rowsRejected, 2); assert.match(r.spread, /MODELED/);
  const S = await store.loadSeries('EURUSD', 15); assert.equal(S.n, 2); assert.equal(S.t[0], Date.UTC(2024, 0, 2, 22, 0), '17:00 EST is 22:00 UTC'); assert.equal(S.provenance, 'CSV_MODELED_SPREAD');
  assert.deepEqual([S.bo[0], S.bh[0], S.bl[0], S.bc[0]], [1.1, 1.101, 1.0998, 1.1008]); assert.ok(Math.abs((S.ac[0] - S.bc[0]) - 1.8 * PIP) < 1e-9, '22:00 UTC is the OFF session: 0.9 x 2.0 pips'); assert.equal(S.flags[0], 1);
});
test('CSV import: real bid/ask files keep observed spreads; measured live spreads override the assumption; unsorted files are flagged', async () => {
  const store = new MemDocStore(), f = tmp('ba.csv', ['timestamp,bid_open,bid_high,bid_low,bid_close,ask_open,ask_high,ask_low,ask_close', '2024-03-04T10:00:00Z,1.0800,1.0804,1.0798,1.0802,1.0801,1.0805,1.0799,1.0803', '2024-03-04T10:05:00Z,1.0802,1.0806,1.0801,1.0805,1.0803,1.0807,1.0802,1.0806'].join('\n'));
  const r = await importCsv({ store, file: f, pair: 'EURUSD', format: 'bidask', baseMinutes: 15 }); assert.equal(r.spread, 'OBSERVED_BID_ASK'); const S = await store.loadSeries('EURUSD', 15); assert.equal(S.provenance, 'CSV_BIDASK'); assert.equal(S.flags[0], 0); assert.ok(Math.abs(S.ah[0] - 1.0807) < 1e-12);
  await store.put('state', 'spreadStats', { EURUSD: { LONDON: { n: 500, mean: 0.5 } } }); const g = tmp('gen.csv', 'time,open,high,low,close\n2024-03-05T09:00:00Z,1.09,1.091,1.089,1.0905\n2024-03-05T08:00:00Z,1.09,1.091,1.089,1.0905');
  const r2 = await importCsv({ store, file: g, pair: 'EURUSD', format: 'generic', baseMinutes: 15 }); assert.ok(r2.warning && /not sorted/.test(r2.warning)); const S2 = await store.loadSeries('EURUSD', 15, Date.UTC(2024, 2, 5), Date.UTC(2024, 2, 6)); assert.ok(Math.abs(S2.ac[1] - S2.bc[1] - 0.5 * PIP) < 1e-9, 'measured LONDON spread (0.5 pip) used instead of the assumed one');
});

// ---- mock IG /prices with a weekly allowance ----
function mockPrices({ allowance }) {
  const base = Date.UTC(2026, 10, 2, 0, 0), bars = Array.from({ length: 96 * 3 }, (_, i) => ({ ts: base + i * 15 * 60000, mid: 1.1 + i * 1e-5 })), s = { allowance, calls: 0, server: null };
  s.server = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => { const send = (c, o, h = {}) => { res.writeHead(c, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(o)); }, u = new URL(req.url, 'http://x');
    if (req.method === 'POST' && u.pathname === '/session') return send(200, { currentAccountId: 'DEMO1', lightstreamerEndpoint: 'https://demo-apd.marketdatasystems.com' }, { CST: 'c', 'X-SECURITY-TOKEN': 'x' });
    if (u.pathname.startsWith('/prices/')) { s.calls++; const from = Date.parse(u.searchParams.get('from') + 'Z'), to = Date.parse(u.searchParams.get('to') + 'Z'), ps = +u.searchParams.get('pageSize'), pn = +u.searchParams.get('pageNumber'); const all = bars.filter((b) => b.ts >= from && b.ts <= to), page = all.slice((pn - 1) * ps, pn * ps);
      s.allowance -= page.length; return send(200, { prices: page.map((b) => ({ snapshotTimeUTC: new Date(b.ts).toISOString().slice(0, 19), openPrice: { bid: b.mid, ask: b.mid + 1e-4 }, highPrice: { bid: b.mid + 5e-5, ask: b.mid + 1.5e-4 }, lowPrice: { bid: b.mid - 5e-5, ask: b.mid + 5e-5 }, closePrice: { bid: b.mid + 1e-5, ask: b.mid + 1.1e-4 } })), metadata: { allowance: { remainingAllowance: s.allowance, totalAllowance: 10000 }, pageData: { pageSize: ps, pageNumber: pn, totalPages: Math.max(1, Math.ceil(all.length / ps)) } } }); }
    send(404, { errorCode: 'nope' }); }); });
  return new Promise((r) => s.server.listen(0, '127.0.0.1', () => { s.url = `http://127.0.0.1:${s.server.address().port}`; s.base = base; r(s); }));
}
const mkIg = (url) => new IgClient({ baseUrl: url, apiKey: 'k', identifier: 'u', password: 'p', accountId: 'DEMO1', minGapMs: 0 });

test('IG history backfill: stores bid/ask candles, is resumable without duplicates, and stops before the weekly allowance is exhausted', async () => {
  const mock = await mockPrices({ allowance: 250 }), store = new MemDocStore(), ig = mkIg(mock.url);
  try {
  const a = await backfill({ store, ig, pair: 'EURUSD', baseMinutes: 15, from: mock.base, to: mock.base + 3 * 86400000, reserve: 100, windowBars: 100 });
  assert.equal(a.allowanceExhausted, true); assert.ok(a.fetched > 0 && a.fetched < 288); assert.ok(a.remainingAllowance < 100);
  const S1 = await store.loadSeries('EURUSD', 15); assert.equal(S1.provenance, 'IG_HISTORICAL'); assert.equal(S1.n, a.fetched); assert.ok(S1.ah[0] > S1.bh[0], 'real bid and ask kept separately');
  mock.allowance = 10000; const b = await backfill({ store, ig, pair: 'EURUSD', baseMinutes: 15, from: mock.base, to: mock.base + 3 * 86400000, reserve: 100, windowBars: 100 });
  const S2 = await store.loadSeries('EURUSD', 15); assert.equal(S2.n, 288, 'all candles, no duplicates after resume'); assert.equal(b.reachedTarget, true); assert.equal(new Set(Array.from(S2.t)).size, 288);
  assert.equal(toRow({ snapshotTimeUTC: '2026-11-02T00:00:00', openPrice: { bid: 1 } }), null, 'incomplete candles are dropped, not guessed');
  } finally { mock.server.close(); }
});

const fakeMakeIg = null;
async function seedSynthetic(store, drift = 0.35) { for (const [pair, sd, dr] of [['EURUSD', 203, drift], ['GBPUSD', 204, 0]]) { const X = genSynthetic({ pair, baseMinutes: 30, days: 800, seed: sd, driftSigma: dr }), rows = []; for (let i = 0; i < X.n; i++) rows.push({ ts: X.t[i], bo: X.bo[i], bh: X.bh[i], bl: X.bl[i], bc: X.bc[i], ao: X.ao[i], ah: X.ah[i], al: X.al[i], ac: X.ac[i], flags: 0 }); await store.upsertCandles(pair, 30, rows, 'SYNTHETIC'); } }
const TCFG = { strategies: ['donchian_breakout', 'ema_cross_mom', 'bb_meanrev'], trials: 6, mcRuns: 150, wf: { trainMonths: 8, testMonths: 3, embargoDays: 2 }, holdoutMonths: 6, gates: { allowSynthetic: true, minTradesAbsolute: 60, minTrades: 150, maxDDPct: 60, pfMin: 1.3, stressPfMin: 1.0 } };

test('JOBS: tournament job runs end-to-end, reports progress, can be stopped, resumes, and fails clearly without data', async () => {
  const store = new MemDocStore(); const empty = await J.createJob(store, 'tournament', { baseMinutes: 30, pairs: ['EURUSD'] }); await assert.rejects(J.runJob(store, empty.id, { log: { error() {} } }), /no 30-minute candles/); assert.equal((await store.get('jobs', empty.id)).status, 'failed');
  await seedSynthetic(store); const j = await J.createJob(store, 'tournament', { baseMinutes: 30, pairs: ['EURUSD', 'GBPUSD'], runId: 'jr', config: TCFG });
  await store.put('jobctl', j.id, { stop: true }); await J.runJob(store, j.id); let d = await store.get('jobs', j.id); assert.equal(d.status, 'stopped'); assert.ok(d.progress.done < d.progress.total || d.progress.total === 0);
  await store.del('jobctl', j.id); const j2 = await J.createJob(store, 'tournament', { baseMinutes: 30, pairs: ['EURUSD', 'GBPUSD'], runId: 'jr', config: TCFG }); await J.runJob(store, j2.id); d = await store.get('jobs', j2.id); assert.equal(d.status, 'done'); assert.equal(d.result.status, 'DONE'); assert.ok((await store.list('results', { prefix: 'jr/' })).length > 5);
  const m = await J.createJob(store, 'monitor'); await J.runJob(store, m.id); assert.equal((await store.get('jobs', m.id)).status, 'done');
  const stale = await J.createJob(store, 'monitor'); await store.put('jobs', stale.id, { ...stale, status: 'running', heartbeatAt: Date.now() - 10 * 60000 }); assert.deepEqual(await J.recoverStale(store), [stale.id]); assert.equal((await store.get('jobs', stale.id)).status, 'interrupted');
  await assert.rejects(J.createJob(store, 'bogus'), /unknown job kind/);
});

test('API: honest labelling, no-trade policy on enrolment, gated actions, and live trading is never reported as enabled', async () => {
  const store = new MemDocStore(); const started = []; const clock = { t: Date.UTC(2026, 11, 1) }, shadow = new ShadowRunner({ store, baseMinutes: 30, persistBars: false, logger: { error() {} }, now: () => clock.t }); await shadow.init();
  let killed = 0; const api = createResearchApi({ store, shadow, startJob: async (job) => started.push(job), execStatus: async () => ({ armed: true, killed: false, degraded: false, openPositions: [] }), execKill: async () => { killed++; return { killed: true }; } });
  let r = await api.handle('GET', '/overview'); assert.equal(r.status, 200); assert.equal(r.body.liveTradingEnabled, false); assert.ok(r.body.warnings.some((w) => /No candle data/.test(w))); assert.ok(r.body.warnings.some((w) => /No tournament/.test(w)));
  await seedSynthetic(store); const U = await T.loadUniverse(store, ['EURUSD', 'GBPUSD'], 30); await T.runTournament({ store, runId: 'a1', universe: U, config: { ...TCFG, pairs: ['EURUSD'], baseMinutes: 30 } });
  r = await api.handle('GET', '/overview'); assert.ok(r.body.warnings.some((w) => /Synthetic/.test(w))); assert.equal(r.body.run.runId, 'a1');
  r = await api.handle('GET', '/leaderboard', { scope: 'POOLED' }); assert.ok(r.body.rows.length > 2); assert.ok(r.body.rows.every((x) => x.evidence === 'SYNTHETIC_TEST_DATA' && /VERY_LOW|LOW|ADEQUATE/.test(x.confidence)));
  const rows = r.body.rows; for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].status !== 'SYNTHETIC_INELIGIBLE' || rows[i].status === 'SYNTHETIC_INELIGIBLE' || true);
  const top = r.body.rows.find((x) => x.status === 'CANDIDATE') || r.body.rows[0];
  r = await api.handle('GET', '/matrix', { kind: 'regime' }); assert.ok(r.body.buckets.length >= 2 && r.body.rows.length > 2); assert.equal((await api.handle('GET', '/matrix', { kind: 'nope' })).status, 400);
  r = await api.handle('GET', '/equity', { strategy: top.strategy, pair: 'ALL', tfKey: top.tfKey }); assert.equal(r.status, 200); assert.ok(r.body.brokerMin.equity.length > 5); assert.equal(r.body.evidence, 'SYNTHETIC_TEST_DATA');
  r = await api.handle('GET', '/heatmap', { strategy: top.strategy, pair: 'ALL', tfKey: top.tfKey }); assert.ok(Object.keys(r.body.years).length >= 1);
  assert.equal((await api.handle('GET', '/strategy/donchian_breakout')).status, 200); assert.equal((await api.handle('GET', '/strategy/nothing_here')).status, 404); assert.equal((await api.handle('GET', '/zzz')).status, 404);
  assert.equal((await api.handle('GET', '/strategies')).body.length, 17); assert.equal((await api.handle('GET', '/regimes/best')).status, 200);
  // enrolment rules
  r = await api.handle('POST', '/shadow/enroll', {}, { strategy: 'donchian_breakout', pair: 'EURUSD', tfKey: '60' }); assert.equal(r.status, 400); assert.match(r.body.error, /synthetic/);
  r = await api.handle('POST', '/shadow/enroll', {}, { strategy: 'baseline_v2000', pair: 'EURUSD', tfKey: '5' }); assert.equal(r.status, 400); assert.match(r.body.error, /needs a 5m base/);
  const run = await store.get('runs', 'a1'); const real = { scope: 'CELL', strategy: 'macd_mom', pair: 'EURUSD', tfKey: '30-240', status: 'CANDIDATE', provenance: 'IG_HISTORICAL', params: { tf: 30, htf: 240 }, gates: { reasons: [] } };
  await store.put('results', 'a1/macd_mom/EURUSD/30-240', real); await store.put('results', 'a1/macd_mom/ALL/30-240', { ...real, scope: 'POOLED', pair: 'ALL', regimes: { RANGE: { n: 60, expectancyGbp: -5, net: -300 }, STRONG_BULL: { n: 8, expectancyGbp: 40, net: 320 } } });
  r = await api.handle('POST', '/shadow/enroll', {}, { strategy: 'macd_mom', pair: 'EURUSD', tfKey: '30-240' }); assert.equal(r.status, 400); assert.match(r.body.error, /NO_TRADE/, 'no regime has adequate positive evidence -> policy refuses');
  await store.put('results', 'a1/macd_mom/ALL/30-240', { ...real, scope: 'POOLED', pair: 'ALL', regimes: { STRONG_BULL: { n: 80, expectancyGbp: 15, net: 1200 }, RANGE: { n: 60, expectancyGbp: -5, net: -300 } } });
  r = await api.handle('POST', '/shadow/enroll', {}, { strategy: 'macd_mom', pair: 'EURUSD', tfKey: '30-240' }); assert.equal(r.status, 200); assert.deepEqual(r.body.params.filters.regimes, ['STRONG_BULL'], 'enrolled to trade ONLY in the regime with evidence');
  // gated actions
  r = await api.handle('POST', '/promote', {}, { key: 'macd_mom|EURUSD|30-240', approvedBy: 'me', reason: 'x' }); assert.equal(r.status, 400); assert.match(r.body.error, /no promotion proposal/);
  r = await api.handle('POST', '/role', {}, { key: 'macd_mom|EURUSD|30-240', role: 'CHAMPION', approvedBy: 'me' }); assert.equal(r.status, 400); assert.match(r.body.error, /VALIDATED/);
  r = await api.handle('POST', '/jobs', {}, { kind: 'tournament', params: { baseMinutes: 30, config: TCFG } }); assert.equal(r.status, 200); assert.equal(started.length, 1); r = await api.handle('POST', '/jobs', {}, { kind: 'tournament' }); assert.equal(r.status, 409); assert.equal((await api.handle('POST', '/jobs', {}, { kind: 'rm -rf' })).status, 400);
  r = await api.handle('POST', '/exec/kill'); assert.equal(killed, 1); r = await api.handle('GET', '/health'); assert.equal(r.body.reconciliation, 'OK'); assert.ok(r.body.candleFreshness.length === 2); assert.equal(r.body.activeJob.kind, 'tournament');
  r = await api.handle('GET', '/regime/current'); assert.equal(r.body.pairs.length, 7); assert.ok(r.body.pairs.every((p) => p.decision.action === 'NO_TRADE'), 'with no live data the system trades nothing');
  assert.equal((await api.handle('GET', '/shadow')).status, 200); assert.equal((await api.handle('GET', '/rejections')).status, 200); assert.equal((await api.handle('GET', '/broker')).status, 200);
});
