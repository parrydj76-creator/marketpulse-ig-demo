'use strict';
// Trader screening + scoring from VERIFIED closed-trade history. This module never fetches or invents data: it only analyses the trades it is given.
// Closed trade (normalised, provider-independent):
//   { id, pair, dir:'BUY'|'SELL', openT:ms, closeT:ms, retPct:<return on the trader's equity, %>, size:<relative size, e.g. investment %>, openRate, closeRate, leverage? }
const MONTH_MS = 30.4375 * 86400000;
const DEFAULT_CRITERIA = { minMonths: 12, minTrades: 100, minPF: 1.5, maxDDPct: 15, minPositiveMonthsRatio: 0.6, maxTopTradeShare: 0.35,
  martingaleSizeRatio: 1.5, maxMartingaleShare: 0.15, maxEscalationChain: 3, maxGridDepth: 4, maxLeverage: 30, leverageUnknown: 'warn' };   // 'warn' | 'fail'
const WEIGHTS = { riskAdjusted: 25, drawdown: 25, consistency: 20, profitFactor: 15, history: 10, reliability: 5 };
const clip = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const ym = (t) => { const d = new Date(t); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };

function monthlyReturns(trades) {   // compounded return per calendar month of CLOSE, in %
  const m = new Map(); for (const t of trades) { const k = ym(t.closeT); m.set(k, (m.get(k) ?? 1) * (1 + t.retPct / 100)); }
  const keys = [...m.keys()].sort((a, b) => a - b); return { keys, values: keys.map((k) => (m.get(k) - 1) * 100) };
}
function maxDrawdownPct(trades) { let eq = 1, peak = 1, dd = 0; for (const t of trades) { eq *= 1 + t.retPct / 100; if (eq > peak) peak = eq; dd = Math.max(dd, (peak - eq) / peak); } return dd * 100; }

// Martingale: after a LOSS, the next position (by open time, same pair) is materially larger. Also reports the longest chain of such escalations.
function martingale(trades, ratio) {
  const byOpen = [...trades].sort((a, b) => a.openT - b.openT); let after = 0, esc = 0, chain = 0, maxChain = 0;
  for (let i = 1; i < byOpen.length; i++) { const cur = byOpen[i]; const prev = byOpen.slice(0, i).filter((p) => p.pair === cur.pair && p.closeT <= cur.openT).pop();
    if (!prev || !(prev.size > 0) || !(cur.size > 0) || prev.retPct >= 0) { chain = 0; continue; }
    after++; if (cur.size >= ratio * prev.size) { esc++; chain++; maxChain = Math.max(maxChain, chain); } else chain = 0; }
  return { eventsAfterLoss: after, escalations: esc, share: after ? esc / after : 0, maxChain };
}
// Uncontrolled grid: many same-pair, same-direction positions open at once.
function gridDepth(trades) {
  const ev = []; for (const t of trades) { ev.push([t.openT, 1, t]); ev.push([t.closeT, -1, t]); } ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const live = new Map(); let max = 0; for (const [, d, t] of ev) { const k = t.pair + '|' + t.dir; live.set(k, (live.get(k) || 0) + d); max = Math.max(max, live.get(k)); } return max;
}
function pairStats(trades) {
  const out = {}; for (const t of trades) { const o = (out[t.pair] ||= { n: 0, gw: 0, gl: 0, net: 0 }); o.n++; o.net += t.retPct; if (t.retPct > 0) o.gw += t.retPct; else o.gl -= t.retPct; }
  for (const o of Object.values(out)) { o.pf = o.gl > 0 ? o.gw / o.gl : (o.gw > 0 ? Infinity : 0); o.expectancy = o.n ? o.net / o.n : 0; } return out;
}

function computeStats(trades, { now = Date.now(), criteria = {} } = {}) {
  const cr = { ...DEFAULT_CRITERIA, ...criteria };
  const t = [...trades].filter((x) => Number.isFinite(x.retPct) && Number.isFinite(x.openT) && Number.isFinite(x.closeT)).sort((a, b) => a.closeT - b.closeT);
  const n = t.length; if (!n) return { n: 0 };
  const gw = t.filter((x) => x.retPct > 0).reduce((s, x) => s + x.retPct, 0), gl = -t.filter((x) => x.retPct < 0).reduce((s, x) => s + x.retPct, 0);
  const net = t.reduce((s, x) => s + x.retPct, 0), best = Math.max(...t.map((x) => x.retPct)), mr = monthlyReturns(t);
  const months = (now - Math.min(...t.map((x) => x.openT))) / MONTH_MS, mu = mean(mr.values), sdv = sd(mr.values);
  const levs = t.map((x) => x.leverage).filter(Number.isFinite);
  return { n, net, grossWin: gw, grossLoss: gl, pf: gl > 0 ? gw / gl : (gw > 0 ? Infinity : 0), maxDDPct: maxDrawdownPct(t), historyMonths: months, tradingMonths: mr.values.length,
    positiveMonthsRatio: mr.values.length ? mr.values.filter((x) => x > 0).length / mr.values.length : 0, monthly: mr, sharpeAnn: sdv > 0 && mr.values.length >= 6 ? (mu / sdv) * Math.sqrt(12) : null,
    topTradeShare: net > 0 ? best / net : null, netExTopTrade: net - best, winRate: t.filter((x) => x.retPct > 0).length / n, martingale: martingale(t, cr.martingaleSizeRatio),
    gridDepth: gridDepth(t), maxLeverage: levs.length ? Math.max(...levs) : null, pairs: pairStats(t) };
}

// Hard screen: every reason is explicit so a rejection can always be explained.
function screen(s, c = {}) {
  c = { ...DEFAULT_CRITERIA, ...c }; const why = [];
  if (!s.n) return { eligible: false, reasons: ['NO_TRADES'] };
  if (s.historyMonths < c.minMonths) why.push(`HISTORY_${s.historyMonths.toFixed(1)}M_BELOW_${c.minMonths}M`);
  if (s.n < c.minTrades) why.push(`TRADES_${s.n}_BELOW_${c.minTrades}`);
  if (!(s.net > 0)) why.push('NET_NOT_POSITIVE');
  if (!(s.pf > c.minPF)) why.push(`PF_${Number.isFinite(s.pf) ? s.pf.toFixed(2) : 'INF'}_NOT_ABOVE_${c.minPF}`);
  if (!(s.maxDDPct < c.maxDDPct)) why.push(`DRAWDOWN_${s.maxDDPct.toFixed(1)}PCT_NOT_BELOW_${c.maxDDPct}`);
  if (s.positiveMonthsRatio < c.minPositiveMonthsRatio) why.push(`MONTHLY_CONSISTENCY_${(s.positiveMonthsRatio * 100).toFixed(0)}PCT`);
  if (s.topTradeShare != null && (s.topTradeShare > c.maxTopTradeShare || !(s.netExTopTrade > 0))) why.push('RELIES_ON_SINGLE_TRADE');
  const m = s.martingale;
  if (m.share > c.maxMartingaleShare || m.maxChain >= c.maxEscalationChain) why.push('MARTINGALE_PATTERN');
  if (s.gridDepth >= c.maxGridDepth) why.push(`GRID_DEPTH_${s.gridDepth}`);
  if (s.maxLeverage == null) { if (c.leverageUnknown === 'fail') why.push('LEVERAGE_UNKNOWN'); } else if (s.maxLeverage > c.maxLeverage) why.push(`LEVERAGE_${s.maxLeverage}_ABOVE_${c.maxLeverage}`);
  return { eligible: why.length === 0, reasons: why, warnings: s.maxLeverage == null && c.leverageUnknown !== 'fail' ? ['LEVERAGE_UNKNOWN'] : [] };
}

// Score out of 100 using the requested weights. `reliability` (0..1) must be MEASURED (feed uptime / signal completeness); null scores 0 so it is never assumed.
function score(s, { reliability = null, criteria = {} } = {}) {
  const c = { ...DEFAULT_CRITERIA, ...criteria }; if (!s.n) return { total: 0, parts: {} };
  const parts = {
    riskAdjusted: WEIGHTS.riskAdjusted * clip((s.sharpeAnn ?? 0) / 2),
    drawdown: WEIGHTS.drawdown * clip(1 - s.maxDDPct / c.maxDDPct),
    consistency: WEIGHTS.consistency * (0.6 * clip((s.positiveMonthsRatio - 0.4) / 0.4) + 0.4 * (1 - clip((s.topTradeShare ?? 1) / 0.5))),
    profitFactor: WEIGHTS.profitFactor * clip(((Number.isFinite(s.pf) ? s.pf : 3) - 1) / 1.5),
    history: WEIGHTS.history * (0.6 * clip(s.historyMonths / 36) + 0.4 * clip(s.n / 500)),
    reliability: WEIGHTS.reliability * clip(reliability ?? 0),
  };
  const total = Object.values(parts).reduce((a, b) => a + b, 0); return { total: +total.toFixed(2), parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, +v.toFixed(2)])) };
}

const corr = (a, b) => { const n = Math.min(a.length, b.length); if (n < 6) return 0; const x = a.slice(-n), y = b.slice(-n), mx = mean(x), my = mean(y); let sxy = 0, sxx = 0, syy = 0; for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; } return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0; };

// traders: [{ id, group?, trades, reliability? }]. Returns every trader with stats/screen/score, ranked (eligible first) plus the top-20 and a diversified top-K selection.
function rankTraders(traders, { now = Date.now(), criteria = {}, top = 20, select = 5, maxCorr = 0.8 } = {}) {
  const rows = traders.map((tr) => { const s = computeStats(tr.trades || [], { now, criteria }), sc = screen(s, criteria);
    return { id: tr.id, group: tr.group || tr.id, stats: s, ...sc, score: score(s, { reliability: tr.reliability ?? null, criteria }) }; });
  rows.sort((a, b) => (b.eligible - a.eligible) || (b.score.total - a.score.total)); const leaderboard = rows.slice(0, top), chosen = [];
  for (const r of rows.filter((x) => x.eligible)) { if (chosen.length >= select) break;
    if (chosen.some((c) => c.group === r.group)) continue;                                   // same underlying strategy/group is not independent
    if (chosen.some((c) => corr(c.stats.monthly.values, r.stats.monthly.values) > maxCorr)) continue; chosen.push(r); }
  return { ranked: rows, leaderboard, selected: chosen.map((r) => r.id) };
}
module.exports = { DEFAULT_CRITERIA, WEIGHTS, computeStats, screen, score, rankTraders, monthlyReturns, maxDrawdownPct, martingale, gridDepth, pairStats, corr };
