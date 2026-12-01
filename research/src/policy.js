'use strict';
// "No trade" is a first-class decision: a strategy may only trade in a regime where the tournament evidence shows a positive, adequately-sampled expectancy.
const { REGIMES, NO_TRADE } = require('./regime');
// matrix: { strategyKey: { REGIME: { n, expectancyGbp, net } } }  (from POOLED docs, out-of-sample, broker-min size)
function evidenceMatrix(pooledDocs) { const m = {}; for (const d of pooledDocs) { if (!d.regimes) continue; m[`${d.strategy}|${d.tfKey}`] = { status: d.status, regimes: d.regimes }; } return m; }
function allowedRegimes(entry, { minN = 30 } = {}) { return Object.entries(entry.regimes || {}).filter(([r, v]) => v.n >= minN && v.expectancyGbp > 0 && v.net > 0 && !['UNKNOWN', 'UNSTABLE', 'ABNORMAL_SPREAD', 'EVENT'].includes(r)).map(([r]) => r); }
function decide({ regime, matrix, minN = 30, eligible = ['CANDIDATE', 'HOLDOUT_PASSED', 'FORWARD_TESTING', 'VALIDATED'] }) {
  if (['UNSTABLE', 'ABNORMAL_SPREAD', 'EVENT', 'UNKNOWN'].includes(regime)) return { action: 'NO_TRADE', allowed: [], reason: `regime ${regime} is never traded` };
  const allowed = Object.entries(matrix).filter(([, e]) => eligible.includes(e.status) && allowedRegimes(e, { minN }).includes(regime)).map(([k]) => k);
  return allowed.length ? { action: 'TRADE', allowed, reason: `${allowed.length} strategy variant(s) have positive evidence in ${regime}` } : { action: 'NO_TRADE', allowed: [], reason: `no validated evidence of an edge in ${regime}` };
}
// Which strategies perform best in each regime (needs n>=minN; otherwise the honest answer is "no evidence")
function bestByRegime(pooledDocs, { minN = 30 } = {}) { const out = {}; for (const r of REGIMES.filter((x) => x !== 'UNKNOWN')) { const rows = pooledDocs.map((d) => ({ strategy: d.strategy, tfKey: d.tfKey, status: d.status, v: d.regimes && d.regimes[r] })).filter((x) => x.v && x.v.n >= minN).sort((a, b) => b.v.expectancyGbp - a.v.expectancyGbp);
  out[r] = rows.length ? { best: rows.slice(0, 3).map((x) => ({ strategy: x.strategy, tfKey: x.tfKey, n: x.v.n, expectancyGbp: x.v.expectancyGbp, status: x.status })), anyPositive: rows[0].v.expectancyGbp > 0 } : { best: [], anyPositive: false, note: 'insufficient evidence' }; } return out; }
module.exports = { decide, allowedRegimes, evidenceMatrix, bestByRegime };
