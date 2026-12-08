'use strict';
// Copy-trading portfolio limits (in addition to, never instead of, the ig-exec engine's own risk checks, DEMO guard and kill switch).
const DEFAULT_COPY_RISK = { equityGbp: 10000, maxRiskPerTradeGbp: 25, maxDailyLossGbp: 100, maxSimultaneous: 3, maxOpenRiskGbp: 75, maxDrawdownPct: 5,
  maxSpreadPips: 2, maxEntryDeviationPips: 3, maxSignalAgeSec: 120, minConfidence: 75, minRewardRisk: 1, maxSameCurrencyPositions: 2, slippageAllowancePips: 0.3,
  mode: 'DIRECT', consensusMinIndependent: 2, consensusWindowSec: 300, maxPollFailures: 3, providerStaleSec: 90 };
const CCY = (pair) => pair.split('/');
// Net currency exposure in "positions": BUY EUR/USD = +EUR, -USD.
function currencyExposure(open) { const e = {}; for (const p of open) { const [b, q] = CCY(p.pair), s = p.direction === 'BUY' ? 1 : -1; e[b] = (e[b] || 0) + s; e[q] = (e[q] || 0) - s; } return e; }

function checkPortfolio({ cfg, open, newRiskGbp, pair, direction, dailyPnlGbp, realisedPnlSeries = [] }) {
  const r = [];
  if (dailyPnlGbp <= -Math.abs(cfg.maxDailyLossGbp)) r.push('DAILY_LOSS_LIMIT');
  let eq = cfg.equityGbp, peak = eq; for (const x of realisedPnlSeries) { eq += x; peak = Math.max(peak, eq); }
  if ((peak - eq) / peak * 100 >= cfg.maxDrawdownPct) r.push('ACCOUNT_DRAWDOWN_LIMIT');
  if (open.length >= cfg.maxSimultaneous) r.push('MAX_SIMULTANEOUS_TRADES');
  if (open.reduce((s, p) => s + (p.riskGbp || 0), 0) + newRiskGbp > cfg.maxOpenRiskGbp + 1e-9) r.push('MAX_COMBINED_OPEN_RISK');
  if (open.some((p) => p.pair === pair)) r.push('PAIR_ALREADY_OPEN');                    // duplicate position prevention (also enforced by the engine per epic)
  const [b, q] = CCY(pair), s = direction === 'BUY' ? 1 : -1, ex = currencyExposure(open);
  if (Math.sign(ex[b] || 0) === s && Math.abs(ex[b] || 0) >= cfg.maxSameCurrencyPositions) r.push(`CURRENCY_EXPOSURE_${b}`);
  if (Math.sign(ex[q] || 0) === -s && Math.abs(ex[q] || 0) >= cfg.maxSameCurrencyPositions) r.push(`CURRENCY_EXPOSURE_${q}`);
  return r;
}
module.exports = { DEFAULT_COPY_RISK, checkPortfolio, currencyExposure };
