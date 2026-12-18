import type { Storage, Row } from './index.js';
import { SCHEMA_VERSION } from './index.js';

export async function sqlite(file: string): Promise<Storage> {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  const s: Storage = {
    name: 'sqlite',
    async migrate() {
      db.exec(`CREATE TABLE IF NOT EXISTS zp_meta (version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS zp_records (kind TEXT NOT NULL, id TEXT NOT NULL, ref TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (kind,id));
        CREATE INDEX IF NOT EXISTS zp_ref ON zp_records (kind,ref);`);
      if (!db.prepare('SELECT version FROM zp_meta').get()) db.prepare('INSERT INTO zp_meta VALUES (?)').run(SCHEMA_VERSION);
    },
    async put(kind, id, data, ref = '', at = new Date().toISOString()) {
      db.prepare('INSERT INTO zp_records VALUES (?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET ref=excluded.ref, data=excluded.data')
        .run(kind, id, ref, at, JSON.stringify(data));
    },
    async get(kind, id) {
      const r = db.prepare('SELECT data FROM zp_records WHERE kind=? AND id=?').get(kind, id) as any;
      return r ? JSON.parse(r.data) : undefined;
    },
    async list(kind, ref) {
      const rows = ref === undefined
        ? db.prepare('SELECT data FROM zp_records WHERE kind=? ORDER BY at,id').all(kind)
        : db.prepare('SELECT data FROM zp_records WHERE kind=? AND ref=? ORDER BY at,id').all(kind, ref);
      return (rows as any[]).map(r => JSON.parse(r.data));
    },
    async delete(kind, id) { db.prepare('DELETE FROM zp_records WHERE kind=? AND id=?').run(kind, id); },
    async dump() { return (db.prepare('SELECT * FROM zp_records').all() as any[]).map(r => ({ ...r, data: JSON.parse(r.data) }) as Row); },
    async ping() { const t = performance.now(); db.prepare('SELECT 1').get(); return performance.now() - t; },
    async close() { db.close(); },
  };
  await s.migrate();
  return s;
}
