'use strict';
// node research/scripts/import-csv.js --file EURUSD_M1.csv --pair EURUSD --format histdata|bidask|generic --base 15 [--tz -5] [--side mid]
// Run from your computer with DATABASE_URL = Render's EXTERNAL database URL. Large files stream; nothing is loaded into memory at once.
const { openStore, args } = require('./_db'); const { importCsv } = require('../src/csv');
(async () => { const a = args(); if (!a.file || !a.pair) { console.log('usage: --file F --pair EURUSD --format histdata|bidask|generic --base 15 [--tz HOURS_FROM_UTC] [--side bid|mid]'); process.exit(2); }
  const { store, pool } = await openStore(); const r = await importCsv({ store, file: a.file, pair: a.pair, format: a.format || 'generic', baseMinutes: Number(a.base) || 15, tzHours: a.tz !== undefined ? Number(a.tz) : undefined, priceSide: a.side || 'bid', onProgress: (p) => process.stdout.write(`\r${p.rows} bars`) });
  console.log('\n' + JSON.stringify(r, null, 2)); if (/MODELED/.test(r.spread)) console.log('\nNOTE: this file had no ask prices. Spreads were ASSUMED (see src/csv.js). Backtests on it are labelled MODELED_SPREAD and cannot be VALIDATED on that basis alone.'); await pool.end(); })().catch((e) => { console.error(e.message); process.exit(1); });
