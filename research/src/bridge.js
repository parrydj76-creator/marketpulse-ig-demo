'use strict';
const { PAIRS } = require('./candles');
// The ONLY path from research to broker execution. Off unless RESEARCH_EXEC_ENABLED=true; then it forwards a signal only if ALL hold:
//  - the strategy variant is exactly the one named in RESEARCH_EXEC_STRATEGY, - its stage is VALIDATED (manually approved after 90 forward days), - its role is CHAMPION,
//  - its data provenance is not synthetic, - market data is fresh. The ig-exec engine then applies its own risk limits, DEMO-only guard and kill switch as usual.
function createBridge({ store, engine, env = process.env, shadow = null, logger = console, now = () => Date.now(), staleMs = 60000 }) {
  async function forward(ev) {
    const why = (r) => ({ forwarded: false, reason: r });
    try {
      if (env.RESEARCH_EXEC_ENABLED !== 'true') return why('RESEARCH_EXEC_DISABLED'); if (!engine) return why('NO_EXEC_ENGINE');
      if (env.RESEARCH_EXEC_STRATEGY !== ev.key) return why('NOT_THE_CONFIGURED_STRATEGY');
      const st = await store.get('status', ev.key); if (!st) return why('NO_STATUS'); if (st.stage !== 'VALIDATED') return why(`STAGE_${st.stage}_NOT_VALIDATED`); if (st.role !== 'CHAMPION') return why('NOT_CHAMPION');
      if (/SYNTHETIC/.test(st.provenance || '')) return why('SYNTHETIC_DATA'); if ((st.flags || []).length) return why('OPEN_MONITOR_FLAGS');
      const lq = shadow && shadow.lastQuote[ev.pair]; if (!lq || now() - lq > staleMs) return why('STALE_MARKET_DATA');
      const size = Number(env.IG_EXEC_SIZE); if (!(size > 0)) return why('IG_EXEC_SIZE_NOT_SET');
      const r = await engine.executeSignal({ id: `${ev.strategy}:${ev.pair}:${ev.tfKey}:${ev.barIndex}:${Math.floor(ev.at / 60000)}`, epic: PAIRS[ev.pair].epic, direction: ev.dir > 0 ? 'BUY' : 'SELL', stopPips: ev.stopPips, targetPips: ev.tpPips || undefined, size, source: 'research', context: { strategy: ev.strategy, tfKey: ev.tfKey } });
      await store.put('audit', new Date().toISOString() + '-bridge', { event: 'BRIDGE_FORWARDED', key: ev.key, ok: r.ok, reason: r.reason }); return { forwarded: true, result: r };
    } catch (e) { logger.error('[bridge] ' + e.message); return why('ERROR_' + e.message); }
  }
  return { forward };
}
module.exports = { createBridge };
