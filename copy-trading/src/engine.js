'use strict';
const { SnapshotDiffer, validateOpen } = require('./signals');
const { sizeForRisk } = require('./sizing');
const { DEFAULT_COPY_RISK, checkPortfolio } = require('./risk');
const { confidence, ConsensusTracker } = require('./filter');
const { evaluateAll } = require('./monitor');

// Absolute ceilings the dashboard/API can never raise a limit above (DEMO account, but still: limits must not be one tap away from meaningless).
const HARD_CAPS = { maxRiskPerTradeGbp: 100, maxDailyLossGbp: 500, maxSimultaneous: 5, maxOpenRiskGbp: 500, maxDrawdownPct: 10, maxSignalAgeSec: 600, maxSpreadPips: 5, maxEntryDeviationPips: 10 };
const pipOf = (pair) => (pair.includes('JPY') ? 0.01 : 0.0001);
const ORDER = { CLOSE: 0, PARTIAL_CLOSE: 1, MODIFY: 2, OPEN: 3 };
const EMPTY = () => ({ enabled: false, snapshots: {}, links: {}, seen: {}, rejections: [], trades: [], pnlSeries: [], consensus: [], health: {}, traderStatus: {}, cfg: {}, events: [] });

class CopyEngine {
  constructor({ exec, providers = {}, traders = [], calendar = null, pipValueFn, atrFn = null, epicMap = null, now = () => Date.now(), logger = console } = {}) {
    if (!exec) throw new Error('CopyEngine needs the ig-exec ExecutionEngine'); if (typeof pipValueFn !== 'function') throw new Error('pipValueFn is required (GBP per pip per 1.0 size)');
    Object.assign(this, { exec, store: exec.store, providers, calendar, pipValueFn, atrFn, now, log: logger }); this.traders = traders;
    this.epicFor = epicMap ? (pair) => epicMap[pair] : (pair) => `CS.D.${pair.replace('/', '')}.CFD.IP`; this.st = EMPTY(); this.differ = new SnapshotDiffer(); this.consensus = new ConsensusTracker(); this._busy = false;
  }

  // ---------- persistence ----------
  async init() {
    const s = await this.store.getState('copy:state'); if (s) this.st = { ...EMPTY(), ...s };
    this.differ = new SnapshotDiffer(this.st.snapshots); this.consensus = new ConsensusTracker(this.st.consensus);
    const t = await this.store.getState('copy:traders'); if (t && t.length) this.traders = t;
    return this;
  }
  async _save() { this.st.snapshots = this.differ.export(); this.st.consensus = this.consensus.export();
    for (const [k, n] of [['rejections', 300], ['trades', 1000], ['pnlSeries', 5000], ['events', 300]]) if (this.st[k].length > n) this.st[k] = this.st[k].slice(-n);
    const keys = Object.keys(this.st.seen); if (keys.length > 3000) for (const k of keys.sort((a, b) => this.st.seen[a] - this.st.seen[b]).slice(0, keys.length - 3000)) delete this.st.seen[k];
    await this.store.setState('copy:state', this.st); }
  cfg() { return { ...DEFAULT_COPY_RISK, ...this.st.cfg }; }
  async setTraders(list) { this.traders = list; await this.store.setState('copy:traders', list); }
  trader(provider, id) { return this.traders.find((t) => t.provider === provider && String(t.id) === String(id)); }
  traderStatus(t) { return this.st.traderStatus[`${t.provider}:${t.id}`]?.status || t.status || 'APPROVED'; }

  // ---------- admin controls ----------
  async setEnabled(on) { this.st.enabled = !!on; await this.store.audit('COPY_ENABLED', { on: !!on }); await this._save(); return { enabled: this.st.enabled }; }
  async setMode(mode) { if (!['DIRECT', 'CONSENSUS'].includes(mode)) throw new Error('mode must be DIRECT or CONSENSUS'); return this.setRisk({ mode }); }
  async setRisk(patch) {
    const next = { ...this.cfg(), ...patch }; for (const [k, cap] of Object.entries(HARD_CAPS)) if (next[k] > cap) throw new Error(`${k} cannot exceed ${cap}`);
    for (const k of ['maxRiskPerTradeGbp', 'maxDailyLossGbp', 'maxSimultaneous', 'maxOpenRiskGbp', 'equityGbp', 'maxDrawdownPct']) if (!(next[k] > 0)) throw new Error(`${k} must be positive`);
    if (next.maxRiskPerTradeGbp > next.maxOpenRiskGbp) throw new Error('maxRiskPerTradeGbp cannot exceed maxOpenRiskGbp');
    this.st.cfg = next; await this.store.audit('COPY_RISK_SET', patch); await this._save(); return this.cfg();
  }
  async setTraderStatus(provider, id, status, reason = 'manual') {
    const k = `${provider}:${id}`; this.st.traderStatus[k] = { status, reason, at: this.now() }; await this.store.audit('COPY_TRADER_STATUS', { k, status, reason }); await this._save(); return this.st.traderStatus[k];
  }
  // Applies a risk profile to the shared ig-exec engine so it can hold several copied positions. This changes limits for ALL ig-exec trading (including the v2000 paper-signal bridge).
  async applyExecRiskProfile({ maxSizePerTrade = 1 } = {}) {
    const c = this.cfg(), prof = { maxOpenPositions: c.maxSimultaneous, maxPerEpic: 1, maxSizePerTrade, maxTotalSize: maxSizePerTrade * c.maxSimultaneous, maxOrdersPerDay: 20, maxOrdersPerHour: 10,
      maxHoldMinutes: 0, cooldownMinutes: 0, maxDailyLossGbp: c.maxDailyLossGbp, minRewardRisk: c.minRewardRisk, minStopPips: 5, maxStopPips: 100, requireBrokerStop: true };
    const cur = (await this.store.getState('risk')) || {}; await this.store.setState('risk', { ...cur, ...prof }); await this.store.audit('COPY_EXEC_RISK_PROFILE', prof); return prof;
  }

  // ---------- event recording ----------
  _record(kind, ev, extra = {}) { this.st.events.push({ at: this.now(), kind, type: ev.type, traderId: ev.traderId, provider: ev.provider, pair: ev.pair, direction: ev.direction, key: ev.key, ...extra }); }
  _reject(ev, reasons, extra = {}) {
    const r = { at: this.now(), type: ev.type, provider: ev.provider, traderId: ev.traderId, pair: ev.pair, direction: ev.direction, key: ev.key, reasons: [].concat(reasons), ...extra };
    this.st.rejections.push(r); this.store.audit('COPY_REJECTED', r).catch(() => {}); return { ok: false, reasons: r.reasons, ...extra };
  }

  // ---------- provider health ----------
  _health(provider) { return (this.st.health[provider] ||= { failures: 0, lastOk: null, lastError: null, polls: 0, ok: 0 }); }
  providerHealthy(provider) { const h = this._health(provider), c = this.cfg(); return h.failures < c.maxPollFailures && h.lastOk != null && this.now() - h.lastOk <= c.providerStaleSec * 1000; }

  // ---------- main loop ----------
  async tick() {
    if (this._busy) return { skipped: 'BUSY' }; this._busy = true;
    try {
      await this._reconcileLinks();
      for (const t of this.traders) {
        const prov = this.providers[t.provider]; if (!prov || prov.mode !== 'poll') continue;
        const h = this._health(t.provider); h.polls++;
        let positions; try { positions = await prov.fetchPositions(t.username || t.id); h.failures = 0; h.lastOk = this.now(); h.ok++; h.lastError = null; }
        catch (e) { h.failures++; h.lastError = String(e.message).slice(0, 160); this._record('POLL_FAILED', { type: 'POLL', provider: t.provider, traderId: t.id }, { error: h.lastError }); continue; }
        const d = this.differ.diff(t.provider, t.id, positions, this.now());
        if (d.baseline) { this._record('BASELINE', { type: 'BASELINE', provider: t.provider, traderId: t.id }, { existingPositionsIgnored: d.ignored }); continue; }
        for (const ev of d.events.sort((a, b) => ORDER[a.type] - ORDER[b.type])) await this.ingest(ev, { save: false });
      }
      await this._evaluateConsensus(); await this._monitor(); await this._save(); return { ok: true };
    } finally { this._busy = false; }
  }

  // Single entry point for events from polling AND webhooks.
  async ingest(ev, { save = true } = {}) {
    let r; try { r = ev.type === 'OPEN' ? await this._onOpen(ev) : ev.type === 'MODIFY' ? await this._onModify(ev) : ev.type === 'CLOSE' ? await this._onClose(ev) : await this._onPartial(ev); }
    catch (e) { this.log.error('[copy] ' + e.message); r = this._reject(ev, 'ERROR_' + String(e.message).slice(0, 80)); }
    if (save) await this._save(); return r;
  }

  async _onOpen(ev) {
    if (this.st.seen[ev.key]) return { ok: false, skipped: 'DUPLICATE_SIGNAL' };
    this.st.seen[ev.key] = this.now();                                               // a signal is evaluated ONCE: a rejected signal is never retried later at a worse price
    const t = this.trader(ev.provider, ev.traderId), why = [], c = this.cfg();
    if (!this.st.enabled) why.push('COPY_TRADING_DISABLED');
    if (!t) why.push('TRADER_NOT_APPROVED'); else if (this.traderStatus(t) !== 'APPROVED') why.push('TRADER_' + this.traderStatus(t));
    if (this.providers[ev.provider]?.mode === 'poll' && !this.providerHealthy(ev.provider)) why.push('PROVIDER_UNHEALTHY');
    why.push(...validateOpen(ev, { now: this.now(), maxAgeMs: c.maxSignalAgeSec * 1000 }));
    if (why.length) return this._reject(ev, why);
    if (c.mode === 'CONSENSUS') { this.consensus.add(ev, t.group || t.id, t.score?.total ?? t.score ?? 0, this.now()); this._record('CONSENSUS_PENDING', ev); return { ok: true, pending: true }; }
    return this._execute(ev, t);
  }

  async _evaluateConsensus() {
    const c = this.cfg(), win = c.consensusWindowSec * 1000, now = this.now(), done = new Set();
    for (const it of [...this.consensus.items]) {
      const k = `${it.pair}|${it.direction}`; if (done.has(k)) continue; const a = this.consensus.agreement(it.pair, it.direction, now, win);
      if (a.opposed > 0) { for (const m of a.members) this._reject(m.ev, 'CONSENSUS_CONFLICT'); this.consensus.items = this.consensus.items.filter((x) => x.pair !== it.pair); done.add(k); continue; }
      if (a.independent >= c.consensusMinIndependent && a.lead) {
        done.add(k); const lead = a.lead, t = this.trader(lead.ev.provider, lead.ev.traderId);
        this.consensus.items = this.consensus.items.filter((x) => !(x.pair === it.pair && x.direction === it.direction));
        await this._execute({ ...lead.ev, key: `consensus:${it.pair}:${it.direction}:${Math.floor(lead.at / win)}` }, t, { consensus: { independent: a.independent, traders: a.members.map((m) => m.traderId) } });
      }
    }
    for (const it of this.consensus.items.filter((x) => now - x.at > win)) this._reject(it.ev, 'NO_CONSENSUS_IN_WINDOW'); this.consensus.prune(now, win);
  }

  async _execute(ev, t, meta = {}) {
    const c = this.cfg(), now = this.now(), pair = ev.pair, epic = this.epicFor(pair), dir = ev.direction;
    let rules; try { rules = await this.exec.rules(epic); } catch { return this._reject(ev, 'BROKER_RULES_UNAVAILABLE'); }
    if (rules.status && rules.status !== 'TRADEABLE') return this._reject(ev, 'MARKET_NOT_TRADEABLE');
    const pip = pipOf(pair), quote = dir === 'BUY' ? rules.offer : rules.bid; if (!(quote > 0) || !(rules.offer >= rules.bid)) return this._reject(ev, 'NO_VALID_QUOTE');
    const spreadPips = (rules.offer - rules.bid) / pip, dev = dir === 'BUY' ? (quote - ev.openRate) / pip : (ev.openRate - quote) / pip;
    const stopPips = dir === 'BUY' ? (quote - ev.stopRate) / pip : (ev.stopRate - quote) / pip, tpPips = ev.tpRate ? (dir === 'BUY' ? (ev.tpRate - quote) / pip : (quote - ev.tpRate) / pip) : null;
    if (!(stopPips > 0)) return this._reject(ev, 'PRICE_ALREADY_BEYOND_STOP', { stopPips: +stopPips.toFixed(1) });
    if (stopPips < Math.max(rules.minDist || 0, 1)) return this._reject(ev, 'STOP_BELOW_BROKER_MIN_DISTANCE', { stopPips: +stopPips.toFixed(1), minDist: rules.minDist });
    if (tpPips != null && !(tpPips > 0)) return this._reject(ev, 'PRICE_ALREADY_BEYOND_TARGET');
    let pv; try { pv = await this.pipValueFn(pair, (rules.bid + rules.offer) / 2); } catch { return this._reject(ev, 'PIP_VALUE_UNAVAILABLE'); }
    const sz = sizeForRisk({ riskGbp: c.maxRiskPerTradeGbp, stopPips, spreadPips, slippagePips: c.slippageAllowancePips, pipValueGbpPerSize: pv, minSize: rules.minSize });
    const open = Object.values(this.st.links).map((l) => ({ pair: l.pair, direction: l.direction, riskGbp: l.riskGbp }));
    const dayStart = new Date(new Date(now).setUTCHours(0, 0, 0, 0)), daily = await this.store.realisedPnlSince(dayStart);
    const pf = checkPortfolio({ cfg: c, open, newRiskGbp: sz.ok ? sz.riskGbp : c.maxRiskPerTradeGbp, pair, direction: dir, dailyPnlGbp: daily, realisedPnlSeries: this.st.pnlSeries.map((x) => x.pnl) });
    const atr = this.atrFn ? await this.atrFn(pair).catch(() => null) : null;
    const conf = confidence({ trader: { score: t.score?.total ?? t.score ?? 0, pairStats: t.pairStats }, ev, spreadPips, deviationPips: dev, ageSec: (now - ev.openedAt) / 1000, stopPips, tpPips, atrPips: atr,
      newsEvent: this.calendar ? this.calendar.blackout(now) : null, cfg: c });
    // EVERY failing reason is reported (not just the first), so a rejection always explains itself fully.
    const reasons = [...(sz.ok ? [] : [sz.reason]), ...pf, ...conf.hard, ...(conf.score < c.minConfidence && !conf.hard.length ? [`CONFIDENCE_${conf.score}_BELOW_${c.minConfidence}`] : [])];
    const diag = { confidence: conf.score, parts: conf.parts, spreadPips: +spreadPips.toFixed(2), deviationPips: +dev.toFixed(2), stopPips: +stopPips.toFixed(1), tpPips: tpPips && +tpPips.toFixed(1), ...(sz.ok ? {} : { sizing: sz }) };
    if (reasons.length) return this._reject(ev, reasons, diag);
    const sig = { id: `copy:${ev.key}`, epic, pair, direction: dir, stopPips: +stopPips.toFixed(1), ...(tpPips ? { targetPips: +tpPips.toFixed(1) } : {}), size: sz.size, source: 'copy',
      context: { provider: ev.provider, traderId: ev.traderId, positionId: ev.positionId, sourceEntry: ev.openRate, sourceStop: ev.stopRate, sourceTp: ev.tpRate, sourceOpenedAt: ev.openedAt, receivedAt: ev.receivedAt, confidence: conf.score, riskGbp: sz.riskGbp, ...meta } };
    const t0 = this.now(), res = await this.exec.executeSignal(sig);
    if (!res.ok) return this._reject(ev, 'EXEC_' + (res.reason || 'FAILED'), diag);
    const pos = res.position || (await this.store.getPosition(res.dealId)) || {};
    this.st.links[ev.key] = { key: ev.key, dealId: res.dealId, provider: ev.provider, traderId: ev.traderId, positionId: ev.positionId, pair, direction: dir, riskGbp: sz.riskGbp, size: sz.size, openedAt: this.now(),
      source: { entry: ev.openRate, stop: ev.stopRate, tp: ev.tpRate, openedAt: ev.openedAt, sizePct: ev.sizePct }, quote, fill: pos.openLevel ?? null, confidence: conf.score, consensus: meta.consensus || null,
      latencyMs: { sourceToReceipt: ev.receivedAt - ev.openedAt, receiptToOrder: t0 - ev.receivedAt, orderToFill: this.now() - t0 }, spreadPips: +spreadPips.toFixed(2), deviationPips: +dev.toFixed(2),
      slippagePips: pos.openLevel != null ? +(((dir === 'BUY' ? pos.openLevel - quote : quote - pos.openLevel)) / pip).toFixed(2) : null };
    this._record('COPIED', ev, { dealId: res.dealId, size: sz.size }); await this.store.audit('COPY_OPENED', this.st.links[ev.key]); return { ok: true, dealId: res.dealId, size: sz.size, confidence: conf.score };
  }

  // Stop/limit changes. Our stop may only TIGHTEN; a source that removes its stop is ignored (we keep ours).
  async _onModify(ev) {
    const l = this.st.links[ev.key]; if (!l) return { ok: false, skipped: 'NO_COPY_POSITION' };
    const pos = await this.store.getPosition(l.dealId); if (!pos || pos.status !== 'OPEN') return { ok: false, skipped: 'NOT_OPEN' };
    if (!(ev.stopRate > 0) && !(ev.tpRate > 0)) { this._record('SOURCE_REMOVED_STOP_IGNORED', ev); return { ok: false, skipped: 'SOURCE_REMOVED_LEVELS_IGNORED' }; }
    const stopLevel = ev.stopRate > 0 ? ev.stopRate : pos.stopLevel;
    const r = await this.exec.modifyPosition(l.dealId, { stopLevel, limitLevel: ev.tpRate > 0 ? ev.tpRate : undefined, reason: 'SOURCE_MODIFIED' });
    if (r.ok) { this._record('MODIFIED', ev, { dealId: l.dealId, stopLevel, limitLevel: r.limitLevel }); return r; }
    this._record('MODIFY_NOT_APPLIED', ev, { dealId: l.dealId, reason: r.reason }); return r;
  }
  async _onPartial(ev) { if (!this.st.links[ev.key]) return { ok: false, skipped: 'NO_COPY_POSITION' };
    this._record('PARTIAL_CLOSE_NOT_COPIED', ev, { note: 'IG minimum deal size cannot be split; copy stays open under its own broker stop' }); return { ok: false, skipped: 'PARTIAL_CLOSE_NOT_COPIED' }; }
  async _onClose(ev) {
    const l = this.st.links[ev.key]; if (!l) return { ok: false, skipped: 'NO_COPY_POSITION' };
    const r = await this.exec.closePosition(l.dealId, 'SOURCE_CLOSED');
    if (r.ok || r.reason === 'NOT_OPEN') { await this._finalise(l, r.ok ? 'SOURCE_CLOSED' : 'CLOSED_AT_BROKER'); return { ok: true }; }
    this._record('CLOSE_FAILED', ev, { dealId: l.dealId, reason: r.reason }); return r;   // link kept: the next tick / reconcile retries via the source CLOSE or the broker stop
  }
  async closeCopy(dealId) {   // manual close from the dashboard
    const l = Object.values(this.st.links).find((x) => x.dealId === dealId); const r = await this.exec.closePosition(dealId, 'MANUAL');
    if (l && (r.ok || r.reason === 'NOT_OPEN')) await this._finalise(l, 'MANUAL'); await this._save(); return r;
  }
  async _finalise(l, reason) {
    const pos = await this.store.getPosition(l.dealId) || {}; const pnl = Number.isFinite(Number(pos.pnlGbp)) ? Number(pos.pnlGbp) : null;
    this.st.trades.push({ ...l, closedAt: this.now(), closeReason: pos.closeReason || reason, closeLevel: pos.closeLevel ?? null, pnlGbp: pnl, pnlEstimated: pos.pnlEstimated !== false });
    this.st.pnlSeries.push({ at: this.now(), pnl: pnl ?? 0, traderId: l.traderId }); delete this.st.links[l.key]; await this.store.audit('COPY_CLOSED', { key: l.key, dealId: l.dealId, reason, pnl });
  }
  // Positions closed at the broker (stop, limit, kill switch, manual on the IG platform) must release their link and be recorded.
  async _reconcileLinks() { for (const l of Object.values(this.st.links)) { const p = await this.store.getPosition(l.dealId); if (!p || p.status !== 'OPEN') await this._finalise(l, 'BROKER_EXIT'); } }

  async _monitor() { const res = evaluateAll({ trades: this.st.trades, traders: this.traders, status: this.st.traderStatus, cfg: this.cfg(), now: this.now() });
    for (const a of res.actions) if (a.action === 'SUSPEND') { const k = `${a.provider}:${a.id}`; if (this.st.traderStatus[k]?.status !== 'SUSPENDED') { this.st.traderStatus[k] = { status: 'SUSPENDED', reason: a.reasons.join(','), at: this.now(), auto: true }; await this.store.audit('COPY_TRADER_AUTO_SUSPENDED', a); } } }

  // ---------- reporting ----------
  async status() {
    const c = this.cfg(), now = this.now(), dayStart = new Date(new Date(now).setUTCHours(0, 0, 0, 0)); let eq = c.equityGbp, peak = eq; const curve = [{ at: null, equity: eq }];
    for (const x of this.st.pnlSeries) { eq += x.pnl; peak = Math.max(peak, eq); curve.push({ at: x.at, equity: +eq.toFixed(2), dd: +(((peak - eq) / peak) * 100).toFixed(2) }); }
    const per = {}; for (const t of this.st.trades) { const o = (per[`${t.provider}:${t.traderId}`] ||= { n: 0, net: 0, wins: 0, gw: 0, gl: 0 }); const p = t.pnlGbp || 0; o.n++; o.net += p; if (p > 0) { o.wins++; o.gw += p; } else o.gl -= p; }
    for (const o of Object.values(per)) { o.net = +o.net.toFixed(2); o.winRate = o.n ? o.wins / o.n : 0; o.pf = o.gl > 0 ? +(o.gw / o.gl).toFixed(2) : null; }
    return { enabled: this.st.enabled, mode: c.mode, armed: this.exec.armed, killed: this.exec.killed, degraded: this.exec.degraded, risk: c, hardCaps: HARD_CAPS,
      providers: Object.fromEntries(Object.keys(this.providers).map((k) => [k, { ...this._health(k), healthy: this.providerHealthy(k) }])),
      traders: this.traders.map((t) => ({ provider: t.provider, id: t.id, group: t.group, score: t.score?.total ?? t.score ?? null, status: this.traderStatus(t), statusInfo: this.st.traderStatus[`${t.provider}:${t.id}`] || null, stats: t.stats && { n: t.stats.n, pf: t.stats.pf, maxDDPct: t.stats.maxDDPct }, copied: per[`${t.provider}:${t.id}`] || null })),
      open: Object.values(this.st.links), realisedToday: await this.store.realisedPnlSince(dayStart), equityRealised: +eq.toFixed(2), drawdownPct: +(((peak - eq) / peak) * 100).toFixed(2), curve: curve.slice(-300),
      recentTrades: this.st.trades.slice(-30).reverse(), rejections: this.st.rejections.slice(-50).reverse(), events: this.st.events.slice(-50).reverse(), pendingConsensus: this.consensus.items.length, note: 'Equity/drawdown are REALISED copy P&L from the configured starting equity; IG account balance is not read by this module.' };
  }
}
module.exports = { CopyEngine, HARD_CAPS, pipOf };
