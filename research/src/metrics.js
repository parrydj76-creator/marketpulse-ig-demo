'use strict';
const { mean, std, sum, quantile } = require('./util');
const { mulberry32 } = require('./util');
const DAYMS = 86400000;
const r2 = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

function downsample(a, max = 300) { if (a.length <= max) return a.map((x) => r2(x)); const out = []; for (let i = 0; i < max; i++) out.push(r2(a[Math.round((i * (a.length - 1)) / (max - 1))])); return out; }

// Core performance statistics on closed trades (GBP), equity compounding disabled (fixed capital base).
function computeMetrics(trades, { capital = 10000, fromMs = null, toMs = null } = {}) {
  const T = [...trades].sort((a, b) => a.t1 - b.t1), n = T.length, pnl = T.map((t) => t.pnlGbp);
  const wins = pnl.filter((x) => x > 0), losses = pnl.filter((x) => x < 0), gp = sum(wins), gl = -sum(losses);
  let eq = capital, peak = capital, maxDD = 0, consec = 0, maxConsec = 0; const equity = [capital], dd = [0];
  for (const x of pnl) { eq += x; equity.push(eq); if (eq > peak) peak = eq; const d = peak - eq; dd.push(d); if (d > maxDD) maxDD = d; if (x < 0) { consec++; if (consec > maxConsec) maxConsec = consec; } else consec = 0; }
  const net = sum(pnl), first = fromMs ?? (n ? T[0].t1 : 0), last = toMs ?? (n ? T[n - 1].t1 : 0), years = Math.max(1 / 365, (last - first) / (365.25 * DAYMS));
  const daily = new Map(); for (const t of T) { const k = Math.floor(t.t1 / DAYMS); daily.set(k, (daily.get(k) || 0) + t.pnlGbp); }
  const ret = []; if (n) for (let d = Math.floor(first / DAYMS); d <= Math.floor(last / DAYMS); d++) { const dow = new Date(d * DAYMS).getUTCDay(); if (dow === 0 || dow === 6) continue; ret.push((daily.get(d) || 0) / capital); }
  const sd = std(ret), dsd = Math.sqrt(mean(ret.map((x) => (x < 0 ? x * x : 0)))), mu = mean(ret);
  const months = {}; for (const t of T) { const d = new Date(t.t1), k = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); months[k] = (months[k] || 0) + t.pnlGbp; }
  const mv = Object.values(months), maxDDPct = (maxDD / capital) * 100, annRet = (net / capital / years) * 100;
  return { n, net: r2(net), grossProfit: r2(gp), grossLoss: r2(-gl), profitFactor: gl > 0 ? r2(gp / gl) : (gp > 0 ? Infinity : null), winRate: n ? wins.length / n : null,
    expectancyGbp: r2(n ? net / n : null), expectancyR: r2(n ? mean(T.map((t) => t.r)) : null), avgWin: r2(wins.length ? mean(wins) : null), avgLoss: r2(losses.length ? -mean(losses) : null),
    avgRR: wins.length && losses.length ? r2(mean(wins) / -mean(losses)) : null, maxDDGbp: r2(maxDD), maxDDPct: r2(maxDDPct), maxConsecLosses: maxConsec,
    sharpe: sd > 0 ? r2((mu / sd) * Math.sqrt(252)) : null, sortino: dsd > 0 ? r2((mu / dsd) * Math.sqrt(252)) : null, calmar: maxDDPct > 0 ? r2(annRet / maxDDPct) : null,
    recoveryFactor: maxDD > 0 ? r2(net / maxDD) : null, annReturnPct: r2(annRet), monthsTraded: mv.length, monthlyConsistency: mv.length ? mv.filter((x) => x > 0).length / mv.length : null,
    avgSpreadPips: r2(n ? mean(T.map((t) => t.spreadPips)) : null), financingGbp: r2(sum(T.map((t) => t.finGbp))), avgRiskGbp: r2(n ? mean(T.map((t) => t.riskGbp)) : null),
    equity: downsample(equity), drawdown: downsample(dd), monthly: Object.fromEntries(Object.entries(months).map(([k, v]) => [k, r2(v)])) };
}
function groupMetrics(trades, keyFn) { const g = {}; for (const t of trades) (g[keyFn(t)] ||= []).push(t);
  return Object.fromEntries(Object.entries(g).map(([k, v]) => { const p = v.map((t) => t.pnlGbp), gp = sum(p.filter((x) => x > 0)), gl = -sum(p.filter((x) => x < 0));
    return [k, { n: v.length, net: r2(sum(p)), expectancyGbp: r2(mean(p)), expectancyR: r2(mean(v.map((t) => t.r))), winRate: v.filter((t) => t.pnlGbp > 0).length / v.length, profitFactor: gl > 0 ? r2(gp / gl) : (gp > 0 ? Infinity : null) }]; })); }
// Scale a unit-risk trade list to broker-minimum size (reality at IG: size >= 1). P&L is linear in size so this is exact for pnl/costs.
function scaleToBrokerMin(trades, { minSize = 1 } = {}) { return trades.map((t) => { const f = Math.max(1, minSize / t.size); return f === 1 ? t : { ...t, size: t.size * f, riskGbp: t.riskGbp * f, pnlGbp: t.pnlGbp * f, grossGbp: t.grossGbp * f, finGbp: t.finGbp * f, commGbp: t.commGbp * f, scaled: f }; }); }
function bootstrapMean(values, { B = 2000, block = 5, seed = 7 } = {}) { const n = values.length; if (n < 10) return { lo: null, hi: null, pZero: null }; const rng = mulberry32(seed), means = new Float64Array(B);
  for (let b = 0; b < B; b++) { let s = 0, c = 0; while (c < n) { const st = Math.floor(rng() * n); for (let j = 0; j < block && c < n; j++, c++) s += values[(st + j) % n]; } means[b] = s / n; }
  const sorted = Array.from(means).sort((a, b) => a - b); return { lo: quantile(sorted, 0.025), hi: quantile(sorted, 0.975), pZero: sorted.filter((x) => x <= 0).length / B }; }
module.exports = { computeMetrics, groupMetrics, scaleToBrokerMin, bootstrapMean, downsample, r2 };
