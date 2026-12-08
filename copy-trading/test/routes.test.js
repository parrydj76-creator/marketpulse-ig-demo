'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
let express = null; try { express = require('express'); } catch { /* not installed in some sandboxes: the HTTP test is skipped there, the pure handler test below always runs */ }
const crypto = require('crypto');
const makeRoutes = express ? require('../src/routes') : null;
const { handleWebhook } = require('../src/providers/webhook');

async function serve(env) {
  const got = [], copy = { ingest: async (ev) => { got.push(ev); return { ok: true }; }, status: async () => ({ ok: 1 }), setEnabled: async (on) => ({ enabled: on }), setRisk: async (b) => { if (b.maxRiskPerTradeGbp > 100) throw new Error('maxRiskPerTradeGbp cannot exceed 100'); return b; }, st: { rejections: [], trades: [] } };
  const app = express(); app.use(express.json({ limit: '12kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));   // identical to server.js
  app.use('/api/admin/copy', makeRoutes(copy, { env })); const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { got, base: `http://127.0.0.1:${srv.address().port}/api/admin/copy`, close: () => new Promise((r) => srv.close(r)) };
}
const sign = (secret, ts, body) => 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex');

test('routes (needs express): admin endpoints need the admin token; webhook needs a valid HMAC even behind the global JSON parser', { skip: !express && 'express is not installed here; runs where dependencies are installed' }, async () => {
  process.env.ADMIN_TOKEN = 'adm'; const env = { COPY_WEBHOOK_SECRET: 'whsec' }, s = await serve(env);
  assert.equal((await fetch(s.base + '/status')).status, 401); assert.equal((await fetch(s.base + '/status', { headers: { 'x-admin-token': 'nope' } })).status, 401);
  assert.deepEqual(await (await fetch(s.base + '/status', { headers: { 'x-admin-token': 'adm' } })).json(), { ok: 1 });
  const j = { 'x-admin-token': 'adm', 'content-type': 'application/json' };
  assert.deepEqual(await (await fetch(s.base + '/enable', { method: 'POST', headers: j })).json().catch(() => null), null, 'enable is wired to the engine');
  assert.equal((await fetch(s.base + '/risk', { method: 'PUT', headers: j, body: JSON.stringify({ maxRiskPerTradeGbp: 500 }) })).status, 400, 'hard cap errors surface as 400');
  const body = JSON.stringify({ provider: 'p', traderId: 't', event: 'OPEN', positionId: 1, pair: 'EUR/USD', direction: 'BUY', entry: 1.1, stop: 1.09, openedAt: Date.now() }), ts = Date.now();
  const post = (b, h) => fetch(s.base + '/webhook', { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: b });
  assert.equal((await post(body, { 'x-timestamp': String(ts), 'x-signature': sign('whsec', ts, body) })).status, 200); assert.equal(s.got.length, 1); assert.equal(s.got[0].traderId, 't');
  assert.equal((await post(body, { 'x-timestamp': String(ts), 'x-signature': sign('wrong', ts, body) })).status, 401);
  assert.equal((await post(body + ' ', { 'x-timestamp': String(ts), 'x-signature': sign('whsec', ts, body) })).status, 401, 'tampered body');
  const old = ts - 10 * 60000; assert.equal((await post(body, { 'x-timestamp': String(old), 'x-signature': sign('whsec', old, body) })).status, 401, 'replay of an old request');
  assert.equal((await post(body, {})).status, 401); assert.equal(s.got.length, 1, 'only the one authentic request reached the engine'); await s.close();
  const s2 = await serve({}); assert.equal((await fetch(s2.base + '/webhook', { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status, 401, 'no secret configured = closed'); await s2.close();
});

test('webhook handler (no framework): authentic request reaches the engine exactly once; forged, tampered, replayed, malformed and unconfigured requests do not', async () => {
  const got = [], copy = { ingest: async (ev) => { got.push(ev); return { ok: true }; } }, secret = 'whsec', now = 1e12;
  const body = JSON.stringify({ provider: 'p', traderId: 't', event: 'OPEN', positionId: 1, pair: 'EUR/USD', direction: 'BUY', entry: 1.1, stop: 1.09, openedAt: now });
  const h = (b = body, t = now, s = secret) => ({ 'x-timestamp': String(t), 'x-signature': sign(s, t, b) }), call = (o) => handleWebhook(copy, { secret, now, ...o });
  assert.equal((await call({ rawBody: body, headers: h() })).status, 200); assert.equal(got.length, 1); assert.equal(got[0].traderId, 't');
  assert.equal((await call({ rawBody: body, headers: h(body, now, 'wrong') })).status, 401); assert.equal((await call({ rawBody: body + ' ', headers: h() })).status, 401);
  assert.equal((await call({ rawBody: body, headers: h(body, now - 600000) })).status, 401, 'replay'); assert.equal((await call({ rawBody: body, headers: {} })).status, 401);
  const bad = '{not json'; assert.equal((await call({ rawBody: bad, headers: h(bad) })).status, 400); const mal = JSON.stringify({ event: 'OPEN' }); assert.equal((await call({ rawBody: mal, headers: h(mal) })).status, 400);
  assert.equal((await call({ rawBody: body, headers: h(), secret: '' })).status, 401, 'no secret configured = closed'); assert.equal(got.length, 1, 'only the one authentic request reached the engine');
});
