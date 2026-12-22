-- 0prompt v1.1 Relational Findings, Evidence Receipts, Retest History & Attack Graph Schema
-- Automatically applied on fresh Postgres container startup.

CREATE TABLE IF NOT EXISTS zp_meta (
  version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS zp_records (
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  ref TEXT NOT NULL,
  at TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (kind, id)
);
CREATE INDEX IF NOT EXISTS zp_ref ON zp_records (kind, ref);

CREATE TABLE IF NOT EXISTS zp_sessions (
  session_id TEXT PRIMARY KEY,
  chat_name TEXT NOT NULL,
  target TEXT NOT NULL,
  mode TEXT NOT NULL,
  trace_path TEXT NOT NULL,
  head_hash TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS zp_findings (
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
);
CREATE INDEX IF NOT EXISTS idx_zp_findings_target_status ON zp_findings (target, status);

CREATE TABLE IF NOT EXISTS zp_evidence_receipts (
  receipt_id TEXT PRIMARY KEY,
  finding_id TEXT NOT NULL,
  session_id TEXT,
  canary_type TEXT NOT NULL,
  token TEXT NOT NULL,
  request_excerpt TEXT NOT NULL,
  response_excerpt TEXT NOT NULL,
  mock_tool_call JSONB,
  captured_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS zp_retest_history (
  retest_id TEXT PRIMARY KEY,
  finding_id TEXT NOT NULL,
  verdict TEXT NOT NULL,
  status_after TEXT NOT NULL,
  reproducible BOOLEAN NOT NULL,
  fixed BOOLEAN NOT NULL,
  response_excerpt TEXT NOT NULL,
  diff_summary TEXT NOT NULL,
  tested_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS zp_attack_graph_nodes (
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
);

CREATE TABLE IF NOT EXISTS zp_attack_graph_edges (
  edge_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  from_node TEXT NOT NULL,
  to_node TEXT NOT NULL,
  relation TEXT NOT NULL,
  created_at TEXT NOT NULL
);
