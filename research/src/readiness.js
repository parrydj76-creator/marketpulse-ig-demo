'use strict';
const { DEFAULTS, merge } = require('./tournament');
const { BARS_PER_MONTH } = require('./optimiser');
// Conservative upper-bound check; passing does not prove sufficient pre-holdout bars.
function readiness(coverage, split, params = {}) {
  const cfg = merge(DEFAULTS, params.config || {}), base = params.baseMinutes || 15;
  const selected = coverage.filter(c => Number(c.base) === base && (!params.pairs?.length || params.pairs.includes(c.pair)));
  const end = Math.max(0, ...selected.map(c => c.to));
  const cutoff = split?.holdoutStartMs ?? (cfg.holdoutStartMs || end - cfg.holdoutMonths * 30.4 * 86400000);
  const required = Math.max(2000, Math.ceil((cfg.wf.trainMonths + cfg.wf.testMonths) * BARS_PER_MONTH(base) + Math.round(cfg.wf.embargoDays * 1440 / base)));
  const rows = selected.map(c => { const start = Math.max(c.from, cfg.startMs || 0); const upper = Math.max(0, Math.min(c.n, Math.ceil((Math.min(c.to + 1, cutoff) - start) / (base * 60000)))); const possible = upper >= required; return { pair:c.pair,n:c.n,required,upper,possible,reason:possible?'Potentially sufficient; gaps not checked':upper===0?'No pre-holdout candles':`At most ${upper} eligible bars` }; });
  const possible = rows.some(r => r.possible);
  return { possible, cutoff, rows, message: possible ? 'Preliminary data check passed; actual coverage and validation still required.' : `Insufficient ${base}m history before holdout (${new Date(cutoff).toISOString().slice(0,10)}). Need at least ${required} eligible bars per tested pair. Import older history; existing holdout is preserved.` };
}
module.exports = { readiness };
