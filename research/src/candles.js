'use strict';
const MIN = 60000;
const CONTRACT = 100000;                                    // IG forex CFD: 1.0 size = 100,000 units (verified on DEMO: ~$10/pip)
const PAIRS = {
  EURUSD: { pip: 1e-4, base: 'EUR', quote: 'USD', epic: 'CS.D.EURUSD.CFD.IP' }, GBPUSD: { pip: 1e-4, base: 'GBP', quote: 'USD', epic: 'CS.D.GBPUSD.CFD.IP' },
  USDJPY: { pip: 0.01, base: 'USD', quote: 'JPY', epic: 'CS.D.USDJPY.CFD.IP' }, AUDUSD: { pip: 1e-4, base: 'AUD', quote: 'USD', epic: 'CS.D.AUDUSD.CFD.IP' },
  USDCAD: { pip: 1e-4, base: 'USD', quote: 'CAD', epic: 'CS.D.USDCAD.CFD.IP' }, USDCHF: { pip: 1e-4, base: 'USD', quote: 'CHF', epic: 'CS.D.USDCHF.CFD.IP' },
  NZDUSD: { pip: 1e-4, base: 'NZD', quote: 'USD', epic: 'CS.D.NZDUSD.CFD.IP' },
};
const pairOfEpic = (epic) => String(epic).split('.')[2];
// GBP value of one pip for 1.0 size. Reproduces IG's observed ~GBP 7.68 for EURUSD at GBPUSD 1.3125.
function pipValueGbp(pair, mid, gbpusd) { const P = PAIRS[pair]; const perPipQuote = CONTRACT * P.pip; return P.quote === 'USD' ? perPipQuote / gbpusd : perPipQuote / mid / gbpusd; }
function baseValueGbp(pair, mid, gbpusd) { const P = PAIRS[pair]; if (pair === 'GBPUSD') return 1; return P.base === 'USD' ? 1 / gbpusd : mid / gbpusd; }

// Session windows in UTC hours (documented simplification: no DST shift).
const SESSIONS = ['ASIA', 'LONDON', 'OVERLAP', 'NY', 'OFF'];
function sessionOf(ms) { const h = new Date(ms).getUTCHours(); return h < 7 ? 'ASIA' : h < 12 ? 'LONDON' : h < 16 ? 'OVERLAP' : h < 21 ? 'NY' : 'OFF'; }

class Series {
  // Struct-of-arrays bid/ask OHLC. t = candle OPEN time (ms). flags bit0 = spread modelled (not observed).
  constructor({ pair, baseMinutes, t, bo, bh, bl, bc, ao, ah, al, ac, flags, provenance = 'UNKNOWN' }) {
    Object.assign(this, { pair, baseMinutes, baseMs: baseMinutes * MIN, t, bo, bh, bl, bc, ao, ah, al, ac, provenance }); this.n = t.length; this.flags = flags || new Uint8Array(this.n); this._mid = null;
  }
  get mid() { if (!this._mid) { const n = this.n, f = () => new Float64Array(n); const o = f(), h = f(), l = f(), c = f(); for (let i = 0; i < n; i++) { o[i] = (this.bo[i] + this.ao[i]) / 2; h[i] = (this.bh[i] + this.ah[i]) / 2; l[i] = (this.bl[i] + this.al[i]) / 2; c[i] = (this.bc[i] + this.ac[i]) / 2; } this._mid = { o, h, l, c }; } return this._mid; }
  closeTime(i) { return this.t[i] + this.baseMs; }
  slice(a, b) { const s = (x) => x.subarray(a, b); return new Series({ pair: this.pair, baseMinutes: this.baseMinutes, t: s(this.t), bo: s(this.bo), bh: s(this.bh), bl: s(this.bl), bc: s(this.bc), ao: s(this.ao), ah: s(this.ah), al: s(this.al), ac: s(this.ac), flags: s(this.flags), provenance: this.provenance }); }
  lowerBound(ms) { let lo = 0, hi = this.n; while (lo < hi) { const m = (lo + hi) >> 1; if (this.t[m] < ms) lo = m + 1; else hi = m; } return lo; }
  spreadPips(i) { return (this.ac[i] - this.bc[i]) / PAIRS[this.pair].pip; }
}
function seriesFromRows(rows, baseMinutes, pair, provenance) {
  const r = [...rows].sort((a, b) => a.ts - b.ts).filter((x, i, arr) => !i || x.ts !== arr[i - 1].ts), n = r.length, F = () => new Float64Array(n);
  const o = { pair, baseMinutes, provenance, t: F(), bo: F(), bh: F(), bl: F(), bc: F(), ao: F(), ah: F(), al: F(), ac: F(), flags: new Uint8Array(n) };
  r.forEach((x, i) => { o.t[i] = x.ts; o.bo[i] = x.bo; o.bh[i] = x.bh; o.bl[i] = x.bl; o.bc[i] = x.bc; o.ao[i] = x.ao; o.ah[i] = x.ah; o.al[i] = x.al; o.ac[i] = x.ac; o.flags[i] = x.flags || 0; });
  return new Series(o);
}

// Resample base candles (mid prices) to a higher timeframe. `map[i]` = index of the last HIGHER-TF candle that is COMPLETE at the close of base bar i
// (-1 if none). A candle is only visible once its close time has passed: this is the look-ahead guard for multi-timeframe logic.
function resample(S, tfMin, { dayStartHourUtc = 22 } = {}) {
  const n = S.n, m = S.mid, tfMs = tfMin * MIN, base = S.baseMs;
  if (tfMin < S.baseMinutes || tfMin % S.baseMinutes) throw new Error(`timeframe ${tfMin}m is not a multiple of base ${S.baseMinutes}m`);
  const off = tfMin >= 1440 ? dayStartHourUtc * 3600000 : 0, ts = [], O = [], H = [], L = [], C = [], cnt = [];
  let cur = NaN;
  for (let i = 0; i < n; i++) {
    const b = Math.floor((S.t[i] - off) / tfMs) * tfMs + off;
    if (b !== cur) { cur = b; ts.push(b); O.push(m.o[i]); H.push(m.h[i]); L.push(m.l[i]); C.push(m.c[i]); cnt.push(1); }
    else { const k = ts.length - 1; if (m.h[i] > H[k]) H[k] = m.h[i]; if (m.l[i] < L[k]) L[k] = m.l[i]; C[k] = m.c[i]; cnt[k]++; }
  }
  const k = ts.length, closeT = new Float64Array(k), map = new Int32Array(n), newClose = new Uint8Array(n);
  for (let j = 0; j < k; j++) closeT[j] = ts[j] + tfMs;
  let p = -1;
  for (let i = 0; i < n; i++) { const ct = S.t[i] + base; const prev = p; while (p + 1 < k && closeT[p + 1] <= ct) p++; map[i] = p; newClose[i] = p > prev ? 1 : 0; }
  return { tfMin, n: k, t: Float64Array.from(ts), o: Float64Array.from(O), h: Float64Array.from(H), l: Float64Array.from(L), c: Float64Array.from(C), count: Uint16Array.from(cnt), closeT, map, newClose, cache: new Map() };
}
module.exports = { MIN, CONTRACT, PAIRS, SESSIONS, pairOfEpic, pipValueGbp, baseValueGbp, sessionOf, Series, seriesFromRows, resample };
