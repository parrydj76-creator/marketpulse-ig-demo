'use strict';
// Position size from a GBP risk budget, never from the source trader's size.
// Risk is measured over the FULL adverse distance: stop + spread paid on entry + a slippage allowance. If IG's minimum deal size already exceeds the
// permitted risk the trade is REJECTED (never rounded up). Risk is a fixed budget: nothing here scales up after a loss.
function sizeForRisk({ riskGbp, stopPips, spreadPips = 0, slippagePips = 0.3, pipValueGbpPerSize, minSize, sizeStep = 0.01, maxSize = Infinity }) {
  if (!(riskGbp > 0)) return { ok: false, reason: 'RISK_BUDGET_NOT_POSITIVE' };
  if (!(stopPips > 0) || !(pipValueGbpPerSize > 0)) return { ok: false, reason: 'SIZING_INPUT_INVALID' };
  if (!(minSize > 0)) return { ok: false, reason: 'BROKER_MIN_SIZE_UNKNOWN' };          // unknown rules = no trade
  const adverse = stopPips + Math.max(0, spreadPips) + Math.max(0, slippagePips), perSize = adverse * pipValueGbpPerSize;
  const riskAtMin = minSize * perSize;
  if (riskAtMin > riskGbp + 1e-9) return { ok: false, reason: 'MIN_SIZE_EXCEEDS_RISK', riskAtMinGbp: +riskAtMin.toFixed(2), riskBudgetGbp: riskGbp, maxStopPipsAtMin: +(riskGbp / (minSize * pipValueGbpPerSize) - spreadPips - slippagePips).toFixed(1) };
  const raw = riskGbp / perSize; let size = Math.floor(raw / sizeStep + 1e-9) * sizeStep; size = Math.min(size, maxSize); size = Math.max(size, minSize);
  size = +size.toFixed(4); const risk = size * perSize; if (risk > riskGbp + 1e-9) return { ok: false, reason: 'ROUNDING_EXCEEDS_RISK' };
  return { ok: true, size, riskGbp: +risk.toFixed(2), adversePips: +adverse.toFixed(2) };
}
module.exports = { sizeForRisk };
