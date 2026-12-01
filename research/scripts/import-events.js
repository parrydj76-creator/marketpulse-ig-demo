'use strict';
// Load high-impact economic announcements (FOMC, CPI, ECB, BoE, ...) so backtests and shadow trading avoid them.
//   node research/scripts/import-events.js --file events.csv        (header: timestamp,currency,impact,title ; timestamp = UTC ISO or epoch)
// Only rows with impact HIGH are used. Windows: 30 minutes before to 60 minutes after each event. US NFP is always included by rule.
const fs = require('fs'); const { openStore, args } = require('./_db'); const { parseTs } = require('../src/csv');
(async () => { const a = args(); if (!a.file) { console.log('usage: --file events.csv'); process.exit(2); } const { store, pool } = await openStore(), lines = fs.readFileSync(a.file, 'utf8').split(/\r?\n/).filter(Boolean), events = []; let bad = 0;
  for (const l of lines.slice(/time|date/i.test(lines[0]) ? 1 : 0)) { const [t, currency, impact, ...title] = l.split(','), ts = parseTs(t, 0); if (!Number.isFinite(ts)) { bad++; continue; } events.push({ ts, currency: (currency || '').trim(), impact: (impact || 'HIGH').trim(), title: title.join(',').trim() || 'EVENT' }); }
  events.sort((x, y) => x.ts - y.ts); await store.put('state', 'events', { events, updatedAt: new Date().toISOString(), source: a.file }); console.log(`imported ${events.length} events (${bad} rejected rows), ${events.filter((e) => /high/i.test(e.impact)).length} high-impact`); await pool.end(); })().catch((e) => { console.error(e.message); process.exit(1); });
