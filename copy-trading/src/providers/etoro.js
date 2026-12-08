'use strict';
// eToro public API adapter (polling). Built from eToro's published OpenAPI: GET https://public-api.etoro.com/api/v1/user-info/people/{username}/portfolio/live
// Auth headers x-api-key + x-user-key (+ unique x-request-id). Endpoint limit: 60 requests / 60 s (dedicated). 429 carries Retry-After.
// NOT IMPLEMENTED ON PURPOSE: rankings and historical-trade endpoints. Their response schemas were not verified, so trader statistics come from imported verified history
// (see scripts/import-history.js) rather than from guessed field names.
// eToro is POLLED, not pushed: signal latency is at least one poll interval, and entries are eToro CFD prices, not IG prices.
const crypto = require('crypto');
const { fromEtoro } = require('../signals');
class ProviderError extends Error { constructor(m, { status, retryAfterSec, code } = {}) { super(m); this.status = status; this.retryAfterSec = retryAfterSec; this.code = code; } }

function createEtoroProvider({ apiKey, userKey, instrumentMap, baseUrl = 'https://public-api.etoro.com', fetchImpl = globalThis.fetch, now = () => Date.now(), timeoutMs = 8000 } = {}) {
  if (!apiKey || !userKey) throw new Error('ETORO_API_KEY and ETORO_USER_KEY are required');
  if (!instrumentMap || !Object.keys(instrumentMap).length) throw new Error('ETORO_INSTRUMENT_MAP is required (eToro instrumentId -> "EUR/USD"); look the ids up in the eToro API portal. No ids are assumed.');
  let blockedUntil = 0, last = null;
  async function fetchPositions(username) {
    if (now() < blockedUntil) throw new ProviderError('rate-limited (backoff active)', { status: 429, code: 'BACKOFF' });
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), timeoutMs); let res;
    try { res = await fetchImpl(`${baseUrl}/api/v1/user-info/people/${encodeURIComponent(username)}/portfolio/live`, { headers: { 'x-api-key': apiKey, 'x-user-key': userKey, 'x-request-id': crypto.randomUUID() }, signal: ctl.signal }); }
    catch (e) { throw new ProviderError('network: ' + e.message, { code: 'NETWORK' }); } finally { clearTimeout(timer); }
    if (res.status === 429) { const ra = Number(res.headers.get('retry-after')) || 60; blockedUntil = now() + ra * 1000; throw new ProviderError('429 too many requests', { status: 429, retryAfterSec: ra, code: 'RATE_LIMIT' }); }
    if (res.status === 401 || res.status === 403) throw new ProviderError(`auth/permission error ${res.status} (trader may have opted out of exposure, or key lacks scope)`, { status: res.status, code: 'AUTH' });
    if (!res.ok) throw new ProviderError('HTTP ' + res.status, { status: res.status, code: 'HTTP' });
    const j = await res.json(); if (!j || !Array.isArray(j.positions)) throw new ProviderError('unexpected response shape (no positions[])', { code: 'SHAPE' });
    last = now(); return j.positions.map((p) => fromEtoro(p, instrumentMap));
  }
  return { name: 'etoro', mode: 'poll', fetchPositions, lastSuccessAt: () => last, minPollGapMs: (nTraders) => Math.ceil(60000 / 60 * nTraders * 1.25) };
}
module.exports = { createEtoroProvider, ProviderError };
