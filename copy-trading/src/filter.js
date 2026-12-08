'use strict';
// Signal confidence 0-100 (configurable threshold, default 75) + hard rejections + multi-trader consensus.
// Hard rejections are NEVER outweighed by score. The score only ranks signals that already passed every hard check.
const clip = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));

// ctx: { trader:{score:0-100, pairStats?:{[pair]:{n,pf}}}, ev, pip, spreadPips, deviationPips(adverse>0), ageSec, stopPips, tpPips|null, atrPips|null, newsEvent|null, cfg }
function confidence(ctx) {
  const { trader, ev, spreadPips, deviationPips, ageSec, stopPips, tpPips, atrPips, newsEvent, cfg } = ctx, hard = [];
  if (ageSec > cfg.maxSignalAgeSec) hard.push('STALE_SIGNAL');
  if (!(spreadPips <= cfg.maxSpreadPips)) hard.push('SPREAD_TOO_WIDE');
  if (!(deviationPips <= cfg.maxEntryDeviationPips)) hard.push('ENTRY_DEVIATION_TOO_LARGE');
  const rr = tpPips ? tpPips / stopPips : null; if (rr != null && rr < cfg.minRewardRisk) hard.push('REWARD_RISK_TOO_LOW');
  if (newsEvent) hard.push('HIGH_IMPACT_NEWS_WINDOW');
  const ps = trader.pairStats && trader.pairStats[ev.pair];
  const pairPart = ps && ps.n >= 20 ? 15 * clip(((Number.isFinite(ps.pf) ? ps.pf : 3) - 1) / 1.5) : 5;       // little pair-specific evidence = low, not zero
  if (ps && ps.n >= 30 && ps.pf < 1) hard.push('TRADER_LOSES_ON_THIS_PAIR');
  const atrOk = atrPips > 0 ? clip(1 - Math.abs(Math.log(stopPips / (1.5 * atrPips))) / Math.log(3)) : 0.5;     // stop should be roughly 0.5x-4.5x ATR
  const parts = { trader: 30 * clip(trader.score / 100), pair: pairPart, freshness: 15 * clip(1 - ageSec / cfg.maxSignalAgeSec),
    execution: 15 * (0.5 * clip(1 - spreadPips / cfg.maxSpreadPips) + 0.5 * clip(1 - Math.max(0, deviationPips) / cfg.maxEntryDeviationPips)),
    rewardRisk: 10 * (rr == null ? 0.4 : clip((rr - 0.8) / 1.2)), volatility: 10 * atrOk, news: 5 };
  const total = +Object.values(parts).reduce((a, b) => a + b, 0).toFixed(1);
  return { score: total, parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, +v.toFixed(1)])), hard, accept: hard.length === 0 && total >= cfg.minConfidence };
}

// MODE B. Independent confirmation = distinct strategy GROUPS (traders running the same underlying strategy count once).
class ConsensusTracker {
  constructor(state = []) { this.items = state; }
  export() { return this.items; }
  add(ev, group, score, now) { if (!this.items.some((x) => x.key === ev.key)) this.items.push({ key: ev.key, pair: ev.pair, direction: ev.direction, traderId: ev.traderId, group, score, at: now, ev }); }
  prune(now, windowMs) { this.items = this.items.filter((x) => now - x.at <= windowMs); }
  agreement(pair, direction, now, windowMs) {
    const m = this.items.filter((x) => x.pair === pair && x.direction === direction && now - x.at <= windowMs), groups = new Set(m.map((x) => x.group));
    const opposed = this.items.filter((x) => x.pair === pair && x.direction !== direction && now - x.at <= windowMs).length;
    return { independent: groups.size, members: m, opposed, lead: m.slice().sort((a, b) => b.score - a.score)[0] || null };
  }
}
module.exports = { confidence, ConsensusTracker };
