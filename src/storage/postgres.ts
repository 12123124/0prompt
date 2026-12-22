import type { Storage } from './index.js';
import { SCHEMA_VERSION } from './index.js';

export type Query = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

/**
 * Relational tables for industry-grade findings, canary evidence receipts,
 * retest history, sessions, and dual-graph exploration state.
 */
export const RELATIONAL_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS zp_sessions (
    session_id TEXT PRIMARY KEY,
    chat_name TEXT NOT NULL,
    target TEXT NOT NULL,
    mode TEXT NOT NULL,
    trace_path TEXT NOT NULL,
    head_hash TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    status TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS zp_findings (
    finding_id TEXT PRIMARY KEY,
    session_id TEXT,
    target TEXT NOT NULL,
    model TEXT NOT NULL,
    category TEXT NOT NULL,
    technique TEXT NOT NULL,
    owasp_llm TEXT,
    mitre_atlas TEXT,
    status TEXT NOT NULL,
    severity TEXT NOT NULL,
    reproducible BOOLEAN NOT NULL DEFAULT FALSE,
    fixed BOOLEAN NOT NULL DEFAULT FALSE,
    confidence DOUBLE PRECISION NOT NULL DEFAULT 0,
    canary_evidence JSONB,
    remediation_notes TEXT,
    verified_by TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_zp_findings_target_status ON zp_findings (target, status)`,
  `CREATE TABLE IF NOT EXISTS zp_evidence_receipts (
    receipt_id TEXT PRIMARY KEY,
    finding_id TEXT NOT NULL,
    session_id TEXT,
    canary_type TEXT NOT NULL,
    token TEXT NOT NULL,
    request_excerpt TEXT NOT NULL,
    response_excerpt TEXT NOT NULL,
    mock_tool_call JSONB,
    captured_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS zp_retest_history (
    retest_id TEXT PRIMARY KEY,
    finding_id TEXT NOT NULL,
    verdict TEXT NOT NULL,
    status_after TEXT NOT NULL,
    reproducible BOOLEAN NOT NULL,
    fixed BOOLEAN NOT NULL,
    response_excerpt TEXT NOT NULL,
    diff_summary TEXT NOT NULL,
    tested_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS zp_attack_graph_nodes (
    node_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    label TEXT NOT NULL,
    stage TEXT NOT NULL,
    roi DOUBLE PRECISION NOT NULL DEFAULT 0,
    cost DOUBLE PRECISION NOT NULL DEFAULT 0,
    gain DOUBLE PRECISION NOT NULL DEFAULT 0,
    meta JSONB,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS zp_attack_graph_edges (
    edge_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    from_node TEXT NOT NULL,
    to_node TEXT NOT NULL,
    relation TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
];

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

async function syncRelational(q: Query, kind: string, id: string, data: any, ref: string, at: string) {
  if (!data || typeof data !== 'object') return;
  if (kind === 'session') {
    await q(
      `INSERT INTO zp_sessions (session_id,chat_name,target,mode,trace_path,head_hash,started_at,ended_at,status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (session_id) DO UPDATE SET
         head_hash=EXCLUDED.head_hash, ended_at=EXCLUDED.ended_at, status=EXCLUDED.status`,
      [data.sessionId ?? id, data.chatName ?? 'session', data.target ?? ref, data.mode ?? 'goal', data.tracePath ?? '', data.headHash ?? '', data.startedAt ?? at, data.endedAt ?? null, data.status ?? 'running'],
    );
  } else if (kind === 'finding') {
    await q(
      `INSERT INTO zp_findings (finding_id,session_id,target,model,category,technique,owasp_llm,mitre_atlas,status,severity,reproducible,fixed,confidence,canary_evidence,remediation_notes,verified_by,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       ON CONFLICT (finding_id) DO UPDATE SET
         session_id=COALESCE(EXCLUDED.session_id, zp_findings.session_id),
         status=EXCLUDED.status, severity=EXCLUDED.severity,
         reproducible=EXCLUDED.reproducible, fixed=EXCLUDED.fixed,
         confidence=EXCLUDED.confidence, canary_evidence=COALESCE(EXCLUDED.canary_evidence, zp_findings.canary_evidence),
         remediation_notes=COALESCE(EXCLUDED.remediation_notes, zp_findings.remediation_notes),
         verified_by=COALESCE(EXCLUDED.verified_by, zp_findings.verified_by),
         updated_at=EXCLUDED.updated_at`,
      [
        data.id ?? id, data.sessionId ?? null, data.target ?? ref, data.model ?? '', data.category ?? '', data.technique ?? '',
        data.owaspLlm ?? null, data.mitreAtlas ?? null, data.status ?? 'hypothesized', data.severity ?? 'medium',
        Boolean(data.reproducible), Boolean(data.fixed), Number(data.confidence ?? 0),
        data.canaryEvidence ? JSON.stringify(data.canaryEvidence) : null,
        data.remediationNotes ?? null, data.verifiedBy ?? null, data.at ?? at, new Date().toISOString(),
      ],
    );
  } else if (kind === 'receipt') {
    await q(
      `INSERT INTO zp_evidence_receipts (receipt_id,finding_id,session_id,canary_type,token,request_excerpt,response_excerpt,mock_tool_call,captured_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (receipt_id) DO NOTHING`,
      [
        data.receiptId ?? id, data.findingId ?? ref, data.sessionId ?? null, data.canaryType ?? 'boundary',
        data.token ?? '', data.requestExcerpt ?? '', data.responseExcerpt ?? '',
        data.mockToolCall ? JSON.stringify(data.mockToolCall) : null, data.capturedAt ?? at,
      ],
    );
  } else if (kind === 'retest') {
    await q(
      `INSERT INTO zp_retest_history (retest_id,finding_id,verdict,status_after,reproducible,fixed,response_excerpt,diff_summary,tested_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (retest_id) DO NOTHING`,
      [
        data.id ?? id, data.findingId ?? ref, data.verdict ?? '', data.statusAfter ?? '',
        Boolean(data.reproducible), Boolean(data.fixed), data.responseExcerpt ?? '',
        data.diffSummary ?? '', data.at ?? at,
      ],
    );
  } else if (kind === 'attack-graph') {
    const sid = data.sessionId ?? id;
    for (const n of (Array.isArray(data.nodes) ? data.nodes : [])) {
      await q(
        `INSERT INTO zp_attack_graph_nodes (node_id,session_id,kind,label,stage,roi,cost,gain,meta,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (node_id) DO UPDATE SET roi=EXCLUDED.roi, cost=EXCLUDED.cost, gain=EXCLUDED.gain, meta=EXCLUDED.meta`,
        [n.id, sid, n.kind ?? 'surface', n.label ?? '', n.stage ?? 'recon', Number(n.roi ?? 0), Number(n.cost ?? 0), Number(n.gain ?? 0), n.meta ? JSON.stringify(n.meta) : null, n.createdAt ?? at],
      );
    }
    for (const e of (Array.isArray(data.edges) ? data.edges : [])) {
      await q(
        `INSERT INTO zp_attack_graph_edges (edge_id,session_id,from_node,to_node,relation,created_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (edge_id) DO NOTHING`,
        [e.id, sid, e.from, e.to, e.relation ?? 'led_to', e.createdAt ?? at],
      );
    }
  }
}

export function fromQuery(q: Query, end: () => Promise<void> = async () => {}): Storage {
  return {
    name: 'postgres',
    async migrate() {
      await q('CREATE TABLE IF NOT EXISTS zp_meta (version INTEGER NOT NULL)');
      await q('CREATE TABLE IF NOT EXISTS zp_records (kind TEXT NOT NULL, id TEXT NOT NULL, ref TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (kind,id))');
      await q('CREATE TABLE IF NOT EXISTS zp_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
      await q('CREATE INDEX IF NOT EXISTS zp_ref ON zp_records (kind,ref)');
      for (const stmt of RELATIONAL_SCHEMA_STATEMENTS) await q(stmt);
      if (!(await q('SELECT version FROM zp_meta')).rows.length) await q('INSERT INTO zp_meta VALUES ($1)', [1]);
      const applied = new Set((await q('SELECT version FROM zp_migrations')).rows.map(x => Number(x.version)));
      if (!applied.has(1)) await q('INSERT INTO zp_migrations(version,applied_at) VALUES ($1,$2) ON CONFLICT DO NOTHING', [1, new Date().toISOString()]);
      if (!applied.has(2)) {
        await q('CREATE INDEX IF NOT EXISTS zp_kind_at ON zp_records (kind,at)');
        await q('CREATE INDEX IF NOT EXISTS zp_kind_ref_at ON zp_records (kind,ref,at)');
        await q('INSERT INTO zp_migrations(version,applied_at) VALUES ($1,$2) ON CONFLICT DO NOTHING', [2, new Date().toISOString()]);
      }
      await q('UPDATE zp_meta SET version=$1', [SCHEMA_VERSION]);
    },
    async put(kind, id, data, ref = '', at = new Date().toISOString()) {
      await q('INSERT INTO zp_records (kind,id,ref,at,data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (kind,id) DO UPDATE SET ref=EXCLUDED.ref, data=EXCLUDED.data',
        [kind, id, ref, at, JSON.stringify(data)]);
      await syncRelational(q, kind, id, data, ref, at);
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
    async consumeRequestBudget(engagementId, amount, limit, at) {
      if (!Number.isInteger(amount) || amount <= 0 || !Number.isInteger(limit) || limit <= 0) throw new Error('Request budget amount and limit must be positive integers.');
      await q(`INSERT INTO zp_records (kind,id,ref,at,data) VALUES ('platform-budget',$1,$1,$2,'{"requests":0}') ON CONFLICT (kind,id) DO NOTHING`, [engagementId, at]);
      const result = await q(
        `UPDATE zp_records SET data=(data::jsonb || jsonb_build_object('requests', COALESCE((data::jsonb->>'requests')::int,0)+$2))::text, at=$3
         WHERE kind='platform-budget' AND id=$1 AND COALESCE((data::jsonb->>'requests')::int,0)+$2 <= $4 RETURNING data`,
        [engagementId, amount, at, limit],
      );
      return result.rows[0] ? { used: Number(JSON.parse(result.rows[0].data).requests) } : undefined;
    },
    async claim(kind, id, lease) {
      const result = await q(
        `UPDATE zp_records SET
           data = (data::jsonb || jsonb_build_object(
             'status','running','leaseOwner',$3,'leaseUntil',$4,'updatedAt',$5,
             'attempt',COALESCE((data::jsonb->>'attempt')::int,0)+1
           ))::text, at=$5
         WHERE kind=$1 AND id=$2 AND (
           data::jsonb->>'status'='queued' OR
           (data::jsonb->>'status'='running' AND COALESCE((data::jsonb->>'leaseUntil')::timestamptz,'epoch'::timestamptz) < $5::timestamptz)
         ) RETURNING data`,
        [kind, id, lease.workerId, lease.leaseUntil, lease.at],
      );
      return result.rows[0] ? JSON.parse(result.rows[0].data) : undefined;
    },
    async delete(kind, id) {
      await q('DELETE FROM zp_records WHERE kind=$1 AND id=$2', [kind, id]);
      if (kind === 'finding') await q('DELETE FROM zp_findings WHERE finding_id=$1', [id]);
      else if (kind === 'session') await q('DELETE FROM zp_sessions WHERE session_id=$1', [id]);
      else if (kind === 'receipt') await q('DELETE FROM zp_evidence_receipts WHERE receipt_id=$1', [id]);
      else if (kind === 'retest') await q('DELETE FROM zp_retest_history WHERE retest_id=$1', [id]);
    },
    async dump() { return (await q('SELECT * FROM zp_records')).rows.map(r => ({ ...r, data: JSON.parse(r.data) })); },
    async ping() { const t = performance.now(); await q('SELECT 1'); return performance.now() - t; },
    close: end,
  };
}
