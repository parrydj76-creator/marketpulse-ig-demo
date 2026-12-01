'use strict';
// Forward ("shadow") testing: enrolled strategies run on REAL streamed bid/ask bars through the SAME Sim class as the backtests. No orders are ever sent from here.
const { Series, PAIRS, sessionOf, MIN } = require('./candles');
const { Ctx } = require('./context');
const { computeRegimes, REGIMES } = require('./regime');
const { Sim, makeFx } = require('./backtest');
const R = require('./strategies');
const FWD_CFG = { capital: 10000, riskGbp: 25, sizingMode: 'broker_min', minSize: 1, delayBars: 1, slippagePips: 0.2, financingAnnualPct: 3, maxTradesPerDay: 3, maxDailyLossGbp: 100, gbpusdFallback: 1.3 };
const FIELDS = ['t', 'bo', 'bh', 'bl', 'bc', 'ao', 'ah', 'al', 'ac'];
const cfgKey = (e) => `${e.strategy}|${e.pair}|${e.tfKey}`;

class ShadowRunner {
  constructor({ store, baseMinutes = 15, maxBars = 6000, persistBars = true, calendar = null, staleMs = 120000, logger = console, now = () => Date.now(), simCfg = {}, onSignal = null } = {}) {
    Object.assign(this, { store, baseMinutes, baseMs: baseMinutes * MIN, maxBars, persistBars, calendar, staleMs, log: logger, now, onSignal }); this.simCfg = { ...FWD_CFG, ...simCfg };
    this.cur = {}; this.buf = {}; this.sims = new Map(); this.lastQuote = {}; this.lastSpread = {}; this.regime = {}; this.pendingCandles = {}; this.rejCount = 0; this.spreadStats = {}; this.barsSeen = 0; this.ready = false;
  }
  async init() {
    if (!this.calendar) this.calendar = await require('./tournament').loadCalendar(this.store);
    for (const { doc } of await this.store.list('enrolled')) await this._attach(doc, false);
    for (const k of this.sims.keys()) { const st = await this.store.get('shadowstate', k); if (st && (st.open || st.pending)) {   // a restart loses in-memory positions: record them as abandoned, excluded from statistics
      await this.store.put('shadow', `${k}/${this.now()}`, { abandoned: true, strategy: st.strategy, pair: st.pair, tfKey: st.tfKey, t0: st.t0 || this.now(), t1: this.now(), pnlGbp: 0, r: 0, reason: 'RESTART_ABANDONED' }); await this.store.del('shadowstate', k); } }
    const ss = await this.store.get('state', 'spreadStats'); if (ss) this.spreadStats = ss;
    for (const p of new Set([...Object.keys(PAIRS)])) await this._warm(p); this.ready = true; return this;
  }
  async _warm(pair) { if (this.buf[pair]) return; const S = await this.store.loadSeries(pair, this.baseMinutes, 0, 9e15); const b = (this.buf[pair] = Object.fromEntries(FIELDS.map((f) => [f, []])));
    if (S) { const from = Math.max(0, S.n - this.maxBars); for (let i = from; i < S.n; i++) for (const f of FIELDS) b[f].push(S[f][i]); } }
  async enroll({ strategy, pair, tfKey, params, role = 'SHADOW', baseMinutes }) {
    const s = R.byId(strategy); if (!s) throw new Error('unknown strategy'); if (!PAIRS[pair]) throw new Error('unknown pair'); if (baseMinutes && baseMinutes !== this.baseMinutes) throw new Error(`this strategy's evidence used a ${baseMinutes}m base; the shadow runner runs a ${this.baseMinutes}m base (set RESEARCH_SHADOW_BASE)`);
    if (!(s.tfs || [[0]]).some((c) => c[0] === 0 || (c[0] >= this.baseMinutes && c[0] % this.baseMinutes === 0))) throw new Error(`${strategy} needs a ${(s.tfs || []).map((c) => c[0]).join('/')}m base series but the shadow runner uses ${this.baseMinutes}m (set RESEARCH_SHADOW_BASE)`);
    const doc = { strategy, pair, tfKey, params: params || s.defaults, enrolledAt: new Date().toISOString(), role }; await this.store.put('enrolled', cfgKey(doc), doc);
    const st = await this.store.get('status', cfgKey(doc)) || { history: [], stage: 'RESEARCH' }; Object.assign(st, { strategy, pair, tfKey, role, enrolledAt: doc.enrolledAt, params: doc.params }); await this.store.put('status', cfgKey(doc), st);
    await this._attach(doc, true); await this._warm(pair); return doc;
  }
  async unenroll(key) { this.sims.delete(key); await this.store.del('enrolled', key); }
  async _attach(doc, fresh) {
    const strat = R.byId(doc.strategy); if (!strat) return; const k = cfgKey(doc);
    const sim = new Sim(this.simCfg, { pair: doc.pair, baseMs: this.baseMs, t: [], n: 0 }, { fx: { get: () => this.simCfg.gbpusdFallback, fallback: true }, calendar: this.calendar, ex: doc.params.exit, filters: doc.params.filters,
      onSkip: (why, ts) => this._rej(k, doc, why, ts) });
    sim.onDecision = (sig, i) => { if (this.onSignal) this.onSignal({ key: k, strategy: doc.strategy, pair: doc.pair, tfKey: doc.tfKey, dir: sig.dir, stopPips: sig.stopPips, tpPips: sig.tpPips, barIndex: i, at: this.now() }); };
    this.sims.set(k, { doc, strat, sim, persisted: 0 });
  }
  async _rej(k, doc, reason, ts) { await this.store.put('rej', `${String(ts).padStart(15, '0')}-${Math.random().toString(36).slice(2, 6)}`, { ts, key: k, strategy: doc.strategy, pair: doc.pair, tfKey: doc.tfKey, reason }); if (++this.rejCount % 50 === 0) await this.store.prune('rej', 3000); }

  onQuote(pair, bid, ask, at = this.now()) {
    if (!PAIRS[pair] || !(bid > 0) || !(ask >= bid)) return; this.lastQuote[pair] = at; this.lastSpread[pair] = (ask - bid) / PAIRS[pair].pip;
    const bucket = Math.floor(at / this.baseMs) * this.baseMs, c = this.cur[pair];
    if (c && bucket < c.t) return;
    if (c && bucket > c.t) { this._queue(pair, c); this.cur[pair] = null; }
    const x = this.cur[pair];
    if (!x) this.cur[pair] = { t: bucket, bo: bid, bh: bid, bl: bid, bc: bid, ao: ask, ah: ask, al: ask, ac: ask };
    else { if (bid > x.bh) x.bh = bid; if (bid < x.bl) x.bl = bid; x.bc = bid; if (ask > x.ah) x.ah = ask; if (ask < x.al) x.al = ask; x.ac = ask; }
  }
  // finalise bars whose interval has passed even if no new quote arrived (call from a timer)
  flush(at = this.now()) { for (const [pair, c] of Object.entries(this.cur)) if (c && at >= c.t + this.baseMs) { this._queue(pair, c); this.cur[pair] = null; } return this.drain(); }
  _queue(pair, bar) { (this.q ||= []).push([pair, bar]); }
  async drain() { const q = this.q || []; this.q = []; for (const [pair, bar] of q) await this._onBar(pair, bar); return q.length; }
  async _onBar(pair, bar) {
    await this._warm(pair); const b = this.buf[pair]; for (const f of FIELDS) b[f].push(bar[f]); this.barsSeen++;
    const ss = ((this.spreadStats[pair] ||= {})[sessionOf(bar.t)] ||= { n: 0, mean: 0 }), sp = (bar.ac - bar.bc) / PAIRS[pair].pip; ss.mean = (ss.mean * ss.n + sp) / (ss.n + 1); ss.n++;
    if (this.persistBars) { (this.pendingCandles[pair] ||= []).push({ ts: bar.t, bo: bar.bo, bh: bar.bh, bl: bar.bl, bc: bar.bc, ao: bar.ao, ah: bar.ah, al: bar.al, ac: bar.ac, flags: 0 }); }
    if (b.t.length > this.maxBars + 500) { for (const f of FIELDS) b[f].splice(0, 500); for (const s of this.sims.values()) if (s.doc.pair === pair) s.sim.shift(500); }
    const S = this._series(pair), universe = {}; for (const p of Object.keys(PAIRS)) if (this.buf[p] && this.buf[p].t.length) universe[p] = p === pair ? S : this._series(p);
    const ctx = new Ctx(S, { universe }), regimes = computeRegimes(ctx, this.calendar), n = S.n; this.regime[pair] = REGIMES[regimes[n - 1]] || 'UNKNOWN';
    const stale = this.now() - (this.lastQuote[pair] || 0) > this.staleMs;
    for (const s of this.sims.values()) { if (s.doc.pair !== pair) continue; const p = s.doc.params;
      s.sim.regimes = regimes; s.sim.fx = makeFx(S, pair === 'GBPUSD' ? null : universe.GBPUSD || null, this.simCfg.gbpusdFallback);
      let sig = null; try { const g = s.strat.generate(ctx, p, n - 1); if (g.dir[n - 1]) sig = { dir: g.dir[n - 1], stopPips: g.stopPips[n - 1], tpPips: g.tpPips[n - 1], atrPips: g.atrPips[n - 1] }; } catch (e) { this.log.error('[shadow] ' + s.strat.id + ': ' + e.message); }
      if (sig && stale) { await this._rej(cfgKey(s.doc), s.doc, 'STALE_MARKET_DATA', bar.t); sig = null; }
      s.sim.step(S, n - 1, sig);
      while (s.persisted < s.sim.trades.length) { const t = s.sim.trades[s.persisted++]; await this.store.put('shadow', `${cfgKey(s.doc)}/${String(Math.round(t.t1)).padStart(15, '0')}`, { ...t, strategy: s.doc.strategy, pair, tfKey: s.doc.tfKey, provenance: 'SHADOW_FORWARD', costModel: 'OBSERVED_BID_ASK' }); }
      const live = s.sim.pos || s.sim.pending; if (live) await this.store.put('shadowstate', cfgKey(s.doc), { strategy: s.doc.strategy, pair, tfKey: s.doc.tfKey, t0: (s.sim.pos && s.sim.pos.t0) || bar.t, open: !!s.sim.pos, pending: !!s.sim.pending }); else await this.store.del('shadowstate', cfgKey(s.doc)); }
    if (this.barsSeen % 12 === 0) await this.persist();
  }
  _series(pair) { const b = this.buf[pair], o = { pair, baseMinutes: this.baseMinutes, provenance: 'LIVE_STREAM', flags: new Uint8Array(b.t.length) }; for (const f of FIELDS) o[f] = Float64Array.from(b[f]); return new Series(o); }
  async persist() { await this.store.put('state', 'spreadStats', this.spreadStats); for (const [pair, rows] of Object.entries(this.pendingCandles)) if (rows.length) { await this.store.upsertCandles(pair, this.baseMinutes, rows, 'LIVE_STREAM'); this.pendingCandles[pair] = []; } }
  status() {
    const now = this.now(), pairs = {}; for (const p of Object.keys(PAIRS)) pairs[p] = { bars: this.buf[p] ? this.buf[p].t.length : 0, lastQuoteAt: this.lastQuote[p] || null, stale: this.lastQuote[p] ? now - this.lastQuote[p] > this.staleMs : null, spreadPips: this.lastSpread[p] ?? null, regime: this.regime[p] || 'UNKNOWN' };
    return { baseMinutes: this.baseMinutes, ready: this.ready, barsSeen: this.barsSeen, pairs, sims: [...this.sims.entries()].map(([k, s]) => ({ key: k, trades: s.sim.trades.length, open: s.sim.pos ? { dir: s.sim.pos.dir, entry: s.sim.pos.entry, stop: s.sim.pos.stop, tp: s.sim.pos.tp } : null, pending: !!s.sim.pending, skips: s.sim.skips })) };
  }
}
module.exports = { ShadowRunner, FWD_CFG, cfgKey };
