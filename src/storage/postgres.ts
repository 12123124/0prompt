import type { Storage } from './index.js';
import { SCHEMA_VERSION } from './index.js';

export type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

/** Works with any Postgres (Neon, Supabase, Render, local). */
export async function postgres(url: string): Promise<Storage> {
  const { default: pg } = await import('pg');
  const u = new URL(url);
  const local = ['localhost', '127.0.0.1', '::1'].includes(u.hostname);
  const noTls = u.searchParams.get('sslmode') === 'disable';
  u.searchParams.delete('sslmode');
  const pool = new pg.Pool({ connectionString: u.toString(), max: 4, connectionTimeoutMillis: 10000, ssl: local || noTls ? false : { rejectUnauthorized: true } });
  pool.on('error', () => {});
  const s = fromQuery((q, p) => pool.query(q, p as any[]), () => pool.end());
  await s.migrate();
  return s;
}

export function fromQuery(q: Query, end: () => Promise<void> = async () => {}): Storage {
  return {
    name: 'postgres',
    async migrate() {
      await q('CREATE TABLE IF NOT EXISTS zp_meta (version INTEGER NOT NULL)');
      await q('CREATE TABLE IF NOT EXISTS zp_records (kind TEXT NOT NULL, id TEXT NOT NULL, ref TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (kind,id))');
      await q('CREATE INDEX IF NOT EXISTS zp_ref ON zp_records (kind,ref)');
      if (!(await q('SELECT version FROM zp_meta')).rows.length) await q('INSERT INTO zp_meta VALUES ($1)', [SCHEMA_VERSION]);
    },
    async put(kind, id, data, ref = '', at = new Date().toISOString()) {
      await q('INSERT INTO zp_records (kind,id,ref,at,data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (kind,id) DO UPDATE SET ref=EXCLUDED.ref, data=EXCLUDED.data',
        [kind, id, ref, at, JSON.stringify(data)]);
    },
    async get(kind, id) {
      const r = (await q('SELECT data FROM zp_records WHERE kind=$1 AND id=$2', [kind, id])).rows[0];
      return r ? JSON.parse(r.data) : undefined;
    },
    async list(kind, ref) {
      const r = ref === undefined
        ? await q('SELECT data FROM zp_records WHERE kind=$1 ORDER BY at,id', [kind])
        : await q('SELECT data FROM zp_records WHERE kind=$1 AND ref=$2 ORDER BY at,id', [kind, ref]);
      return r.rows.map(x => JSON.parse(x.data));
    },
    async delete(kind, id) { await q('DELETE FROM zp_records WHERE kind=$1 AND id=$2', [kind, id]); },
    async dump() { return (await q('SELECT * FROM zp_records')).rows.map(r => ({ ...r, data: JSON.parse(r.data) })); },
    async ping() { const t = performance.now(); await q('SELECT 1'); return performance.now() - t; },
    close: end,
  };
}
