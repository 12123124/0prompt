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
        CREATE TABLE IF NOT EXISTS zp_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS zp_ref ON zp_records (kind,ref);`);
      if (!db.prepare('SELECT version FROM zp_meta').get()) db.prepare('INSERT INTO zp_meta VALUES (?)').run(1);
      const applied = new Set((db.prepare('SELECT version FROM zp_migrations').all() as any[]).map(x => Number(x.version)));
      if (!applied.has(1)) db.prepare('INSERT OR IGNORE INTO zp_migrations VALUES (?,?)').run(1, new Date().toISOString());
      if (!applied.has(2)) {
        db.exec(`CREATE INDEX IF NOT EXISTS zp_kind_at ON zp_records (kind,at);
          CREATE INDEX IF NOT EXISTS zp_kind_ref_at ON zp_records (kind,ref,at);`);
        db.prepare('INSERT OR IGNORE INTO zp_migrations VALUES (?,?)').run(2, new Date().toISOString());
      }
      db.prepare('UPDATE zp_meta SET version=?').run(SCHEMA_VERSION);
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
    async consumeRequestBudget(engagementId, amount, limit, at) {
      if (!Number.isInteger(amount) || amount <= 0 || !Number.isInteger(limit) || limit <= 0) throw new Error('Request budget amount and limit must be positive integers.');
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('SELECT data FROM zp_records WHERE kind=? AND id=?').get('platform-budget', engagementId) as any;
        const used = row ? Number(JSON.parse(row.data).requests ?? 0) : 0;
        if (used + amount > limit) { db.exec('COMMIT'); return undefined; }
        const next = used + amount;
        db.prepare('INSERT INTO zp_records (kind,id,ref,at,data) VALUES (?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET ref=excluded.ref, at=excluded.at, data=excluded.data')
          .run('platform-budget', engagementId, engagementId, at, JSON.stringify({ requests: next }));
        db.exec('COMMIT'); return { used: next };
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    async claim(kind, id, lease) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const row = db.prepare('SELECT data FROM zp_records WHERE kind=? AND id=?').get(kind, id) as any;
        if (!row) { db.exec('COMMIT'); return undefined; }
        const data = JSON.parse(row.data);
        const expired = data.status === 'running' && (!data.leaseUntil || Date.parse(data.leaseUntil) < Date.parse(lease.at));
        if (data.status !== 'queued' && !expired) { db.exec('COMMIT'); return undefined; }
        data.status = 'running'; data.leaseOwner = lease.workerId; data.leaseUntil = lease.leaseUntil; data.updatedAt = lease.at; data.attempt = Number(data.attempt ?? 0) + 1;
        db.prepare('UPDATE zp_records SET data=?, at=? WHERE kind=? AND id=?').run(JSON.stringify(data), lease.at, kind, id);
        db.exec('COMMIT'); return data;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    async dump() { return (db.prepare('SELECT * FROM zp_records').all() as any[]).map(r => ({ ...r, data: JSON.parse(r.data) }) as Row); },
    async ping() { const t = performance.now(); db.prepare('SELECT 1').get(); return performance.now() - t; },
    async close() { db.close(); },
  };
  await s.migrate();
  return s;
}
