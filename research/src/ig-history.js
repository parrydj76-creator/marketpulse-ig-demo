'use strict';
const { PAIRS, MIN } = require('./candles');
// IG historical prices (REST /prices/{epic}, v3). Each returned candle consumes the weekly "historical data allowance" (commonly 10,000 points/week), so a multi-year,
// multi-pair history CANNOT come from IG alone: this backfill is incremental and resumable, and stops before the allowance is used up. Use CSV imports for bulk history.
// UNVERIFIED against the live API in this build: run scripts/ig-history-probe.js first.
const RES = { 1: 'MINUTE', 5: 'MINUTE_5', 15: 'MINUTE_15', 30: 'MINUTE_30', 60: 'HOUR', 240: 'HOUR_4', 1440: 'DAY' };
const iso = (ms) => new Date(ms).toISOString().slice(0, 19);
const parseUtc = (s) => Date.parse(String(s).replace(' ', 'T').replace(/Z?$/, 'Z'));
function toRow(p) { const o = p.openPrice, h = p.highPrice, l = p.lowPrice, c = p.closePrice; if (!o || !h || !l || !c) return null; const ts = parseUtc(p.snapshotTimeUTC || p.snapshotTime);
  const v = [o.bid, h.bid, l.bid, c.bid, o.ask, h.ask, l.ask, c.ask]; return Number.isFinite(ts) && v.every((x) => Number.isFinite(x)) ? { ts, bo: v[0], bh: v[1], bl: v[2], bc: v[3], ao: v[4], ah: v[5], al: v[6], ac: v[7], flags: 0 } : null; }

async function fetchWindow(ig, epic, res, from, to, { pageSize = 500, maxPages = 40 } = {}) {
  const rows = []; let remaining = null, pages = 1;
  for (let page = 1; page <= Math.min(pages, maxPages); page++) {
    const r = await ig.request('GET', `/prices/${epic}?resolution=${res}&from=${encodeURIComponent(iso(from))}&to=${encodeURIComponent(iso(to))}&pageSize=${pageSize}&pageNumber=${page}`, { version: 3 });
    for (const p of r.prices || []) { const row = toRow(p); if (row) rows.push(row); }
    remaining = r.metadata && r.metadata.allowance ? r.metadata.allowance.remainingAllowance : remaining; pages = (r.metadata && r.metadata.pageData && r.metadata.pageData.totalPages) || 1;
    if (remaining !== null && remaining < 0) break; }
  return { rows, remaining };
}
// Resumable: continues from the last stored candle for (pair, base). Stops when the remaining allowance falls below `reserve`.
async function backfill({ store, ig, pair, baseMinutes, from, to = Date.now(), reserve = 600, windowBars = 400, onProgress = () => {}, shouldStop = () => false }) {
  const epic = PAIRS[pair] && PAIRS[pair].epic, res = RES[baseMinutes]; if (!epic) throw new Error('unknown pair ' + pair); if (!res) throw new Error(`no IG resolution for ${baseMinutes}m`);
  const key = `${pair}|${baseMinutes}`, st = (await store.get('backfill', key)) || { lastTs: null }; let cursor = st.lastTs ? st.lastTs + baseMinutes * MIN : from, fetched = 0, remaining = null, exhausted = false; const seen = new Set(), step = baseMinutes * MIN; windowBars = Math.max(2, windowBars);
  while (cursor < to && !shouldStop()) {
    const end = Math.min(to, cursor + windowBars * step), { rows, remaining: rem } = await fetchWindow(ig, epic, res, cursor, end); remaining = rem ?? remaining;
    if (rows.length) { await store.upsertCandles(pair, baseMinutes, rows, 'IG_HISTORICAL'); for (const r of rows) if (!seen.has(r.ts)) { seen.add(r.ts); fetched++; } st.lastTs = Math.max(...rows.map((r) => r.ts)); }
    else st.lastTs = end - baseMinutes * MIN;                                                       // empty window (weekend/closure): move on
    st.updatedAt = new Date().toISOString(); st.remainingAllowance = remaining; await store.put('backfill', key, st); onProgress({ pair, fetched, remaining, cursor: end });
    cursor = end >= to ? end : end - step;                                   // windows overlap by one bar: safe whether IG's `to` is inclusive or exclusive; duplicates are idempotent upserts
    if (remaining !== null && remaining < reserve) { exhausted = true; break; }
  }
  return { pair, baseMinutes, fetched, remainingAllowance: remaining, allowanceExhausted: exhausted, reachedTarget: cursor >= to, resumeFrom: st.lastTs };
}
module.exports = { backfill, fetchWindow, toRow, RES };
