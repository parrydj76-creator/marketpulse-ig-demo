'use strict';
const { mulberry32, mean, std, skewKurt, normCdf, normInv, quantile } = require('./util');
const { computeMetrics, bootstrapMean } = require('./metrics');

// Block-bootstrap Monte Carlo on a (broker-size) trade list: distribution of outcome and drawdown, plus a variant that randomly skips 10% of trades.
function monteCarlo(trades, { runs = 2000, block = 5, capital = 10000, seed = 11, ddLimitPct = 5, skipFrac = 0.1 } = {}) {
  const x = trades.map((t) => t.pnlGbp), n = x.length; if (n < 20) return null; const rng = mulberry32(seed);
  const sim = (skip) => { const nets = new Float64Array(runs), dds = new Float64Array(runs);
    for (let r = 0; r < runs; r++) { let eq = 0, peak = 0, dd = 0, c = 0, net = 0; while (c < n) { const st = Math.floor(rng() * n); for (let j = 0; j < block && c < n; j++, c++) { if (skip && rng() < skipFrac) continue; eq += x[(st + j) % n]; if (eq > peak) peak = eq; if (peak - eq > dd) dd = peak - eq; } } nets[r] = eq; dds[r] = dd; }
    const sn = Array.from(nets).sort((a, b) => a - b), sd = Array.from(dds).sort((a, b) => a - b);
    return { pNegative: sn.filter((v) => v < 0).length / runs, netP5: quantile(sn, 0.05), netP50: quantile(sn, 0.5), ddP50Pct: (quantile(sd, 0.5) / capital) * 100, ddP95Pct: (quantile(sd, 0.95) / capital) * 100, ddP99Pct: (quantile(sd, 0.99) / capital) * 100,
      pDdOverLimit: sd.filter((v) => (v / capital) * 100 > ddLimitPct).length / runs, pRuin50: sd.filter((v) => v > capital * 0.5).length / runs }; };
  return { runs, block, full: sim(false), skip10: sim(true) };
}

// Deflated Sharpe Ratio (Bailey & Lopez de Prado): probability the true Sharpe exceeds what the best of N trials would show by luck alone.
// sr / srTrials are PER-TRADE Sharpe ratios (mean/std of trade R).
function deflatedSharpe({ returns, trials, trialSharpes }) {
  const n = returns.length; if (n < 30) return null; const m = mean(returns), s = std(returns); if (!(s > 0)) return null; const sr = m / s, { skew, kurt } = skewKurt(returns);
  const N = Math.max(2, trials), V = trialSharpes && trialSharpes.length > 3 ? Math.max(1e-6, std(trialSharpes) ** 2) : 1 / n, g = 0.5772156649;
  const sr0 = Math.sqrt(V) * ((1 - g) * normInv(1 - 1 / N) + g * normInv(1 - 1 / (N * Math.E)));
  const denom = Math.sqrt(Math.max(1e-9, 1 - skew * sr + ((kurt - 1) / 4) * sr * sr));
  return { sr, sr0, dsr: normCdf(((sr - sr0) * Math.sqrt(n - 1)) / denom), trials: N, n };
}

const GATES = { minTradesAbsolute: 100, minTrades: 500, pfMin: 1.5, maxDDPct: 5, pZeroMax: 0.05, dsrMin: 0.95, monthlyConsistencyMin: 0.55, maxSingleRegimeShare: 0.7, minRegimesPositive: 2, stressPfMin: 1.2,
  sensitivityPositiveMin: 0.7, mcDdLimitProb: 0.2, forwardDays: 90, forwardMinTrades: 30, allowSynthetic: false /* TEST ONLY */ };

// Evaluate a candidate against the validation gates. Everything is judged on OUT-OF-SAMPLE trades at BROKER-MINIMUM size (the real IG constraint).
function evaluateGates(c, g = GATES) {
  const pass = [], fail = [], note = (ok, gate, value, threshold) => (ok ? pass : fail).push({ gate, value, threshold });
  if (String(c.provenance || '').includes('SYNTHETIC') && !g.allowSynthetic) return { stage: 'SYNTHETIC_INELIGIBLE', pass, fail: [{ gate: 'real_data', value: 'SYNTHETIC', threshold: 'real market data' }], reasons: ['Synthetic data can never validate a strategy'] };
  const m = c.brokerMin, n = m ? m.n : 0;
  if (n < g.minTradesAbsolute) return { stage: 'INSUFFICIENT_DATA', pass, fail: [{ gate: 'sample_size', value: n, threshold: g.minTradesAbsolute }], reasons: [`only ${n} out-of-sample trades (need at least ${g.minTradesAbsolute} to assess, ${g.minTrades} to validate)`] };
  note(n >= g.minTrades, 'oos_trades', n, g.minTrades);
  note(m.profitFactor !== null && m.profitFactor >= g.pfMin, 'profit_factor_net', m.profitFactor, g.pfMin);
  note(m.maxDDPct <= g.maxDDPct, 'max_drawdown_pct_at_broker_min', m.maxDDPct, g.maxDDPct);
  note(m.expectancyGbp > 0, 'oos_expectancy_positive', m.expectancyGbp, '> 0');
  note(c.bootstrap && c.bootstrap.pZero !== null && c.bootstrap.pZero <= g.pZeroMax, 'expectancy_significance_p', c.bootstrap ? c.bootstrap.pZero : null, g.pZeroMax);
  note(c.dsr && c.dsr.dsr >= g.dsrMin, 'deflated_sharpe_probability', c.dsr ? c.dsr.dsr : null, g.dsrMin);
  note(m.monthlyConsistency !== null && m.monthlyConsistency >= g.monthlyConsistencyMin, 'monthly_consistency', m.monthlyConsistency, g.monthlyConsistencyMin);
  const reg = Object.entries(c.regimes || {}).filter(([, v]) => v.n >= 30), posReg = reg.filter(([, v]) => v.net > 0), gross = reg.reduce((a, [, v]) => a + Math.max(0, v.net), 0);
  note(posReg.length >= g.minRegimesPositive, 'profitable_in_multiple_regimes', posReg.length, g.minRegimesPositive);
  note(!(gross > 0 && Math.max(...reg.map(([, v]) => Math.max(0, v.net))) / gross > g.maxSingleRegimeShare), 'not_one_regime_dependent', gross > 0 ? Math.max(...reg.map(([, v]) => Math.max(0, v.net))) / gross : null, g.maxSingleRegimeShare);
  note(c.stress && c.stress.profitFactor !== null && c.stress.profitFactor >= g.stressPfMin, 'profit_factor_at_2x_spread_and_slippage', c.stress ? c.stress.profitFactor : null, g.stressPfMin);
  if (c.sensitivity && c.sensitivity.positiveFrac !== null) note(c.sensitivity.positiveFrac >= g.sensitivityPositiveMin, 'parameter_plateau', c.sensitivity.positiveFrac, g.sensitivityPositiveMin);
  if (c.mc) note(c.mc.full.pDdOverLimit <= g.mcDdLimitProb, 'monte_carlo_drawdown_risk', c.mc.full.pDdOverLimit, g.mcDdLimitProb);
  const stage = fail.length ? 'REJECTED' : 'CANDIDATE';
  return { stage, pass, fail, reasons: fail.map((f) => `${f.gate}: ${typeof f.value === 'number' ? Math.round(f.value * 1000) / 1000 : f.value} (needs ${f.threshold})`) };
}
// Deployment defaults for the two drawdown gates, adjustable from the environment (no code edits). Library defaults above stay at the strict 5% / 20%.
// Recommended for IG minimum size on GBP 10,000: 10% and 0.5 (a 5% limit is only 5.4 full stop-outs). Set RESEARCH_MAX_DD_PCT=5 and RESEARCH_MC_DD_PROB=0.2 to restore the strict values.
function gatesFromEnv(env = process.env) { const n = (v, d) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : d); return { maxDDPct: n(env.RESEARCH_MAX_DD_PCT, 10), mcDdLimitProb: n(env.RESEARCH_MC_DD_PROB, 0.5) }; }
// Capital that would be needed to keep the observed worst drawdown under the limit (honest context for the 5% target at IG minimum size)
const capitalForDD = (maxDDGbp, pct = 5) => (maxDDGbp / pct) * 100;
module.exports = { monteCarlo, deflatedSharpe, evaluateGates, capitalForDD, gatesFromEnv, GATES };
