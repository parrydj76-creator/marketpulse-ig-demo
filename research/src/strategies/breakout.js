'use strict';
const { define } = require('./base');
const I = require('../indicators');
const baseT = (ctx) => ctx.tf(ctx.S.baseMinutes);
const from = (sig, stp, tpp) => (k, i) => (sig[i] ? { dir: sig[i], stopPips: stp ? stp[i] : undefined, tpPips: tpp ? tpp[i] : undefined } : null);

// 3. London opening-range breakout: first close beyond the 07:00-08:00 UTC range, once per day, stop at the far side of the range.
const orb = define({ id: 'london_orb', name: 'London opening range breakout', family: 'session', tfs: [[0]],
  defaults: { startHour: 7, rangeMinutes: 60, endHour: 11, bufferPips: 1, maxRangePips: 30, exit: { stopMode: 'signal', rr: 1.5 } },
  space: { rangeMinutes: { type: 'cat', values: [30, 60, 90] }, bufferPips: { type: 'cat', values: [0, 1, 2] }, endHour: { type: 'cat', values: [10, 11, 13] }, maxRangePips: { type: 'cat', values: [20, 30, 40] } },
  setup(ctx, p) { const S = ctx.S, m = S.mid, n = S.n, pip = ctx.pip, T = baseT(ctx), sig = new Int8Array(n), stp = new Float32Array(n); let day = -1, hi = -Infinity, lo = Infinity, fired = false;
    const rs = p.startHour * 60, re = rs + p.rangeMinutes, te = p.endHour * 60;
    for (let i = 0; i < n; i++) { const dk = Math.floor(S.t[i] / 86400000), d = new Date(S.t[i]), mod = d.getUTCHours() * 60 + d.getUTCMinutes();
      if (dk !== day) { day = dk; hi = -Infinity; lo = Infinity; fired = false; }
      if (mod >= rs && mod < re) { if (m.h[i] > hi) hi = m.h[i]; if (m.l[i] < lo) lo = m.l[i]; continue; }
      if (mod >= re && mod < te && !fired && hi > lo && (hi - lo) / pip <= p.maxRangePips) { const buf = p.bufferPips * pip;
        if (m.c[i] > hi + buf) { sig[i] = 1; fired = true; stp[i] = (m.c[i] - lo) / pip + p.bufferPips; } else if (m.c[i] < lo - buf) { sig[i] = -1; fired = true; stp[i] = (hi - m.c[i]) / pip + p.bufferPips; } } }
    return { T, onClose: from(sig, stp) }; } });

// 4. London / New York session momentum: after the open, trade the direction of the opening move if it is large relative to ATR.
const sessMom = define({ id: 'session_momentum', name: 'London & NY session momentum', family: 'session', tfs: [[0]],
  defaults: { starts: [7, 13], measureMinutes: 30, minMoveAtr: 1.0, adxMin: 0 },
  space: { measureMinutes: { type: 'cat', values: [15, 30, 60] }, minMoveAtr: { type: 'cat', values: [0.6, 1, 1.5, 2] }, starts: { type: 'cat', values: [[7], [13], [7, 13]] } },
  setup(ctx, p) { const S = ctx.S, m = S.mid, n = S.n, pip = ctx.pip, T = baseT(ctx), atr = ctx.atr(T, 14), sig = new Int8Array(n), w = Math.max(1, Math.round(p.measureMinutes / S.baseMinutes));
    for (let i = w; i < n; i++) { const d = new Date(S.t[i]), mod = d.getUTCHours() * 60 + d.getUTCMinutes(); const closeMod = (mod + S.baseMinutes) % 1440;
      for (const h of p.starts) { if (closeMod === (h * 60 + p.measureMinutes) % 1440 && S.t[i] - S.t[i - w] <= (w + 1) * S.baseMs) { const mv = m.c[i] - m.c[i - w], a = atr[i]; if (a > 0 && Math.abs(mv) >= p.minMoveAtr * a * Math.sqrt(w)) sig[i] = mv > 0 ? 1 : -1; } } }
    return { T, onClose: from(sig) }; } });

// 8. Support/resistance breakout and retest: pivot levels, ATR-confirmed break, then a rejection candle on the retest.
const srbr = define({ id: 'sr_breakout_retest', name: 'S/R breakout and retest', family: 'structure', tfs: [[30], [60]],
  defaults: { tf: 30, pivotK: 4, breakAtr: 0.3, tolAtr: 0.3, retestBars: 12, exit: { stopMode: 'signal', rr: 1.5 } },
  space: { pivotK: { type: 'int', min: 3, max: 6, step: 1 }, breakAtr: { type: 'cat', values: [0.2, 0.3, 0.5] }, tolAtr: { type: 'cat', values: [0.2, 0.3, 0.5] }, retestBars: { type: 'int', min: 6, max: 24, step: 6 } },
  setup(ctx, p) { const T = ctx.tf(p.tf), pv = ctx.piv(T, p.pivotK), atr = ctx.atr(T, 14), n = T.n, pip = ctx.pip, sig = new Int8Array(n), stp = new Float32Array(n);
    let res = [], sup = [], pend = [];
    for (let k = 1; k < n; k++) {
      if (!Number.isNaN(pv.high[k])) res.push({ price: pv.high[k], at: k }); if (!Number.isNaN(pv.low[k])) sup.push({ price: pv.low[k], at: k });
      res = res.filter((x) => k - x.at < 400).slice(-25); sup = sup.filter((x) => k - x.at < 400).slice(-25); const a = atr[k]; if (!(a > 0)) continue;
      pend = pend.filter((q) => k <= q.expire && (q.dir === 1 ? T.c[k] > q.level - q.tol : T.c[k] < q.level + q.tol));
      for (let j = pend.length - 1; j >= 0; j--) { const q = pend[j];
        if (q.dir === 1 && T.l[k] <= q.level + q.tol && T.c[k] > q.level && k > q.armed) { sig[k] = 1; stp[k] = (T.c[k] - (q.level - 0.5 * a)) / pip; pend.splice(j, 1); break; }
        if (q.dir === -1 && T.h[k] >= q.level - q.tol && T.c[k] < q.level && k > q.armed) { sig[k] = -1; stp[k] = ((q.level + 0.5 * a) - T.c[k]) / pip; pend.splice(j, 1); break; } }
      for (let j = res.length - 1; j >= 0; j--) { const L = res[j]; if (T.c[k] > L.price + p.breakAtr * a && T.c[k - 1] <= L.price + p.breakAtr * a) { pend.push({ dir: 1, level: L.price, tol: p.tolAtr * a, expire: k + p.retestBars, armed: k }); res.splice(j, 1); } }
      for (let j = sup.length - 1; j >= 0; j--) { const L = sup[j]; if (T.c[k] < L.price - p.breakAtr * a && T.c[k - 1] >= L.price - p.breakAtr * a) { pend.push({ dir: -1, level: L.price, tol: p.tolAtr * a, expire: k + p.retestBars, armed: k }); sup.splice(j, 1); } }
    }
    return { T, onClose: (k) => (sig[k] ? { dir: sig[k], stopPips: stp[k] } : null) }; } });

// 9. ATR volatility breakout: first close outside EMA +/- mult*ATR while volatility is expanding.
const atrB = define({ id: 'atr_breakout', name: 'ATR volatility breakout', family: 'volatility', tfs: [[15], [30], [60]],
  defaults: { tf: 15, emaLen: 20, atrLen: 14, mult: 1.5 },
  space: { emaLen: { type: 'int', min: 10, max: 40, step: 5 }, atrLen: { type: 'int', min: 10, max: 20, step: 5 }, mult: { type: 'cat', values: [1, 1.5, 2, 2.5] } },
  setup(ctx, p) { const T = ctx.tf(p.tf), e = ctx.ema(T, p.emaLen), a = ctx.atr(T, p.atrLen);
    return { T, onClose: (k) => { if (k < 6) return null; const up = e[k] + p.mult * a[k], upP = e[k - 1] + p.mult * a[k - 1], dn = e[k] - p.mult * a[k], dnP = e[k - 1] - p.mult * a[k - 1];
      if (!(a[k] > a[k - 5])) return null; if (T.c[k] > up && T.c[k - 1] <= upP) return { dir: 1 }; if (T.c[k] < dn && T.c[k - 1] >= dnP) return { dir: -1 }; return null; } }; } });

// 10. Donchian channel breakout with an ADX trend-strength filter.
const donch = define({ id: 'donchian_breakout', name: 'Donchian channel breakout', family: 'breakout', tfs: [[30], [60], [240]],
  defaults: { tf: 60, len: 20, adxMin: 15 },
  space: { len: { type: 'int', min: 10, max: 55, step: 5 }, adxMin: { type: 'int', min: 0, max: 25, step: 5 } },
  setup(ctx, p) { const T = ctx.tf(p.tf), d = ctx.don(T, p.len, true), ad = ctx.adx(T, 14).adx;
    return { T, onClose: (k) => { if (!(ad[k] >= p.adxMin)) return null; if (T.c[k] > d.upper[k]) return { dir: 1 }; if (T.c[k] < d.lower[k]) return { dir: -1 }; return null; } }; } });

// 13. Volatility compression -> expansion: Bollinger bandwidth squeeze, then the first close outside the bands.
const squeeze = define({ id: 'vol_squeeze', name: 'Volatility compression and expansion', family: 'volatility', tfs: [[30], [60]],
  defaults: { tf: 30, bbLen: 20, bbK: 2, squeezePct: 0.2, minBars: 6, armBars: 10, window: 200 },
  space: { bbLen: { type: 'int', min: 14, max: 30, step: 4 }, bbK: { type: 'cat', values: [1.5, 2, 2.5] }, squeezePct: { type: 'cat', values: [0.1, 0.2, 0.3] }, minBars: { type: 'int', min: 3, max: 12, step: 3 } },
  setup(ctx, p) { const T = ctx.tf(p.tf), b = ctx.bb(T, p.bbLen, p.bbK), pr = ctx.pctRank(T, 'bbw' + p.bbLen + '.' + p.bbK, b.width, p.window), n = T.n, sig = new Int8Array(n); let run = 0, armed = 0;
    for (let k = 1; k < n; k++) {
      if (pr[k] < p.squeezePct) { run++; if (run >= p.minBars) armed = p.armBars; } else run = 0;
      if (armed > 0) { if (T.c[k] > b.upper[k]) { sig[k] = 1; armed = 0; } else if (T.c[k] < b.lower[k]) { sig[k] = -1; armed = 0; } else armed--; } }
    return { T, onClose: (k) => (sig[k] ? { dir: sig[k] } : null) }; } });
module.exports = [orb, sessMom, srbr, atrB, donch, squeeze];
