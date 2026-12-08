'use strict';
// Turns provider data into trade EVENTS. Providers that only expose "current open positions" (eToro live portfolio, Myfxbook open trades) are polled and
// DIFFED against the previous snapshot: new position = OPEN, changed stop/limit = MODIFY, smaller size = PARTIAL_CLOSE, vanished = CLOSE.
// The first snapshot of a trader is a BASELINE: trades that were already open are never copied (we do not know their true entry time/risk).
// A snapshot persisted across restarts lets us still see closes (and stale opens) that happened while the bot was down.
const num = (x) => (x === null || x === undefined || x === '' ? NaN : Number(x));
const finitePos = (x) => Number.isFinite(x) && x > 0;

// Normalised position (what every provider adapter must return):
// { positionId, pair|null, direction:'BUY'|'SELL', openRate, stopRate|null, tpRate|null, openedAt:ms, sizePct, leverage|null, isMirror:boolean }
function keyOf(provider, traderId, p) { return `${provider}:${traderId}:${p.positionId}:${p.openedAt}`; }

class SnapshotDiffer {
  constructor(state = {}) { this.snaps = state; }                // { "<provider>:<trader>": { at, positions: { [positionId]: pos } } }
  export() { return this.snaps; }
  hasBaseline(provider, traderId) { return !!this.snaps[`${provider}:${traderId}`]; }

  diff(provider, traderId, positions, receivedAt) {
    const sk = `${provider}:${traderId}`, prev = this.snaps[sk], next = {}; const events = [];
    for (const p of positions) if (!p.isMirror) next[p.positionId] = p;          // mirrored (copied-from-others) positions are not the trader's own decisions
    if (!prev) { this.snaps[sk] = { at: receivedAt, positions: next }; return { baseline: true, events: [], ignored: Object.keys(next).length }; }
    const base = { provider, traderId, receivedAt };
    for (const [id, p] of Object.entries(next)) {
      const o = prev.positions[id];
      if (!o || o.openedAt !== p.openedAt) events.push({ ...base, type: 'OPEN', key: keyOf(provider, traderId, p), ...p });
      else {
        if (o.stopRate !== p.stopRate || o.tpRate !== p.tpRate) events.push({ ...base, type: 'MODIFY', key: keyOf(provider, traderId, p), ...p, prevStopRate: o.stopRate, prevTpRate: o.tpRate });
        if (Number.isFinite(o.sizePct) && Number.isFinite(p.sizePct) && p.sizePct < o.sizePct * 0.999) events.push({ ...base, type: 'PARTIAL_CLOSE', key: keyOf(provider, traderId, p), ...p, prevSizePct: o.sizePct });
      }
    }
    for (const [id, o] of Object.entries(prev.positions)) { const p = next[id]; if (!p || p.openedAt !== o.openedAt) events.push({ ...base, type: 'CLOSE', key: keyOf(provider, traderId, o), ...o }); }
    this.snaps[sk] = { at: receivedAt, positions: next }; return { baseline: false, events };
  }
}

// Reasons an OPEN must not be acted on, independent of market conditions. Returns [] when acceptable.
function validateOpen(ev, { now = Date.now(), maxAgeMs = 120000 } = {}) {
  const r = [];
  if (!ev.pair) r.push('UNSUPPORTED_INSTRUMENT');
  if (!['BUY', 'SELL'].includes(ev.direction)) r.push('INCOMPLETE_NO_DIRECTION');
  if (!finitePos(ev.openRate)) r.push('INCOMPLETE_NO_ENTRY');
  if (!finitePos(ev.stopRate)) r.push('INCOMPLETE_NO_STOP');                         // a broker-side stop is mandatory, so a signal without one is rejected, not guessed
  else if (finitePos(ev.openRate) && (ev.direction === 'BUY' ? ev.stopRate >= ev.openRate : ev.stopRate <= ev.openRate)) r.push('INCOMPLETE_STOP_ON_WRONG_SIDE');
  if (finitePos(ev.tpRate) && finitePos(ev.openRate) && (ev.direction === 'BUY' ? ev.tpRate <= ev.openRate : ev.tpRate >= ev.openRate)) r.push('INCOMPLETE_TP_ON_WRONG_SIDE');
  if (!Number.isFinite(ev.openedAt)) r.push('INCOMPLETE_NO_OPEN_TIME');
  else { const age = now - ev.openedAt; if (age > maxAgeMs) r.push('STALE_SIGNAL'); if (age < -30000) r.push('FUTURE_TIMESTAMP'); }
  return r;
}

// eToro live-portfolio position -> normalised position. Field names are exactly those in eToro's published OpenAPI schema for
// GET /api/v1/user-info/people/{username}/portfolio/live. instrumentId -> pair needs YOUR map (ETORO_INSTRUMENT_MAP); unknown ids stay null and are rejected.
function fromEtoro(p, instrumentMap = {}) {
  const sl = num(p.stopLossRate), tp = num(p.takeProfitRate);
  return { positionId: String(p.positionId), pair: instrumentMap[String(p.instrumentId)] || null, instrumentId: p.instrumentId, direction: p.isBuy === true ? 'BUY' : p.isBuy === false ? 'SELL' : null,
    openRate: num(p.openRate), stopRate: finitePos(sl) ? sl : null, tpRate: finitePos(tp) ? tp : null, openedAt: Date.parse(p.openTimestamp), sizePct: num(p.investmentPct),
    leverage: Number.isFinite(num(p.leverage)) ? num(p.leverage) : null, isMirror: p.socialTradeId != null && Number(p.socialTradeId) !== 0 || p.parentPositionId != null && Number(p.parentPositionId) !== 0 };
}
module.exports = { SnapshotDiffer, validateOpen, fromEtoro, keyOf };
