'use strict';
// Adaptive trader management from COPIED-trade results (not advertised stats). Pure functions: no I/O.
// Immediate risk breaches suspend at once. Performance-based suspension needs a real sample (n >= 30) AND respects a 14-day hysteresis so a short bad run never causes rotation churn.
// Replacement is only ever SUGGESTED (a human re-approves); the engine never auto-promotes a trader.
const DAY = 86400000;
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
function copyStats(trades) {
  const p = trades.map((t) => t.pnlGbp || 0); let cons = 0, maxCons = 0, eq = 0, peak = 0, dd = 0, gw = 0, gl = 0;
  for (const x of p) { if (x < 0) { cons++; maxCons = Math.max(maxCons, cons); gl -= x; } else { cons = 0; gw += x; } eq += x; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  let tail = 0; for (let i = p.length - 1; i >= 0 && p[i] < 0; i--) tail++;
  return { n: p.length, net: +eq.toFixed(2), pf: gl > 0 ? gw / gl : (gw > 0 ? Infinity : 0), maxDDGbp: +dd.toFixed(2), consecutiveLosses: tail, maxConsecutiveLosses: maxCons };
}
function behaviourChange(trades) {
  if (trades.length < 20) return null; const recent = trades.slice(-10), before = trades.slice(-20, -10), sz = (a) => mean(a.map((t) => t.source?.sizePct).filter(Number.isFinite));
  const a = sz(before), b = sz(recent); if (a > 0 && b > 2 * a) return `SIZE_x${(b / a).toFixed(1)}`;
  const span = (a2) => (a2[a2.length - 1].openedAt - a2[0].openedAt) || 1; if (span(recent) < span(before) / 3) return 'TRADE_FREQUENCY_x3';
  return null;
}
function evaluateAll({ trades, traders, status = {}, cfg, now = Date.now(), minN = 30, hysteresisDays = 14, maxConsecutiveLosses = 5, ddFracOfEquity = 0.02 }) {
  const actions = [], stats = {};
  for (const t of traders) {
    const k = `${t.provider}:${t.id}`, mine = trades.filter((x) => x.provider === t.provider && String(x.traderId) === String(t.id)).sort((a, b) => a.closedAt - b.closedAt), s = (stats[k] = copyStats(mine));
    const cur = status[k]; if (cur && cur.status !== 'APPROVED') continue; const why = [];
    if (s.consecutiveLosses >= maxConsecutiveLosses) why.push(`CONSECUTIVE_LOSSES_${s.consecutiveLosses}`);
    if (cfg && s.maxDDGbp >= ddFracOfEquity * cfg.equityGbp) why.push(`COPY_DRAWDOWN_GBP_${s.maxDDGbp}`);
    const bc = behaviourChange(mine); if (bc) why.push('BEHAVIOUR_CHANGE_' + bc);
    const settled = !cur || now - cur.at >= hysteresisDays * DAY;
    if (s.n >= minN && s.pf < 0.8 && settled) why.push(`COPY_PF_${s.pf.toFixed(2)}_OVER_${s.n}_TRADES`);
    if (why.length) actions.push({ provider: t.provider, id: t.id, action: 'SUSPEND', reasons: why });
  }
  return { actions, stats };
}
function compareSourceVsCopy(trades) {
  const f = (g) => { const v = trades.map(g).filter(Number.isFinite); return v.length ? +mean(v).toFixed(2) : null; };
  return { n: trades.length, avgSlippagePips: f((t) => t.slippagePips), avgSpreadPips: f((t) => t.spreadPips), avgEntryDeviationPips: f((t) => t.deviationPips), avgSourceToReceiptMs: f((t) => t.latencyMs?.sourceToReceipt), avgReceiptToOrderMs: f((t) => t.latencyMs?.receiptToOrder), avgOrderToFillMs: f((t) => t.latencyMs?.orderToFill) };
}
// ranking = output of scoring.rankTraders().ranked. A replacement must beat the weakest active trader by `margin` points, and be eligible.
function suggestReplacements(ranked, activeIds, margin = 10) {
  const active = ranked.filter((r) => activeIds.includes(r.id)), weakest = active.sort((a, b) => a.score.total - b.score.total)[0]; if (!weakest) return [];
  return ranked.filter((r) => r.eligible && !activeIds.includes(r.id) && r.score.total >= weakest.score.total + margin).map((r) => ({ id: r.id, score: r.score.total, replaces: weakest.id, weakestScore: weakest.score.total }));
}
module.exports = { evaluateAll, copyStats, behaviourChange, compareSourceVsCopy, suggestReplacements };
