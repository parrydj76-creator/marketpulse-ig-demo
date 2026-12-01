'use strict';
const fs = require('fs');
const readline = require('readline');
const { PAIRS, sessionOf, MIN } = require('./candles');
// Spread model used ONLY when a file has no ask prices. These are ASSUMPTIONS, not measured history; imported rows are flagged (flags bit0) and results are labelled MODELED_SPREAD.
// Measured live spreads (shadow runner -> state 'spreadStats') override these automatically when available.
const BASE_SPREAD_PIPS = { EURUSD: 0.9, GBPUSD: 1.4, USDJPY: 1.0, AUDUSD: 1.2, USDCAD: 1.6, USDCHF: 1.5, NZDUSD: 1.6 };
const SESS_MULT = { ASIA: 1.3, LONDON: 0.9, OVERLAP: 0.85, NY: 1.0, OFF: 2.0 };
function modeledSpread(pair, ms, stats) { const s = stats && stats[pair] && stats[pair][sessionOf(ms)]; if (s && s.n >= 200) return s.mean * PAIRS[pair].pip; return BASE_SPREAD_PIPS[pair] * SESS_MULT[sessionOf(ms)] * PAIRS[pair].pip; }

const num = (x) => { const v = Number(x); return Number.isFinite(v) ? v : NaN; };
const parseTs = (s, tzHours = 0) => { s = String(s).trim(); if (/^\d{10,13}$/.test(s)) return s.length === 10 ? Number(s) * 1000 : Number(s);
  let m = s.match(/^(\d{4})(\d{2})(\d{2})[ T]?(\d{2})(\d{2})(\d{2})$/) || s.match(/^(\d{4})[.\-\/](\d{2})[.\-\/](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - tzHours * 3600000; const d = Date.parse(s); return Number.isFinite(d) ? d : NaN; };

// formats: 'histdata' (YYYYMMDD HHMMSS;O;H;L;C;V  bid prices, timestamps are EST = UTC-5 all year), 'bidask' (header incl. bid_/ask_ OHLC), 'generic' (time,open,high,low,close[,spread_pips])
function parseLine(line, fmt, cols, tz) {
  if (fmt === 'histdata') { const p = line.split(';'); if (p.length < 5) return null; const ts = parseTs(p[0], tz ?? -5), o = num(p[1]), h = num(p[2]), l = num(p[3]), c = num(p[4]); return ts && [o, h, l, c].every(Number.isFinite) ? { ts, bid: [o, h, l, c] } : null; }
  const p = line.split(','); const g = (k) => num(p[cols[k]]);
  if (fmt === 'bidask') { const ts = parseTs(p[cols.timestamp] ?? p[cols.time], tz ?? 0), bid = ['bid_open', 'bid_high', 'bid_low', 'bid_close'].map(g), ask = ['ask_open', 'ask_high', 'ask_low', 'ask_close'].map(g); return Number.isFinite(ts) && [...bid, ...ask].every(Number.isFinite) ? { ts, bid, ask } : null; }
  const ts = parseTs(p[cols.time] ?? p[cols.timestamp], tz ?? 0), q = ['open', 'high', 'low', 'close'].map(g), sp = cols.spread_pips !== undefined ? g('spread_pips') : NaN; return Number.isFinite(ts) && q.every(Number.isFinite) ? { ts, bid: q, spreadPips: sp } : null;
}
async function importCsv({ store, file, pair, format = 'generic', baseMinutes = 15, tzHours, priceSide = 'bid', onProgress }) {
  if (!PAIRS[pair]) throw new Error('unknown pair ' + pair); const baseMs = baseMinutes * MIN, stats = await store.get('state', 'spreadStats'), pip = PAIRS[pair].pip;
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity }); let cols = null, lineNo = 0, ok = 0, bad = 0, cur = null, out = [], modeled = 0, observed = 0, prevTs = -Infinity, unsorted = 0, total = 0;
  const flush = async () => { if (out.length) { const rows = out; out = []; await store.upsertCandles(pair, baseMinutes, rows, format === 'bidask' || modeled === 0 ? 'CSV_BIDASK' : 'CSV_MODELED_SPREAD'); total += rows.length; if (onProgress) onProgress({ rows: total }); } };
  const emit = (b) => { out.push(b); };
  for await (const raw of rl) { lineNo++; const line = raw.trim(); if (!line) continue;
    if (!cols && format !== 'histdata') { const h = line.toLowerCase().split(',').map((x) => x.trim()); if (h.some((x) => /time|date/.test(x))) { cols = Object.fromEntries(h.map((x, i) => [x === 'date' || x === 'datetime' || x === 'gmt time' ? 'time' : x, i])); if (cols.time === undefined && cols.timestamp === undefined) cols.time = 0; continue; } cols = { time: 0, open: 1, high: 2, low: 3, close: 4 }; if (format === 'bidask') cols = { timestamp: 0, bid_open: 1, bid_high: 2, bid_low: 3, bid_close: 4, ask_open: 5, ask_high: 6, ask_low: 7, ask_close: 8 }; }
    const r = parseLine(line, format, cols, tzHours); if (!r) { bad++; continue; } ok++; if (r.ts < prevTs) unsorted++; prevTs = Math.max(prevTs, r.ts);
    let bid = r.bid, ask = r.ask; const isMid = priceSide === 'mid' && !ask;
    if (!ask) { const sp = Number.isFinite(r.spreadPips) ? r.spreadPips * pip : modeledSpread(pair, r.ts, stats); if (isMid) { bid = bid.map((x) => x - sp / 2); ask = bid.map((x) => x + sp); } else ask = bid.map((x) => x + sp); modeled++; } else observed++;
    const bucket = Math.floor(r.ts / baseMs) * baseMs;
    if (!cur || cur.ts !== bucket) { if (cur) { emit(cur); if (out.length >= 20000) await flush(); } cur = { ts: bucket, bo: bid[0], bh: bid[1], bl: bid[2], bc: bid[3], ao: ask[0], ah: ask[1], al: ask[2], ac: ask[3], flags: ask === r.ask ? 0 : 1 }; }
    else { if (bid[1] > cur.bh) cur.bh = bid[1]; if (bid[2] < cur.bl) cur.bl = bid[2]; cur.bc = bid[3]; if (ask[1] > cur.ah) cur.ah = ask[1]; if (ask[2] < cur.al) cur.al = ask[2]; cur.ac = ask[3]; } }
  if (cur) emit(cur); await flush();
  return { lines: lineNo, rowsParsed: ok, rowsRejected: bad, barsWritten: total, spread: modeled > observed ? 'MODELED (assumed, not historical)' : 'OBSERVED_BID_ASK', unsortedRows: unsorted, warning: unsorted ? 'file was not sorted by time; bars may be split' : null };
}
module.exports = { importCsv, modeledSpread, parseTs, BASE_SPREAD_PIPS };
