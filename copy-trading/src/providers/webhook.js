'use strict';
// Authenticated PUSH intake for any provider that is licensed/authorised to send you signals (your own approved feed, a signal vendor's webhook, a relay you control).
// Every request must carry  x-timestamp (ms)  and  x-signature = "sha256=" + HMAC_SHA256(secret, timestamp + "." + rawBody).  Replays older than 60 s are refused.
const crypto = require('crypto');
function verifyWebhook({ rawBody, headers, secret, now = Date.now(), skewMs = 60000 }) {
  if (!secret) return { ok: false, reason: 'WEBHOOK_SECRET_NOT_SET' };
  const ts = Number(headers['x-timestamp']), sig = String(headers['x-signature'] || '');
  if (!Number.isFinite(ts) || Math.abs(now - ts) > skewMs) return { ok: false, reason: 'BAD_OR_STALE_TIMESTAMP' };
  const want = 'sha256=' + crypto.createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex'), a = Buffer.from(want), b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: 'BAD_SIGNATURE' };
}
// Body: { provider, traderId, event:'OPEN'|'MODIFY'|'PARTIAL_CLOSE'|'CLOSE', positionId, pair:'EUR/USD', direction:'BUY'|'SELL', entry, stop, tp, openedAt(ms|ISO), sizePct }
function parseWebhook(b, { now = Date.now() } = {}) {
  const t = (x) => (typeof x === 'number' ? x : Date.parse(x)), n = (x) => (x == null || x === '' ? null : Number(x));
  if (!b || !['OPEN', 'MODIFY', 'PARTIAL_CLOSE', 'CLOSE'].includes(b.event) || !b.traderId || b.positionId == null) return { ok: false, reason: 'MALFORMED' };
  const openedAt = t(b.openedAt), provider = String(b.provider || 'webhook');
  return { ok: true, ev: { type: b.event, provider, traderId: String(b.traderId), receivedAt: now, positionId: String(b.positionId), pair: b.pair || null, direction: b.direction || null, openRate: n(b.entry), stopRate: n(b.stop), tpRate: n(b.tp), openedAt, sizePct: n(b.sizePct), leverage: n(b.leverage),
    key: `${provider}:${b.traderId}:${b.positionId}:${openedAt}` } };
}
// Everything the webhook route does, without any HTTP framework: authenticate -> parse -> hand to the engine. Returns { status, body }.
async function handleWebhook(copy, { rawBody, headers, secret, now = Date.now() }) {
  const v = verifyWebhook({ rawBody, headers, secret, now }); if (!v.ok) return { status: 401, body: { error: v.reason } };
  let json; try { json = JSON.parse(rawBody); } catch { return { status: 400, body: { error: 'BAD_JSON' } }; }
  const p = parseWebhook(json, { now }); if (!p.ok) return { status: 400, body: { error: p.reason } };
  return { status: 200, body: await copy.ingest(p.ev) };
}
module.exports = { verifyWebhook, parseWebhook, handleWebhook };
