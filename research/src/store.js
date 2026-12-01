'use strict';
// Persistence. A tiny document store (collection/key/json) keeps the schema stable and writes idempotent (upserts => crash-safe, resumable);
// candles live in their own table. MemDocStore has identical behaviour for tests.
const { Series } = require('./candles');
const NUM = 'ts,bo,bh,bl,bc,ao,ah,al,ac,flags,prov';
const merged = (counts) => { const k = Object.keys(counts).sort(); return k.length ? k.join('+') : 'NONE'; };

function rowsToSeries(rows, pair, baseMinutes) { // rows: arrays [ts,bo,bh,bl,bc,ao,ah,al,ac,flags,prov] ascending
  const n = rows.length, F = () => new Float64Array(n), o = { pair, baseMinutes, t: F(), bo: F(), bh: F(), bl: F(), bc: F(), ao: F(), ah: F(), al: F(), ac: F(), flags: new Uint8Array(n) }, prov = {};
  for (let i = 0; i < n; i++) { const r = rows[i]; o.t[i] = Number(r[0]); o.bo[i] = r[1]; o.bh[i] = r[2]; o.bl[i] = r[3]; o.bc[i] = r[4]; o.ao[i] = r[5]; o.ah[i] = r[6]; o.al[i] = r[7]; o.ac[i] = r[8]; o.flags[i] = r[9]; prov[r[10]] = 1; }
  o.provenance = merged(prov); return new Series(o);
}
const rowOf = (r, prov) => [r.ts, r.bo, r.bh, r.bl, r.bc, r.ao, r.ah, r.al, r.ac, r.flags || 0, prov];

class MemDocStore {
  constructor() { this.docs = new Map(); this.candles = new Map(); }
  async migrate() {}
  _c(c) { if (!this.docs.has(c)) this.docs.set(c, new Map()); return this.docs.get(c); }
  async put(c, k, doc) { this._c(c).set(k, { doc: JSON.parse(JSON.stringify(doc)), at: Date.now() }); }
  async get(c, k) { const e = this._c(c).get(k); return e ? JSON.parse(JSON.stringify(e.doc)) : null; }
  async del(c, k) { this._c(c).delete(k); }
  async list(c, { prefix = '', limit = 1e9, desc = false } = {}) { let a = [...this._c(c).entries()].filter(([k]) => k.startsWith(prefix)).sort((x, y) => (x[0] < y[0] ? -1 : 1)); if (desc) a.reverse(); return a.slice(0, limit).map(([key, e]) => ({ key, doc: JSON.parse(JSON.stringify(e.doc)), at: e.at })); }
  async count(c, prefix = '') { return (await this.list(c, { prefix })).length; }
  async prune(c, keep) { const a = [...this._c(c).keys()].sort(); for (const k of a.slice(0, Math.max(0, a.length - keep))) this._c(c).delete(k); }
  async upsertCandles(pair, base, rows, prov) { const k = pair + '|' + base; if (!this.candles.has(k)) this.candles.set(k, new Map()); const m = this.candles.get(k); for (const r of rows) m.set(r.ts, rowOf(r, prov)); return rows.length; }
  async loadSeries(pair, base, fromMs = 0, toMs = 9e15) { const m = this.candles.get(pair + '|' + base); if (!m || !m.size) return null; const rows = [...m.values()].filter((r) => r[0] >= fromMs && r[0] < toMs).sort((a, b) => a[0] - b[0]); return rows.length ? rowsToSeries(rows, pair, base) : null; }
  async coverage() { const out = []; for (const [k, m] of this.candles) { const [pair, base] = k.split('|'), ts = [...m.keys()], prov = {}; for (const r of m.values()) prov[r[10]] = (prov[r[10]] || 0) + 1; out.push({ pair, base: Number(base), n: m.size, from: Math.min(...ts), to: Math.max(...ts), provenance: prov }); } return out; }
}

class PgDocStore {
  constructor(pool) { this.db = pool; }
  async migrate() { await this.db.query(require('fs').readFileSync(require('path').join(__dirname, '../migrations/rs_001.sql'), 'utf8')); }
  async put(c, k, doc) { await this.db.query('INSERT INTO rs_docs(coll,key,doc) VALUES($1,$2,$3) ON CONFLICT(coll,key) DO UPDATE SET doc=$3, updated_at=now()', [c, k, JSON.stringify(doc)]); }
  async get(c, k) { return (await this.db.query('SELECT doc FROM rs_docs WHERE coll=$1 AND key=$2', [c, k])).rows[0]?.doc ?? null; }
  async del(c, k) { await this.db.query('DELETE FROM rs_docs WHERE coll=$1 AND key=$2', [c, k]); }
  async list(c, { prefix = '', limit = 1e9, desc = false } = {}) { const r = await this.db.query(`SELECT key, doc, extract(epoch from updated_at)*1000 AS at FROM rs_docs WHERE coll=$1 AND left(key,$3)=$2 ORDER BY key ${desc ? 'DESC' : 'ASC'} LIMIT $4`, [c, prefix, prefix.length, Math.min(limit, 1e6)]); return r.rows.map((x) => ({ key: x.key, doc: x.doc, at: Number(x.at) })); }
  async count(c, prefix = '') { return Number((await this.db.query('SELECT COUNT(*) n FROM rs_docs WHERE coll=$1 AND left(key,$3)=$2', [c, prefix, prefix.length])).rows[0].n); }
  async prune(c, keep) { await this.db.query('DELETE FROM rs_docs WHERE coll=$1 AND key NOT IN (SELECT key FROM rs_docs WHERE coll=$1 ORDER BY key DESC LIMIT $2)', [c, keep]); }
  async upsertCandles(pair, base, rows, prov) {
    for (let i = 0; i < rows.length; i += 4000) { const ch = rows.slice(i, i + 4000), col = (f) => ch.map((r) => r[f] ?? 0);
      await this.db.query(`INSERT INTO rs_candles(pair,base_min,ts,bo,bh,bl,bc,ao,ah,al,ac,flags,prov) SELECT $1,$2,t.ts,t.bo,t.bh,t.bl,t.bc,t.ao,t.ah,t.al,t.ac,t.flags,$12 FROM unnest($3::bigint[],$4::float8[],$5::float8[],$6::float8[],$7::float8[],$8::float8[],$9::float8[],$10::float8[],$11::float8[],$13::smallint[]) AS t(ts,bo,bh,bl,bc,ao,ah,al,ac,flags)
        ON CONFLICT(pair,base_min,ts) DO UPDATE SET bo=EXCLUDED.bo,bh=EXCLUDED.bh,bl=EXCLUDED.bl,bc=EXCLUDED.bc,ao=EXCLUDED.ao,ah=EXCLUDED.ah,al=EXCLUDED.al,ac=EXCLUDED.ac,flags=EXCLUDED.flags,prov=EXCLUDED.prov`,
        [pair, base, col('ts'), col('bo'), col('bh'), col('bl'), col('bc'), col('ao'), col('ah'), col('al'), col('ac'), prov, col('flags')]); }
    return rows.length; }
  async loadSeries(pair, base, fromMs = 0, toMs = 9e15) { const r = await this.db.query({ text: `SELECT ${NUM} FROM rs_candles WHERE pair=$1 AND base_min=$2 AND ts>=$3 AND ts<$4 ORDER BY ts`, values: [pair, base, fromMs, toMs], rowMode: 'array' }); return r.rows.length ? rowsToSeries(r.rows, pair, base) : null; }
  async coverage() { const r = await this.db.query('SELECT pair, base_min, prov, COUNT(*) n, MIN(ts) f, MAX(ts) t FROM rs_candles GROUP BY pair, base_min, prov ORDER BY pair, base_min'); const m = new Map();
    for (const x of r.rows) { const k = x.pair + '|' + x.base_min; if (!m.has(k)) m.set(k, { pair: x.pair, base: x.base_min, n: 0, from: Infinity, to: 0, provenance: {} }); const e = m.get(k); e.n += Number(x.n); e.from = Math.min(e.from, Number(x.f)); e.to = Math.max(e.to, Number(x.t)); e.provenance[x.prov] = Number(x.n); } return [...m.values()]; }
}
module.exports = { MemDocStore, PgDocStore, rowsToSeries };
