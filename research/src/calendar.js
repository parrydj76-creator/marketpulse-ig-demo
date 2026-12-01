'use strict';
// Economic-announcement blackout. COVERAGE IS PARTIAL: only US Non-Farm Payrolls (rule-based) plus whatever events you import (rs events CSV).
const HOUR = 3600000;
function usDstActive(ms) { const d = new Date(ms), y = d.getUTCFullYear(); const nthSun = (m, n) => { const f = new Date(Date.UTC(y, m, 1)).getUTCDay(); return 1 + ((7 - f) % 7) + (n - 1) * 7; };
  const start = Date.UTC(y, 2, nthSun(2, 2), 7), end = Date.UTC(y, 10, nthSun(10, 1), 6); return ms >= start && ms < end; }
function nfpTimes(fromMs, toMs) { const out = []; const a = new Date(fromMs), b = new Date(toMs);
  for (let y = a.getUTCFullYear(), m = a.getUTCMonth(); y < b.getUTCFullYear() || (y === b.getUTCFullYear() && m <= b.getUTCMonth()); m++) { if (m > 11) { m = 0; y++; }
    const f = new Date(Date.UTC(y, m, 1)).getUTCDay(), day = 1 + ((5 - f + 7) % 7); const t0 = Date.UTC(y, m, day, 13, 30); const t = usDstActive(t0) ? t0 - HOUR : t0; out.push({ ts: t, currency: 'USD', impact: 'HIGH', title: 'US NFP (rule-based)' }); }
  return out; }
class Calendar {
  constructor(events = [], { preMin = 30, postMin = 60, nfpRule = true, fromMs = Date.UTC(2015, 0, 1), toMs = Date.UTC(2035, 0, 1) } = {}) {
    this.pre = preMin * 60000; this.post = postMin * 60000; this.userEvents = events.length;
    this.events = [...events.filter((e) => !e.impact || /high/i.test(e.impact)), ...(nfpRule ? nfpTimes(fromMs, toMs) : [])].sort((a, b) => a.ts - b.ts);
    this.coverage = events.length ? 'USER_EVENTS+NFP_RULE' : nfpRule ? 'NFP_RULE_ONLY (partial)' : 'NONE';
  }
  // returns the event title if `ms` lies in an event's blackout window, else null
  blackout(ms) { const ev = this.events; let lo = 0, hi = ev.length; while (lo < hi) { const m = (lo + hi) >> 1; if (ev[m].ts + this.post < ms) lo = m + 1; else hi = m; }
    for (let i = lo; i < ev.length && ev[i].ts - this.pre <= ms; i++) if (ms >= ev[i].ts - this.pre && ms <= ev[i].ts + this.post) return ev[i].title || 'EVENT'; return null; }
}
module.exports = { Calendar, nfpTimes, usDstActive };
