'use strict';
const { PAIRS } = require('./candles');
const DAY = 86400000;
// Apply account-level limits to a pooled, multi-pair trade list in time order (trades are produced per pair; this models running them as ONE account).
// Approximation (documented): a skipped trade does not change later signals of the same pair.
function applyPortfolioLimits(trades, { maxTradesPerDay = 3, maxDailyLossGbp = 100, maxConcurrent = 3, maxNetUsd = 2, maxTotalRiskGbp = Infinity } = {}) {
  const T = [...trades].sort((a, b) => a.t0 - b.t0), kept = [], open = [], skipped = {}, closedByDay = {}, entriesByDay = {};
  const usdDir = (t) => (PAIRS[t.pair].quote === 'USD' ? -t.dir : t.dir);
  for (const t of T) {
    for (let i = open.length - 1; i >= 0; i--) if (open[i].t1 <= t.t0) { const dk = Math.floor(open[i].t1 / DAY); closedByDay[dk] = (closedByDay[dk] || 0) + open[i].pnlGbp; open.splice(i, 1); }
    const dk = Math.floor(t.t0 / DAY); const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
    if ((entriesByDay[dk] || 0) >= maxTradesPerDay) { skip('PORTFOLIO_DAILY_TRADES'); continue; }
    if ((closedByDay[dk] || 0) <= -maxDailyLossGbp) { skip('PORTFOLIO_DAILY_LOSS'); continue; }
    if (open.length >= maxConcurrent) { skip('PORTFOLIO_MAX_CONCURRENT'); continue; }
    if (Math.abs(open.reduce((s, o) => s + usdDir(o), 0) + usdDir(t)) > maxNetUsd) { skip('CORRELATED_USD_EXPOSURE'); continue; }
    if (open.reduce((s, o) => s + o.riskGbp, 0) + t.riskGbp > maxTotalRiskGbp) { skip('PORTFOLIO_RISK'); continue; }
    entriesByDay[dk] = (entriesByDay[dk] || 0) + 1; open.push(t); kept.push(t);
  }
  return { trades: kept, skipped };
}
module.exports = { applyPortfolioLimits };
