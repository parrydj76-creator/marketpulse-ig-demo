'use strict';
// Every indicator is CAUSAL: out[i] depends only on inputs[0..i]. (Enforced by test/indicators.test.js.)
const nanArr = (n) => new Float64Array(n).fill(NaN);

function sma(a, p) { const n = a.length, o = nanArr(n); let s = 0; for (let i = 0; i < n; i++) { s += a[i]; if (i >= p) s -= a[i - p]; if (i >= p - 1) o[i] = s / p; } return o; }
function ema(a, p) { const n = a.length, o = nanArr(n); if (n < p) return o; let s = 0; for (let i = 0; i < p; i++) s += a[i]; let e = s / p; o[p - 1] = e; const k = 2 / (p + 1); for (let i = p; i < n; i++) { e = a[i] * k + e * (1 - k); o[i] = e; } return o; }
function rsi(c, p = 14) {
  const n = c.length, o = nanArr(n); if (n <= p) return o; let g = 0, l = 0;
  for (let i = 1; i <= p; i++) { const d = c[i] - c[i - 1]; if (d >= 0) g += d; else l -= d; } g /= p; l /= p;
  o[p] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = p + 1; i < n; i++) { const d = c[i] - c[i - 1]; g = (g * (p - 1) + (d > 0 ? d : 0)) / p; l = (l * (p - 1) + (d < 0 ? -d : 0)) / p; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); }
  return o;
}
const trAt = (h, l, c, i) => Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
function atr(h, l, c, p = 14) {
  const n = c.length, o = nanArr(n); if (n <= p) return o; let s = 0; for (let i = 1; i <= p; i++) s += trAt(h, l, c, i);
  let a = s / p; o[p] = a; for (let i = p + 1; i < n; i++) { a = (a * (p - 1) + trAt(h, l, c, i)) / p; o[i] = a; } return o;
}
function adx(h, l, c, p = 14) {
  const n = c.length, A = nanArr(n), P = nanArr(n), M = nanArr(n); if (n < 2 * p + 1) return { adx: A, pdi: P, mdi: M };
  let tr = 0, pm = 0, mm = 0;
  for (let i = 1; i <= p; i++) { const up = h[i] - h[i - 1], dn = l[i - 1] - l[i]; pm += up > dn && up > 0 ? up : 0; mm += dn > up && dn > 0 ? dn : 0; tr += trAt(h, l, c, i); }
  let adxV = 0;
  for (let i = p; i < n; i++) {
    if (i > p) { const up = h[i] - h[i - 1], dn = l[i - 1] - l[i]; tr = tr - tr / p + trAt(h, l, c, i); pm = pm - pm / p + (up > dn && up > 0 ? up : 0); mm = mm - mm / p + (dn > up && dn > 0 ? dn : 0); }
    const pd = tr > 0 ? 100 * pm / tr : 0, md = tr > 0 ? 100 * mm / tr : 0; P[i] = pd; M[i] = md;
    const dx = pd + md > 0 ? 100 * Math.abs(pd - md) / (pd + md) : 0;
    if (i < 2 * p - 1) adxV += dx; else if (i === 2 * p - 1) { adxV = (adxV + dx) / p; A[i] = adxV; } else { adxV = (adxV * (p - 1) + dx) / p; A[i] = adxV; }
  }
  return { adx: A, pdi: P, mdi: M };
}
function macd(c, f = 12, s = 26, sig = 9) {
  const n = c.length, ef = ema(c, f), es = ema(c, s), m = nanArr(n); for (let i = 0; i < n; i++) if (!Number.isNaN(es[i])) m[i] = ef[i] - es[i];
  const first = m.findIndex((x) => !Number.isNaN(x)), sg = nanArr(n), hist = nanArr(n);
  if (first >= 0 && n - first >= sig) { const k = 2 / (sig + 1); let acc = 0; for (let i = first; i < first + sig; i++) acc += m[i]; let e = acc / sig; sg[first + sig - 1] = e; for (let i = first + sig; i < n; i++) { e = m[i] * k + e * (1 - k); sg[i] = e; } }
  for (let i = 0; i < n; i++) if (!Number.isNaN(sg[i])) hist[i] = m[i] - sg[i];
  return { macd: m, signal: sg, hist };
}
function bollinger(c, p = 20, k = 2) {
  const n = c.length, mid = nanArr(n), up = nanArr(n), lo = nanArr(n), width = nanArr(n); let s = 0, s2 = 0;
  for (let i = 0; i < n; i++) { s += c[i]; s2 += c[i] * c[i]; if (i >= p) { s -= c[i - p]; s2 -= c[i - p] * c[i - p]; }
    if (i >= p - 1) { const m = s / p, sd = Math.sqrt(Math.max(0, s2 / p - m * m)); mid[i] = m; up[i] = m + k * sd; lo[i] = m - k * sd; width[i] = m !== 0 ? (2 * k * sd) / m : NaN; } }
  return { mid, upper: up, lower: lo, width };
}
function rollingExtreme(a, p, isMax, excludeCurrent = false) {
  const n = a.length, o = nanArr(n), dq = []; // indices; monotonic deque
  for (let i = 0; i < n; i++) {
    const lo = excludeCurrent ? i - p : i - p + 1, hiIdx = excludeCurrent ? i - 1 : i;
    if (excludeCurrent) { if (i >= 1) { const j = i - 1; while (dq.length && (isMax ? a[dq[dq.length - 1]] <= a[j] : a[dq[dq.length - 1]] >= a[j])) dq.pop(); dq.push(j); } }
    else { while (dq.length && (isMax ? a[dq[dq.length - 1]] <= a[i] : a[dq[dq.length - 1]] >= a[i])) dq.pop(); dq.push(i); }
    while (dq.length && dq[0] < lo) dq.shift();
    if (hiIdx >= p - 1 && lo >= 0 && dq.length) o[i] = a[dq[0]];
  }
  return o;
}
const rollingMax = (a, p, ex) => rollingExtreme(a, p, true, ex), rollingMin = (a, p, ex) => rollingExtreme(a, p, false, ex);
function donchian(h, l, p = 20, excludeCurrent = false) { const upper = rollingMax(h, p, excludeCurrent), lower = rollingMin(l, p, excludeCurrent), mid = nanArr(h.length); for (let i = 0; i < h.length; i++) mid[i] = (upper[i] + lower[i]) / 2; return { upper, lower, mid }; }
function stoch(h, l, c, kP = 14, dP = 3) { const hh = rollingMax(h, kP), ll = rollingMin(l, kP), n = c.length, k = nanArr(n); for (let i = 0; i < n; i++) if (!Number.isNaN(hh[i])) k[i] = hh[i] === ll[i] ? 50 : (100 * (c[i] - ll[i])) / (hh[i] - ll[i]); const d = nanArr(n), first = k.findIndex((x) => !Number.isNaN(x)); if (first >= 0) { const sm = sma(k.subarray(first), dP); for (let i = 0; i < sm.length; i++) d[first + i] = sm[i]; } return { k, d }; }
function zscore(c, p = 50) { const n = c.length, o = nanArr(n), m = sma(c, p); let s2 = 0; const sq = new Float64Array(n); for (let i = 0; i < n; i++) sq[i] = c[i] * c[i]; const m2 = sma(sq, p); for (let i = 0; i < n; i++) if (!Number.isNaN(m[i])) { const v = Math.max(0, m2[i] - m[i] * m[i]), sd = Math.sqrt(v); o[i] = sd > 0 ? (c[i] - m[i]) / sd : 0; } return o; }
function roc(c, p) { const n = c.length, o = nanArr(n); for (let i = p; i < n; i++) o[i] = c[i] / c[i - p] - 1; return o; }
function slope(a, p) { const n = a.length, o = nanArr(n); for (let i = p; i < n; i++) if (!Number.isNaN(a[i]) && !Number.isNaN(a[i - p])) o[i] = (a[i] - a[i - p]) / p; return o; }
function percentRank(a, w) { const n = a.length, o = nanArr(n); for (let i = 0; i < n; i++) { if (Number.isNaN(a[i]) || i < w) continue; let cnt = 0, tot = 0; for (let j = i - w; j < i; j++) { if (Number.isNaN(a[j])) continue; tot++; if (a[j] <= a[i]) cnt++; } if (tot > w / 2) o[i] = cnt / tot; } return o; }
function efficiencyRatio(c, p) { const n = c.length, o = nanArr(n); for (let i = p; i < n; i++) { let path = 0; for (let j = i - p + 1; j <= i; j++) path += Math.abs(c[j] - c[j - 1]); o[i] = path > 0 ? Math.abs(c[i] - c[i - p]) / path : 0; } return o; }
// Pivots: out[j] = price of the pivot that became CONFIRMED at bar j (pivot bar = j-k), else NaN. Confirmation lag = k bars -> no look-ahead.
function pivots(h, l, k) {
  const n = h.length, ph = nanArr(n), pl = nanArr(n);
  for (let j = 2 * k; j < n; j++) { const i = j - k; let isH = true, isL = true;
    for (let m = 1; m <= k; m++) { if (!(h[i] > h[i - m]) || !(h[i] >= h[i + m])) isH = false; if (!(l[i] < l[i - m]) || !(l[i] <= l[i + m])) isL = false; if (!isH && !isL) break; }
    if (isH) ph[j] = h[i]; if (isL) pl[j] = l[i]; }
  return { high: ph, low: pl };
}
module.exports = { sma, ema, rsi, atr, adx, macd, bollinger, rollingMax, rollingMin, donchian, stoch, zscore, roc, slope, percentRank, efficiencyRatio, pivots, nanArr };
