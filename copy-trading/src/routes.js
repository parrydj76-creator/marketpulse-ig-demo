'use strict';
const express = require('express');
const crypto = require('crypto');
const { handleWebhook } = require('./providers/webhook');
const { rankTraders } = require('./scoring');
const { suggestReplacements, compareSourceVsCopy } = require('./monitor');

function adminAuth(req, res, next) {
  const tok = process.env.ADMIN_TOKEN || '', got = req.get('x-admin-token') || '', a = Buffer.from(tok), b = Buffer.from(got);
  if (!tok || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorised' }); next();
}
// Mounted at /api/admin/copy. The webhook route is authenticated by HMAC instead of the admin token.
module.exports = function routes(copy, { env = process.env } = {}) {
  const r = express.Router(), h = (fn) => (req, res) => Promise.resolve().then(() => fn(req)).then((d) => res.json(d)).catch((e) => res.status(400).json({ error: e.message }));
  r.post('/webhook', express.raw({ type: '*/*', limit: '32kb' }), async (req, res) => {   // raw bytes come from server.js's verify hook (req.rawBody) when its global JSON parser ran first
    const raw = req.rawBody ? req.rawBody.toString('utf8') : Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const out = await handleWebhook(copy, { rawBody: raw, headers: req.headers, secret: env.COPY_WEBHOOK_SECRET }); res.status(out.status).json(out.body);
  });
  r.use(express.json(), adminAuth);
  r.get('/status', h(() => copy.status()));
  r.post('/enable', h(() => copy.setEnabled(true))); r.post('/disable', h(() => copy.setEnabled(false)));
  r.put('/mode', h((q) => copy.setMode(q.body.mode))); r.put('/risk', h((q) => copy.setRisk(q.body || {})));
  r.post('/apply-exec-risk-profile', h((q) => copy.applyExecRiskProfile(q.body || {})));
  r.post('/trader/:provider/:id/pause', h((q) => copy.setTraderStatus(q.params.provider, q.params.id, 'PAUSED', 'dashboard')));
  r.post('/trader/:provider/:id/resume', h((q) => copy.setTraderStatus(q.params.provider, q.params.id, 'APPROVED', 'dashboard')));
  r.post('/close/:dealId', h((q) => copy.closeCopy(q.params.dealId)));
  r.post('/tick', h(() => copy.tick()));
  r.get('/rejections', h(() => copy.st.rejections.slice(-200).reverse()));
  r.get('/compare', h(() => compareSourceVsCopy(copy.st.trades)));
  // Trader history is IMPORTED (verified exports). Body: { traders:[{ id, provider, username, group, trades:[...normalised closed trades...] }], approve:[ids]|null }
  r.post('/rank', h(async (q) => {
    const list = q.body.traders || []; if (!list.length) throw new Error('traders[] with verified closed-trade history is required; nothing is fabricated');
    const out = rankTraders(list, { criteria: q.body.criteria || {} }), sel = new Set(q.body.approve || out.selected);
    await copy.setTraders(out.ranked.filter((x) => sel.has(x.id) && x.eligible).map((x) => { const src = list.find((l) => l.id === x.id); return { id: x.id, provider: src.provider, username: src.username || x.id, group: x.group, score: x.score, stats: x.stats, pairStats: x.stats.pairs, status: 'APPROVED' }; }));
    return { selected: [...sel].filter((id) => out.ranked.find((x) => x.id === id && x.eligible)), leaderboard: out.leaderboard.map((x) => ({ id: x.id, eligible: x.eligible, reasons: x.reasons, score: x.score.total, pf: x.stats.pf, maxDDPct: x.stats.maxDDPct, n: x.stats.n })), replacements: suggestReplacements(out.ranked, [...sel]) };
  }));
  return r;
};
