'use strict';
// bootCopyTrading({ igExec, env }) -> { engine, router, timer, why }.  Off unless COPY_TRADING_ENABLED=true AND the ig-exec engine is running. Never trades on its own: it also needs
// the dashboard "Enable" switch, approved traders, a healthy feed and the usual ig-exec arming/kill state.
const { CopyEngine } = require('./src/engine');
const makeRoutes = require('./src/routes');
const { createEtoroProvider } = require('./src/providers/etoro');
const { pipValueGbp } = require('../research/src/candles');
const { Calendar } = require('../research/src/calendar');

function bootCopyTrading({ igExec, env = process.env, logger = console } = {}) {
  if (!igExec || !igExec.engine) throw new Error('ig-exec is not running (set IG_EXEC_ENABLED=true); copy trading executes only through it');
  const providers = {}, exec = igExec.engine;
  if (env.ETORO_API_KEY && env.ETORO_USER_KEY) {
    let map; try { map = JSON.parse(env.ETORO_INSTRUMENT_MAP || '{}'); } catch { throw new Error('ETORO_INSTRUMENT_MAP must be JSON like {"<instrumentId>":"EUR/USD"}'); }
    providers.etoro = createEtoroProvider({ apiKey: env.ETORO_API_KEY, userKey: env.ETORO_USER_KEY, instrumentMap: map });
  }
  let gbp = { at: 0, v: null };
  const gbpusd = async () => { if (gbp.v && Date.now() - gbp.at < 60000) return gbp.v; const m = await exec.ig.market('CS.D.GBPUSD.CFD.IP'); const v = (m.snapshot.bid + m.snapshot.offer) / 2; if (!(v > 0)) throw new Error('no GBPUSD'); gbp = { at: Date.now(), v }; return v; };
  const pipValueFn = async (pair, price) => pipValueGbp(pair.replace('/', ''), price, await gbpusd());
  const engine = new CopyEngine({ exec, providers, calendar: new Calendar(), pipValueFn, logger });
  const nTraders = () => Math.max(1, engine.traders.length), minGap = providers.etoro ? providers.etoro.minPollGapMs(nTraders()) : 0;
  const every = Math.max(Number(env.COPY_POLL_SECONDS) * 1000 || 10000, minGap);
  const handle = { engine, router: makeRoutes(engine, { env }), timer: null, ready: false, pollMs: every };
  engine.init().then(() => { handle.timer = setInterval(() => engine.tick().catch((e) => logger.error('[copy] tick: ' + e.message)), every); handle.ready = true; logger.log(`[copy] ready; polling every ${every}ms; enabled=${engine.st.enabled}; providers=${Object.keys(providers).join(',') || 'none'}`); })
    .catch((e) => logger.error('[copy] init failed: ' + e.message));
  return handle;
}
module.exports = { bootCopyTrading };
