'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const fs = require('fs'), path = require('path');
// Express is not installed in the sandbox: provide the tiny part the adapter uses.
const fakeExpress = Object.assign(() => ({}), { json: () => (req, res, next) => next(), Router: () => { const h = []; return { use: (f) => h.push(f), handlers: h }; } });
const origLoad = Module._load; Module._load = function (req, ...a) { return req === 'express' ? fakeExpress : origLoad.call(this, req, ...a); };
const { bootResearch } = require('../index');

const fakePool = { query: async () => ({ rows: [], rowCount: 0 }) };
async function call(router, method, p, token) {
  const req = { method, path: p, query: {}, body: {}, headers: { 'x-admin-token': token } }; let out = null; const res = { status(c) { this.c = c; return this; }, json(b) { out = { status: this.c || 200, body: b }; return this; } };
  let i = 0; const next = async () => { const h = router.handlers[i++]; if (h) await h(req, res, next); }; await next(); return out;
}
test('GLUE: research boots on the live app, ingests stream quotes, protects every route with the admin check, and never reports live trading', async () => {
  const mounted = {}, app = { use: (prefix, router) => { mounted[prefix] = router; } }, logs = [];
  const auth = (req, res, next) => (req.headers['x-admin-token'] === 'secret' ? next() : res.status(401).json({ error: 'unauthorised' }));
  const h = bootResearch({ app, auth, log: (m) => logs.push(m), getExec: () => null, env: { RESEARCH_EXEC_ENABLED: 'false' }, pool: fakePool });
  assert.ok(mounted['/api/research'], 'router mounted under /api/research');
  for (let i = 0; i < 50 && !h.ready; i++) await new Promise((r) => setTimeout(r, 20)); assert.equal(h.ready, true, 'init finished: ' + logs.join(' | '));
  h.onQuote('CS.D.EURUSD.CFD.IP', 1.1, 1.1001, Date.now()); h.onQuote('CS.D.NOPE.CFD.IP', 1, 2, Date.now()); h.onQuote('CS.D.EURUSD.CFD.IP', 2, 1, Date.now());   // unknown pair and crossed quote are ignored
  assert.ok(h.shadow.lastQuote.EURUSD > 0); assert.equal(Object.keys(h.shadow.lastQuote).length, 1);
  assert.equal((await call(mounted['/api/research'], 'GET', '/overview', 'wrong')).status, 401); assert.equal((await call(mounted['/api/research'], 'GET', '/overview', undefined)).status, 401);
  const ok = await call(mounted['/api/research'], 'GET', '/overview', 'secret'); assert.equal(ok.status, 200); assert.equal(ok.body.liveTradingEnabled, false); assert.equal(ok.body.bridgeEnabled, false);
  const kill = await call(mounted['/api/research'], 'POST', '/exec/kill', 'secret'); assert.equal(kill.status, 500, 'kill without an execution module fails loudly instead of pretending'); assert.match(kill.body.error, /execution module not running/);
  assert.equal((await call(mounted['/api/research'], 'POST', '/promote', 'secret')).status, 400);
  const src = fs.readFileSync(path.join(__dirname, '../../server.js'), 'utf8'); assert.match(src, /app\.use\('\/api\/research',requireAdmin,/, 'when disabled the endpoint still answers (503) behind admin auth'); assert.match(src, /researchOnQuote\(epic,bid,ask,now\)/, 'stream hook present');
});
test('SAFETY: no module in research/ can place an order except through the gated bridge', () => {
  const dir = path.join(__dirname, '../src'), files = []; const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.join(d, e.name)))); walk(dir);
  const offenders = files.filter((f) => /\.js$/.test(f) && !/bridge\.js$/.test(f)).filter((f) => /\bexecuteSignal\b|positions\/otc|\.openPosition\(|\.closePosition\(|\.editPosition\(/.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(offenders.map((f) => path.relative(dir, f)), [], 'only bridge.js may reference order placement');
});
