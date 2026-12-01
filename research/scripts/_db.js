'use strict';
// shared by the CLI scripts: PgDocStore from DATABASE_URL (use the EXTERNAL database URL when running from your own computer)
const { PgDocStore } = require('../src/store');
async function openStore() { if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL'); const { Pool } = require('pg'); const ssl = /render\.com|sslmode=require/.test(process.env.DATABASE_URL) && !/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL) ? { rejectUnauthorized: false } : undefined;
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 3, ssl }), store = new PgDocStore(pool); await store.migrate(); return { store, pool }; }
const args = () => Object.fromEntries(process.argv.slice(2).reduce((a, x, i, arr) => (x.startsWith('--') ? [...a, [x.slice(2), arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : 'true']] : a), []));
module.exports = { openStore, args };
