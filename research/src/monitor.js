'use strict';
const { mean, std, normCdf } = require('./util');
const { computeMetrics } = require('./metrics');
const { GATES } = require('./validation');
const DAY = 86400000;
const keyOf = (s) => `${s.strategy}|${s.pair}|${s.tfKey}`;
const ENROLLED_STAGES = ['CANDIDATE', 'HOLDOUT_PASSED', 'FORWARD_TESTING', 'VALIDATED', 'DETERIORATING'];
const pearson = (a, b) => { const n = Math.min(a.length, b.length); if (n < 10) return null; const x = a.slice(0, n), y = b.slice(0, n), mx = mean(x), my = mean(y); let sxy = 0, sx = 0, sy = 0; for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sx += (x[i] - mx) ** 2; sy += (y[i] - my) ** 2; } return sx > 0 && sy > 0 ? sxy / Math.sqrt(sx * sy) : null; };

function paramInstability(windows) { const nums = {}; for (const w of windows || []) { if (w.skipped) continue; for (const [k, v] of Object.entries(flat(w.params || {}))) if (typeof v === 'number') (nums[k] ||= []).push(v); }
  const unstable = Object.entries(nums).filter(([, v]) => v.length >= 3 && mean(v) !== 0 && std(v) / Math.abs(mean(v)) > 0.5).map(([k]) => k); return { unstable, tested: Object.keys(nums).length }; }
const flat = (o, p = '') => Object.entries(o).reduce((a, [k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? { ...a, ...flat(v, p + k + '.') } : { ...a, [p + k]: v }), {});

async function latestResult(store, key) { const [strategy, pair, tfKey] = key.split('|'); const runs = (await store.list('runs', { desc: true })).map((r) => r.doc).filter((r) => r.status === 'DONE' || r.status === 'STOPPED');
  for (const r of runs) { const d = await store.get('results', `${r.runId}/${strategy}/${pair}/${tfKey}`); if (d) return d; } return null; }

// Forward (shadow / broker) evidence vs what the backtest promised. Deterioration needs TWO consecutive failing evaluations (no flip-flopping on short-term luck).
async function evaluateStrategies({ store, now = Date.now(), cfg = {} }) {
  const g = { ...GATES, ...cfg }, statuses = (await store.list('status')).map((x) => ({ key: x.key, ...x.doc })).filter((s) => ENROLLED_STAGES.includes(s.stage) || s.role !== 'NONE' && s.role), reports = [], daily = {};
  for (const st of statuses) {
    const trades = (await store.list('shadow', { prefix: st.key + '/' })).map((x) => x.doc).filter((t) => !t.abandoned), ref = await latestResult(store, st.key), flags = [];
    const n = trades.length, m = n ? computeMetrics(trades, { capital: 10000 }) : null, first = st.enrolledAt ? Date.parse(st.enrolledAt) : (n ? trades[0].t0 : now), days = Math.max(0, (now - first) / DAY);
    const oos = ref && ref.oos && ref.oos.brokerMin;
    if (m && oos && n >= 20) { const sd = std(trades.map((t) => t.pnlGbp)), z = sd > 0 ? (m.expectancyGbp - oos.expectancyGbp) / (sd / Math.sqrt(n)) : 0; if (z < -2) flags.push({ flag: 'FORWARD_UNDERPERFORMS_BACKTEST', detail: `z=${z.toFixed(2)} (forward ${m.expectancyGbp} vs backtest ${oos.expectancyGbp} GBP/trade)` }); }
    if (m && ref && ref.mc && n >= 20 && m.maxDDPct > ref.mc.full.ddP95Pct) flags.push({ flag: 'DRAWDOWN_BEYOND_MONTE_CARLO_P95', detail: `${m.maxDDPct}% vs p95 ${ref.mc.full.ddP95Pct.toFixed(1)}%` });
    if (m && oos && oos.avgSpreadPips && n >= 10 && m.avgSpreadPips > 1.5 * oos.avgSpreadPips) flags.push({ flag: 'EXECUTION_COSTS_RISING', detail: `spread ${m.avgSpreadPips} vs ${oos.avgSpreadPips} pips assumed` });
    if (ref && ref.windows) { const pi = paramInstability(ref.windows); if (pi.unstable.length) flags.push({ flag: 'PARAMETER_INSTABILITY', detail: pi.unstable.join(', ') }); }
    if (ref && ref.inSample && oos && ref.inSample.expectancyR > 0 && ref.oos.ideal.expectancyR / ref.inSample.expectancyR < 0.3) flags.push({ flag: 'OVERFIT_SUSPECT', detail: `OOS expectancy is ${(100 * ref.oos.ideal.expectancyR / ref.inSample.expectancyR).toFixed(0)}% of in-sample` });
    const dm = new Map(); for (const t of trades) { const d = Math.floor(t.t1 / DAY); dm.set(d, (dm.get(d) || 0) + t.pnlGbp); } daily[st.key] = dm;
    const bad = flags.some((f) => ['FORWARD_UNDERPERFORMS_BACKTEST', 'DRAWDOWN_BEYOND_MONTE_CARLO_P95'].includes(f.flag)); st.badStreak = bad ? (st.badStreak || 0) + 1 : 0;
    const eligible = st.stage === 'HOLDOUT_PASSED' || st.stage === 'FORWARD_TESTING', matured = days >= g.forwardDays && n >= g.forwardMinTrades && m && m.expectancyGbp > 0 && !flags.length;
    let proposal = null; if (eligible && matured) proposal = { to: 'VALIDATED', reason: `${Math.round(days)} days, ${n} forward trades, positive expectancy, no flags`, requiresManualApproval: true };
    const prev = st.stage; if (st.stage === 'HOLDOUT_PASSED' && st.enrolledAt) st.stage = 'FORWARD_TESTING';
    if (['FORWARD_TESTING', 'VALIDATED'].includes(st.stage) && st.badStreak >= 2) st.stage = 'DETERIORATING';          // demotion is automatic (safe direction); promotion never is
    if (st.stage !== prev) st.history = [...(st.history || []), { at: new Date(now).toISOString(), from: prev, to: st.stage, why: flags.map((f) => f.flag).join(', ') || 'forward testing started' }].slice(-30);
    Object.assign(st, { flags, forward: m ? { n, days: Math.round(days), net: m.net, profitFactor: m.profitFactor, expectancyGbp: m.expectancyGbp, maxDDPct: m.maxDDPct, avgSpreadPips: m.avgSpreadPips } : { n: 0, days: Math.round(days) }, promotionProposal: proposal, evaluatedAt: new Date(now).toISOString() });
    await store.put('status', st.key, stripKey(st)); reports.push({ key: st.key, stage: st.stage, flags, forward: st.forward, proposal });
  }
  // correlation between strategies' forward daily P&L: highly correlated strategies are not diversification
  const keys = Object.keys(daily), correlations = []; for (let i = 0; i < keys.length; i++) for (let j = i + 1; j < keys.length; j++) { const days = [...new Set([...daily[keys[i]].keys(), ...daily[keys[j]].keys()])].sort(), a = days.map((d) => daily[keys[i]].get(d) || 0), b = days.map((d) => daily[keys[j]].get(d) || 0), r = pearson(a, b); if (r !== null) correlations.push({ a: keys[i], b: keys[j], r: Math.round(r * 100) / 100, flag: Math.abs(r) > 0.7 }); }
  // champion / challenger: a challenger is only PROPOSED for promotion if it beats the champion significantly after enough forward evidence
  const proposals = []; for (const pair of [...new Set(statuses.map((s) => s.pair))]) { const ch = statuses.find((s) => s.pair === pair && s.role === 'CHAMPION'); if (!ch || !daily[ch.key]) continue;
    for (const c of statuses.filter((s) => s.pair === pair && s.role === 'CHALLENGER' && daily[s.key])) { const days = [...new Set([...daily[ch.key].keys(), ...daily[c.key].keys()])], diff = days.map((d) => (daily[c.key].get(d) || 0) - (daily[ch.key].get(d) || 0));
      if (diff.length >= g.forwardDays * 0.7 && std(diff) > 0) { const t = mean(diff) / (std(diff) / Math.sqrt(diff.length)), p = 1 - normCdf(t); if (p < 0.1 && mean(diff) > 0) proposals.push({ pair, challenger: c.key, champion: ch.key, meanDailyAdvantageGbp: Math.round(mean(diff) * 100) / 100, p: Math.round(p * 1000) / 1000, requiresManualApproval: true }); } } }
  const out = { at: new Date(now).toISOString(), evaluated: reports.length, reports, correlations, championProposals: proposals }; await store.put('monitor', new Date(now).toISOString(), out); return out;
}
const stripKey = (s) => { const { key, ...rest } = s; return rest; };

// Manual, audited stage changes. Promotion to VALIDATED requires a monitor proposal AND an explicit human approval; nothing here ever touches broker execution.
async function promote({ store, key, approvedBy, reason }) {
  const st = await store.get('status', key); if (!st) throw new Error('unknown strategy key'); if (!approvedBy || !reason) throw new Error('approvedBy and reason are required');
  if (!st.promotionProposal) throw new Error('no promotion proposal: the strategy has not completed the forward-evidence requirements'); if (/SYNTHETIC/.test(st.provenance || '')) throw new Error('synthetic data cannot be promoted');
  st.history = [...(st.history || []), { at: new Date().toISOString(), from: st.stage, to: 'VALIDATED', why: `approved by ${approvedBy}: ${reason}` }]; st.stage = 'VALIDATED'; st.promotionProposal = null; await store.put('status', key, st);
  await store.put('audit', new Date().toISOString() + '-promote', { event: 'PROMOTED', key, approvedBy, reason }); return st;
}
async function setRole({ store, key, role, approvedBy }) { if (!['CHAMPION', 'CHALLENGER', 'SHADOW', 'NONE'].includes(role)) throw new Error('bad role'); const st = await store.get('status', key); if (!st) throw new Error('unknown strategy key');
  if (role === 'CHAMPION' && st.stage !== 'VALIDATED') throw new Error('only a VALIDATED strategy can be champion'); st.role = role; await store.put('status', key, st); await store.put('audit', new Date().toISOString() + '-role', { event: 'ROLE', key, role, approvedBy }); return st; }
module.exports = { evaluateStrategies, promote, setRole, paramInstability, pearson, ENROLLED_STAGES };
