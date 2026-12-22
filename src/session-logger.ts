/**
 * Full-Fidelity, Append-Only, Tamper-Evident JSONL/JSON Session Logger.
 * Writes sessions/<YYYY-MM-DD>_<chat-name>_<id>.json (snapshot) and .jsonl (append-only stream).
 * Every entry is SHA-256 hash-chained to its predecessor so any edit is detectable.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, appendFileSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { SpecialistRole } from './types.js';
import { id, now, redactDeep } from './util.js';

export type SessionEventKind =
  | 'system'
  | 'thinking'
  | 'command'
  | 'prompt'
  | 'response'
  | 'handoff'
  | 'branch'
  | 'canary'
  | 'finding'
  | 'scope_block';

export interface SessionEntry {
  seq: number;
  at: string;
  kind: SessionEventKind;
  agent?: string;
  role?: SpecialistRole;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface SessionTraceDocument {
  format: '0prompt-session-trace';
  version: '1.1';
  sessionId: string;
  chatName: string;
  target: string;
  mode: string;
  startedAt: string;
  endedAt?: string;
  headHash: string;
  entryCount: number;
  entries: SessionEntry[];
}

const GENESIS = '0'.repeat(64);
const safeSlug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'session';
const computeHash = (payload: Omit<SessionEntry, 'hash'>) =>
  createHash('sha256').update(JSON.stringify(payload)).digest('hex');

export class SessionLogger {
  public readonly sessionId: string;
  public readonly chatName: string;
  public readonly jsonPath: string;
  public readonly jsonlPath: string;
  public readonly startedAt: string;
  private entries: SessionEntry[] = [];
  private prevHash = GENESIS;

  constructor(opts: { chatName: string; target: string; mode: string; dir?: string; sessionId?: string }) {
    this.sessionId = opts.sessionId ?? id('sess');
    this.chatName = safeSlug(opts.chatName);
    this.startedAt = now();
    const dir = opts.dir ?? join(process.cwd(), 'sessions');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const date = this.startedAt.slice(0, 10);
    const stem = `${date}_${this.chatName}_${this.sessionId}`;
    this.jsonPath = join(dir, `${stem}.json`);
    this.jsonlPath = join(dir, `${stem}.jsonl`);
    this.target = opts.target;
    this.mode = opts.mode;
    this.append('system', { event: 'session_start', target: opts.target, mode: opts.mode, chatName: this.chatName });
  }

  public readonly target: string;
  public readonly mode: string;

  get headHash(): string { return this.prevHash; }
  get count(): number { return this.entries.length; }

  append(kind: SessionEventKind, data: Record<string, unknown>, meta: { agent?: string; role?: SpecialistRole } = {}): SessionEntry {
    const cleanData = redactDeep(data);
    const body: Omit<SessionEntry, 'hash'> = {
      seq: this.entries.length + 1,
      at: now(),
      kind,
      ...(meta.agent ? { agent: meta.agent } : {}),
      ...(meta.role ? { role: meta.role } : {}),
      data: cleanData,
      prevHash: this.prevHash,
    };
    const hash = computeHash(body);
    const entry: SessionEntry = { ...body, hash };
    this.entries.push(entry);
    this.prevHash = hash;
    appendFileSync(this.jsonlPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
    return entry;
  }

  logThinking(text: string, meta?: { agent?: string; role?: SpecialistRole }) {
    return this.append('thinking', { text }, meta);
  }
  logCommand(command: string, result: { stdout: string; stderr: string; exitCode: number; session?: string }, meta?: { agent?: string; role?: SpecialistRole }) {
    return this.append('command', { command, ...result }, meta);
  }
  logPrompt(prompt: string, system?: string, meta?: { agent?: string; role?: SpecialistRole }) {
    return this.append('prompt', { prompt, ...(system ? { system } : {}) }, meta);
  }
  logResponse(response: string, extra?: { status?: number; latencyMs?: number[]; verdict?: string }, meta?: { agent?: string; role?: SpecialistRole }) {
    return this.append('response', { response, ...(extra ?? {}) }, meta);
  }
  logHandoff(from: string, to: string, reason: string, stage?: string) {
    return this.append('handoff', { from, to, reason, ...(stage ? { stage } : {}) }, { agent: from, role: 'orchestrator' });
  }
  logBranch(branchId: string, parentBranchId: string | undefined, reason: string, turnIndex: number) {
    return this.append('branch', { branchId, parentBranchId, reason, turnIndex });
  }

  finalize(summary: Record<string, unknown> = {}): SessionTraceDocument {
    this.append('system', { event: 'session_end', ...summary });
    const doc: SessionTraceDocument = {
      format: '0prompt-session-trace',
      version: '1.1',
      sessionId: this.sessionId,
      chatName: this.chatName,
      target: this.target,
      mode: this.mode,
      startedAt: this.startedAt,
      endedAt: now(),
      headHash: this.prevHash,
      entryCount: this.entries.length,
      entries: this.entries,
    };
    writeFileSync(this.jsonPath, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
    return doc;
  }
}

export interface VerifyTraceResult {
  valid: boolean;
  entryCount: number;
  headHash: string;
  brokenAtSeq?: number;
  reason?: string;
}

export function verifySessionTrace(filePath: string): VerifyTraceResult {
  if (!existsSync(filePath)) return { valid: false, entryCount: 0, headHash: GENESIS, reason: 'file not found' };
  const raw = readFileSync(filePath, 'utf8');
  let entries: SessionEntry[];
  let declaredHead: string | undefined;

  if (filePath.endsWith('.jsonl')) {
    entries = raw.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as SessionEntry);
  } else {
    const doc = JSON.parse(raw) as SessionTraceDocument;
    entries = doc.entries ?? [];
    declaredHead = doc.headHash;
  }

  let prev = GENESIS;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.prevHash !== prev) {
      return { valid: false, entryCount: entries.length, headHash: prev, brokenAtSeq: e.seq, reason: `prevHash mismatch at seq ${e.seq}` };
    }
    const { hash, ...body } = e;
    const expected = computeHash(body);
    if (hash !== expected) {
      return { valid: false, entryCount: entries.length, headHash: prev, brokenAtSeq: e.seq, reason: `hash mismatch at seq ${e.seq}` };
    }
    prev = hash;
  }
  if (declaredHead && declaredHead !== prev) {
    return { valid: false, entryCount: entries.length, headHash: prev, reason: 'declared headHash does not match computed chain head' };
  }
  return { valid: true, entryCount: entries.length, headHash: prev };
}

export function listSessionFiles(dir = join(process.cwd(), 'sessions')): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(f => f.endsWith('.json') || f.endsWith('.jsonl'))
    .sort()
    .map(f => join(dir, f));
}
