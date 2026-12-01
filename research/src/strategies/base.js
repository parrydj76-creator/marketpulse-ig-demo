'use strict';
const { PAIRS } = require('../candles');
const { deepMerge } = require('../util');
// Exit + filter knobs shared by every strategy. All independently configurable per strategy (entry, exit, SL, TP, trailing, timeframe, spread, session).
const EXIT_DEFAULTS = { stopMode: 'fixed', stopPips: 12, stopAtr: 1.5, tpMode: 'rr', rr: 1.5, tpPips: 18, trail: { mode: 'none', pips: 12, atr: 2 }, breakEvenR: 0, maxHoldMinutes: 0 };
const FILTER_DEFAULTS = { sessions: null, maxSpreadPips: 2, regimes: null, blackout: true };
const EXIT_SPACE = {
  'exit.stopMode': { type: 'cat', values: ['fixed', 'atr'] }, 'exit.stopPips': { type: 'cat', values: [8, 12, 16, 20, 30] }, 'exit.stopAtr': { type: 'cat', values: [1, 1.5, 2, 3] },
  'exit.rr': { type: 'cat', values: [1, 1.5, 2, 3] }, 'exit.trail.mode': { type: 'cat', values: ['none', 'atr'] }, 'exit.trail.atr': { type: 'cat', values: [1.5, 2.5] }, 'exit.breakEvenR': { type: 'cat', values: [0, 0.8, 1] },
};
const MIN_STOP = 2;                              // IG minNormalStopOrLimitDistance observed on DEMO (points = pips)

function define(def) {
  const strat = {
    ...def, defaults: deepMerge({ exit: EXIT_DEFAULTS, filters: FILTER_DEFAULTS }, def.defaults || {}),
    space: def.noExitSpace ? { ...(def.space || {}) } : { ...(def.space || {}), ...EXIT_SPACE },
    // generate(ctx, params, from) -> per-base-bar signal arrays. Decisions are taken ONLY on the close of a decision-timeframe candle, using data <= that bar.
    generate(ctx, p, from = 0) {
      const S = ctx.S, n = S.n, pip = PAIRS[S.pair].pip;
      const dir = new Int8Array(n), stop = new Float32Array(n), tp = new Float32Array(n), atrP = new Float32Array(n);
      const env = def.setup(ctx, p), T = env.T, atrArr = ctx.atr(T, 14), ex = p.exit;
      for (let i = Math.max(0, from); i < n; i++) {
        if (!T.newClose[i]) continue; const k = T.map[i]; if (k < 1) continue;
        const sg = env.onClose(k, i); if (!sg || !sg.dir) continue;
        const a = Number.isFinite(sg.atrPips) ? sg.atrPips : atrArr[k] / pip;
        let sp = ex.stopMode === 'atr' ? ex.stopAtr * a : ex.stopMode === 'signal' && Number.isFinite(sg.stopPips) ? sg.stopPips : ex.stopPips;
        if (!Number.isFinite(sp)) continue;
        sp = Math.max(MIN_STOP, sp);
        let tpp = ex.tpMode === 'rr' ? ex.rr * sp : ex.tpMode === 'fixed' ? ex.tpPips : ex.tpMode === 'signal' ? (Number.isFinite(sg.tpPips) && sg.tpPips > 0 ? sg.tpPips : ex.rr * sp) : 0;
        if (tpp > 0) tpp = Math.max(MIN_STOP, tpp);
        dir[i] = sg.dir; stop[i] = sp; tp[i] = tpp; atrP[i] = Number.isFinite(a) ? a : 0;
      }
      return { dir, stopPips: stop, tpPips: tp, atrPips: atrP };
    },
  };
  return strat;
}
const upperBound = (arr, x) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= x) lo = m + 1; else hi = m; } return lo; };
module.exports = { define, EXIT_DEFAULTS, FILTER_DEFAULTS, MIN_STOP, upperBound };
