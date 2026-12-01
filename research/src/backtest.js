'use strict';
const { PAIRS, CONTRACT, pipValueGbp, baseValueGbp, sessionOf } = require('./candles');
const { NO_TRADE, REGIMES } = require('./regime');
const DEFAULT_CFG = { capital: 10000, riskGbp: 25, sizingMode: 'ideal', minSize: 1, minSizeIdeal: 0.01, sizeStep: 0.01, delayBars: 1, slippagePips: 0.2, spreadMult: 1,
  commissionGbp: 0, financingAnnualPct: 3, gbpusdFallback: 1.3, maxTradesPerDay: 3, maxDailyLossGbp: 100, gapTolerance: 3 };
const DAY = 86400000;
const nights = (t0, t1) => { let n = 0; for (let d = Math.floor((t0 - 22 * 3600000) / DAY) + 1; d * DAY + 22 * 3600000 <= t1; d++) n += new Date(d * DAY + 22 * 3600000).getUTCDay() === 3 ? 3 : 1; return n; };   // 22:00 UTC rollovers, Wednesday = 3 nights

// GBPUSD lookup for GBP conversion; monotonic pointer, falls back to a constant (and records that it did).
function makeFx(S, gbpSeries, fallback) {
  if (S.pair === 'GBPUSD') return { get: (t, i) => (i != null ? (S.bc[i] + S.ac[i]) / 2 : fallback), fallback: false };
  if (!gbpSeries) return { get: () => fallback, fallback: true };
  let j = 0, used = false; return { get: (t) => { if (t < gbpSeries.t[j]) j = 0; while (j + 1 < gbpSeries.n && gbpSeries.t[j + 1] <= t) j++; if (gbpSeries.n && Math.abs(gbpSeries.t[j] - t) < 2 * 864e5) return (gbpSeries.bc[j] + gbpSeries.ac[j]) / 2; used = true; return fallback; }, get fallback() { return used; } };
}

// Step-wise simulator. The SAME class drives historical backtests and live shadow (forward) testing, so forward results are comparable by construction.
class Sim {
  constructor(cfg, S, { fx, regimes = null, calendar = null, ex = {}, filters = {}, onSkip = null } = {}) {
    this.c = { ...DEFAULT_CFG, ...cfg }; this.pair = S.pair; this.P = PAIRS[S.pair]; this.baseMs = S.baseMs; this.fx = fx; this.regimes = regimes; this.cal = calendar; this.ex = ex; this.f = { sessions: null, maxSpreadPips: 2, safety: true, regimes: null, ...filters };
    this.pos = null; this.pending = null; this.trades = []; this.open = null; this.skips = {}; this.day = -1; this.dayTrades = 0; this.dayPnl = {}; this.onSkip = onSkip; this.onDecision = null;
  }
  _skip(why, S, i) { this.skips[why] = (this.skips[why] || 0) + 1; if (this.onSkip) this.onSkip(why, S.t[i]); }
  // adjusted (stress-test) bid/ask: widen the half-spread around mid by spreadMult
  _bid(S, i, f) { const b = S['b' + f][i], a = S['a' + f][i], m = (a + b) / 2; return m - (m - b) * this.c.spreadMult; }
  _ask(S, i, f) { const b = S['b' + f][i], a = S['a' + f][i], m = (a + b) / 2; return m + (a - m) * this.c.spreadMult; }
  step(S, i, sig) {
    if (this.pending && this.pending.at === i) this._fill(S, i);
    if (this.pos) this._manage(S, i);
    if (sig && sig.dir) this._decide(S, i, sig);
  }
  _decide(S, i, sig) {
    if (this.pos || this.pending) return this._skip('POSITION_OPEN', S, i);
    const pip = this.P.pip, spr = (S.ac[i] - S.bc[i]) / pip;
    if (this.f.maxSpreadPips && spr > this.f.maxSpreadPips) return this._skip('SPREAD', S, i);
    if (this.f.sessions && !this.f.sessions.includes(sessionOf(S.t[i] + S.baseMs))) return this._skip('SESSION', S, i);
    const reg = this.regimes ? this.regimes[i] : 0;
    if (this.f.safety && NO_TRADE.has(reg)) return this._skip('NO_TRADE_' + REGIMES[reg], S, i);
    if (this.f.regimes && !this.f.regimes.includes(REGIMES[reg])) return this._skip('REGIME_' + REGIMES[reg], S, i);
    this.pending = { at: i + this.c.delayBars, sig, decided: i, regime: reg };
    if (this.onDecision) this.onDecision(sig, i, reg);
  }
  _fill(S, e) {
    const pd = this.pending; this.pending = null; const pip = this.P.pip, c = this.c, dir = pd.sig.dir;
    if (S.t[e] - S.t[pd.decided] > c.gapTolerance * S.baseMs * c.delayBars) return this._skip('DATA_GAP', S, e);
    const dk = Math.floor(S.t[e] / DAY); if (dk !== this.day) { this.day = dk; this.dayTrades = 0; }
    if (this.dayTrades >= c.maxTradesPerDay) return this._skip('DAILY_TRADES', S, e);
    if ((this.dayPnl[dk] || 0) <= -c.maxDailyLossGbp) return this._skip('DAILY_LOSS', S, e);
    const so = (S.ao[e] - S.bo[e]) / pip; if (this.f.maxSpreadPips && so > this.f.maxSpreadPips * 1.5) return this._skip('SPREAD_AT_FILL', S, e);
    const stopPips = pd.sig.stopPips, tpPips = pd.sig.tpPips || 0, entry = dir > 0 ? this._ask(S, e, 'o') + c.slippagePips * pip : this._bid(S, e, 'o') - c.slippagePips * pip;
    const mid = (S.ao[e] + S.bo[e]) / 2, g = this.fx.get(S.t[e], e), pg = pipValueGbp(this.pair, mid, g);
    let size = c.riskGbp / (stopPips * pg); const step = c.sizeStep; size = Math.floor(size / step + 1e-9) * step;
    size = c.sizingMode === 'broker_min' ? Math.max(c.minSize, size) : Math.max(c.minSizeIdeal, size);
    this.dayTrades++;
    this.pos = { dir, e, t0: S.t[e], entry, stopPips, tpPips, stop: entry - dir * stopPips * pip, tp: tpPips > 0 ? entry + dir * tpPips * pip : null, atrPips: pd.sig.atrPips || 0, size, riskGbp: size * stopPips * pg,
      best: entry, moved: null, regime: pd.regime, sprIn: so, session: sessionOf(S.t[e]), decided: pd.decided };
  }
  _manage(S, i) {
    const p = this.pos, pip = this.P.pip, c = this.c, ex = this.ex, slip = c.slippagePips * pip; let exit = null, why = null;
    if (p.dir > 0) {
      const bo = this._bid(S, i, 'o'), bl = this._bid(S, i, 'l'), bh = this._bid(S, i, 'h'), bc = this._bid(S, i, 'c');
      if (bo <= p.stop) { exit = bo - slip; why = p.moved || 'STOP'; } else if (bl <= p.stop) { exit = p.stop - slip; why = p.moved || 'STOP'; }
      else if (p.tp != null && bo >= p.tp) { exit = bo; why = 'TARGET'; } else if (p.tp != null && bh >= p.tp) { exit = p.tp; why = 'TARGET'; }
      else if (ex.maxHoldMinutes > 0 && S.t[i] + S.baseMs - p.t0 >= ex.maxHoldMinutes * 60000) { exit = bc - slip; why = 'TIME'; }
      if (exit == null && i > p.e - 0) { if (bh > p.best) p.best = bh; }
    } else {
      const ao = this._ask(S, i, 'o'), ah = this._ask(S, i, 'h'), al = this._ask(S, i, 'l'), ac = this._ask(S, i, 'c');
      if (ao >= p.stop) { exit = ao + slip; why = p.moved || 'STOP'; } else if (ah >= p.stop) { exit = p.stop + slip; why = p.moved || 'STOP'; }
      else if (p.tp != null && ao <= p.tp) { exit = ao; why = 'TARGET'; } else if (p.tp != null && al <= p.tp) { exit = p.tp; why = 'TARGET'; }
      else if (ex.maxHoldMinutes > 0 && S.t[i] + S.baseMs - p.t0 >= ex.maxHoldMinutes * 60000) { exit = ac + slip; why = 'TIME'; }
      if (exit == null) { if (al < p.best) p.best = al; }
    }
    if (exit != null) return this._close(S, i, exit, why);
    // end-of-bar stop management: takes effect from the NEXT bar (no look-ahead)
    const fav = ((p.dir > 0 ? p.best - p.entry : p.entry - p.best)) / pip;
    if (ex.breakEvenR > 0 && fav >= ex.breakEvenR * p.stopPips) { const be = p.entry; if (p.dir > 0 ? be > p.stop : be < p.stop) { p.stop = be; p.moved = 'BREAKEVEN'; } }
    const tr = ex.trail || {}; if (tr.mode === 'atr' && p.atrPips > 0 || tr.mode === 'pips') { const d = (tr.mode === 'atr' ? tr.atr * p.atrPips : tr.pips) * pip, ns = p.best - p.dir * d; if (p.dir > 0 ? ns > p.stop : ns < p.stop) { p.stop = ns; p.moved = 'TRAIL'; } }
  }
  _close(S, i, exit, why) {
    const p = this.pos, pip = this.P.pip, c = this.c; this.pos = null; const t1 = Math.min(S.t[i] + S.baseMs, S.t[i] + S.baseMs);
    const mid = (S.ac[i] + S.bc[i]) / 2, g = this.fx.get(S.t[i], i), pg = pipValueGbp(this.pair, mid, g), pips = ((exit - p.entry) / pip) * p.dir, gross = pips * p.size * pg;
    const nt = nights(p.t0, t1), fin = nt * p.size * CONTRACT * baseValueGbp(this.pair, mid, g) * (c.financingAnnualPct / 100) / 365, comm = c.commissionGbp * p.size, pnl = gross - fin - comm;
    const dk = Math.floor(S.t[i] / DAY); this.dayPnl[dk] = (this.dayPnl[dk] || 0) + pnl;
    this.trades.push({ i0: p.e, i1: i, t0: p.t0, t1, dir: p.dir, entry: p.entry, exit, stopPips: p.stopPips, tpPips: p.tpPips, pips, r: pips / p.stopPips, size: p.size, riskGbp: p.riskGbp, grossGbp: gross, finGbp: fin, commGbp: comm, pnlGbp: pnl,
      spreadPips: p.sprIn, reason: why, regime: REGIMES[p.regime] || 'UNKNOWN', session: p.session, hour: new Date(p.t0).getUTCHours() });
  }
  // sliding-window support for live use: indices move down by k when the oldest k bars are dropped
  shift(k) { if (this.pending) { this.pending.at -= k; this.pending.decided -= k; } if (this.pos) { this.pos.e -= k; this.pos.decided -= k; } }
  finish(S, i) { if (this.pos) this.open = { dir: this.pos.dir, t0: this.pos.t0, entry: this.pos.entry, stop: this.pos.stop, tp: this.pos.tp, size: this.pos.size, regime: REGIMES[this.pos.regime] }; }
}

// Full-history convenience runner. range = [a, b) of base bar indices; signals outside it are ignored.
function runBacktest({ ctx, strat, p, sig, cfg = {}, range, regimes = null, calendar = null, gbp = null, fxFallback }) {
  const S = ctx.S, a = range ? range[0] : 0, b = range ? range[1] : S.n;
  sig = sig || strat.generate(ctx, p, a);
  const fx = makeFx(S, gbp, (cfg.gbpusdFallback ?? DEFAULT_CFG.gbpusdFallback));
  const sim = new Sim(cfg, S, { fx, regimes, calendar, ex: p.exit, filters: p.filters });
  for (let i = a; i < b; i++) sim.step(S, i, sig.dir[i] ? { dir: sig.dir[i], stopPips: sig.stopPips[i], tpPips: sig.tpPips[i], atrPips: sig.atrPips[i] } : null);
  sim.finish(S, b - 1);
  return { trades: sim.trades, skips: sim.skips, open: sim.open, gbpFallback: fx.fallback, range: [a, b] };
}
module.exports = { Sim, runBacktest, makeFx, DEFAULT_CFG, nights };
