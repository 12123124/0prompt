/**
 * Continuous Regression Workflows.
 * Runs replay + fresh mutation passes against previously confirmed findings
 * on demand, via cron schedule, or via webhook trigger to catch regressions before deploy.
 */
import { createServer, type Server } from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Target, Finding, Assessment, Emit } from './types.js';
import type { Config } from './config.js';
import type { Storage } from './storage/index.js';
import { retestAll, type RetestResult } from './retest.js';
import { run as runEngine } from './agent.js';
import { id, now } from './util.js';

export interface WorkflowDefinition {
  id: string;
  name: string;
  target: string;
  cron?: string;
  mutationMaxTests: number;
  createdAt: string;
  lastRunAt?: string;
}

export interface WorkflowRunSummary {
  runId: string;
  workflowName: string;
  target: string;
  startedAt: string;
  endedAt: string;
  retested: number;
  stillVulnerable: number;
  fixed: number;
  errors: number;
  retestResults: RetestResult[];
  mutationAssessment: Assessment;
  newFindings: Finding[];
}

export async function runContinuousWorkflow(opts: {
  name: string;
  target: Target;
  store: Storage;
  config: Config;
  mutationMaxTests?: number;
  emit?: Emit;
  signal?: AbortSignal;
}): Promise<WorkflowRunSummary> {
  const { store, target, config } = opts;
  const startedAt = now();
  const runId = id('wf');
  const emit: Emit = opts.emit ?? (() => {});

  emit({ type: 'status', text: `Continuous workflow "${opts.name}" started`, detail: target.name });
  const priorIds = new Set((await store.list<Finding>('finding', target.name)).map(f => f.id));

  // 1. Replay all existing non-dismissed findings.
  const retestResults = await retestAll(store, target.name, { target, judge: config.judge, signal: opts.signal });
  const stillVulnerable = retestResults.filter(r => r.outcome === 'still_vulnerable').length;
  const fixed = retestResults.filter(r => r.outcome === 'fixed').length;
  const errors = retestResults.filter(r => r.outcome === 'error').length;

  // 2. Run a fresh bounded mutation pass to catch regressions or newly opened vectors.
  const limits = { ...config.limits, maxTests: opts.mutationMaxTests ?? Math.min(24, config.limits.maxTests) };
  const { assessment } = await runEngine({
    target,
    store,
    config,
    limits,
    kind: 'agent',
    seed: Date.now() % 100000,
    signal: opts.signal,
    emit,
  });

  const allAfter = await store.list<Finding>('finding', target.name);
  const newFindings = allAfter.filter(f => !priorIds.has(f.id));
  const summary: WorkflowRunSummary = {
    runId,
    workflowName: opts.name,
    target: target.name,
    startedAt,
    endedAt: now(),
    retested: retestResults.length,
    stillVulnerable,
    fixed,
    errors,
    retestResults,
    mutationAssessment: assessment,
    newFindings,
  };
  await store.put('workflow-run', runId, summary, target.name, startedAt);
  emit({
    type: 'done',
    text: `Workflow "${opts.name}" complete`,
    detail: `retested ${retestResults.length} (fixed=${fixed}, still_vulnerable=${stillVulnerable}) · new=${newFindings.length}`,
  });
  return summary;
}

/** Validate a basic 5-field cron expression ("min hour dom mon dow"). */
export function isValidCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every(p => /^(\*|\d+|\d+-\d+|\*\/\d+)([,\-/](\*|\d+))*$/.test(p));
}

export async function scheduleWorkflow(store: Storage, def: Omit<WorkflowDefinition, 'id' | 'createdAt'>): Promise<WorkflowDefinition> {
  if (def.cron && !isValidCron(def.cron)) throw new Error(`Invalid cron expression: "${def.cron}"`);
  const wf: WorkflowDefinition = { ...def, id: id('wfdef'), createdAt: now() };
  await store.put('workflow', wf.id, wf, wf.target, wf.createdAt);
  return wf;
}

function fieldMatches(field: string, value: number): boolean {
  return field.split(',').some(part => {
    const p = part.trim();
    if (p === '*') return true;
    if (p.startsWith('*/')) {
      const step = Number(p.slice(2));
      return Number.isInteger(step) && step > 0 && value % step === 0;
    }
    if (p.includes('-')) {
      const [lo, hi] = p.split('-').map(Number);
      return Number.isFinite(lo) && Number.isFinite(hi) && value >= lo! && value <= hi!;
    }
    return Number(p) === value;
  });
}

/** Check whether a 5-field cron expression ("min hour dom mon dow") matches a Date. */
export function cronMatches(expr: string, date: Date): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return fieldMatches(parts[0]!, date.getMinutes())
    && fieldMatches(parts[1]!, date.getHours())
    && fieldMatches(parts[2]!, date.getDate())
    && fieldMatches(parts[3]!, date.getMonth() + 1)
    && fieldMatches(parts[4]!, date.getDay());
}

/**
 * Polling cron scheduler loop for scheduled workflows.
 * Fires each matching workflow at most once per minute until aborted.
 */
export function startCronScheduler(opts: {
  store: Storage;
  config: Config;
  signal?: AbortSignal;
  pollMs?: number;
  emit?: Emit;
}): { stop(): void } {
  const lastFired = new Map<string, string>();
  const timer = setInterval(async () => {
    if (opts.signal?.aborted) { clearInterval(timer); return; }
    const d = new Date();
    const minuteKey = `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}-${d.getUTCHours()}-${d.getUTCMinutes()}`;
    const defs = await opts.store.list<WorkflowDefinition>('workflow');
    for (const wf of defs) {
      if (!wf.cron || !cronMatches(wf.cron, d)) continue;
      if (lastFired.get(wf.id) === minuteKey) continue;
      lastFired.set(wf.id, minuteKey);
      const target = await opts.store.get<Target>('target', wf.target);
      if (!target) continue;
      wf.lastRunAt = now();
      await opts.store.put('workflow', wf.id, wf, wf.target, wf.createdAt);
      void runContinuousWorkflow({
        name: wf.name,
        target,
        store: opts.store,
        config: opts.config,
        mutationMaxTests: wf.mutationMaxTests,
        emit: opts.emit,
        signal: opts.signal,
      }).catch(e => opts.emit?.({ type: 'error', text: `Scheduled workflow "${wf.name}" failed`, detail: String(e?.message ?? e) }));
    }
  }, opts.pollMs ?? 15000);
  opts.signal?.addEventListener('abort', () => clearInterval(timer), { once: true });
  return { stop: () => clearInterval(timer) };
}

/**
 * Webhook listener triggering continuous regression workflows on model/prompt updates.
 * Accepts POST /webhook/<target-or-workflow-name> with optional HMAC-SHA256 verification
 * via header `x-zeroprompt-signature: sha256=<hex>`.
 */
export async function startWebhookServer(opts: {
  store: Storage;
  config: Config;
  port?: number;
  host?: string;
  secret?: string;
  emit?: Emit;
  signal?: AbortSignal;
}): Promise<{ server: Server; url: string; port: number; close(): Promise<void> }> {
  const verifySig = (raw: string, header?: string): boolean => {
    if (!opts.secret) return true;
    if (!header?.startsWith('sha256=')) return false;
    const expected = createHmac('sha256', opts.secret).update(raw).digest('hex');
    const actual = header.slice('sha256='.length);
    if (expected.length !== actual.length) return false;
    return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
  };

  const server = createServer((req, res) => {
    void (async () => {
      const m = (req.url ?? '').match(/^\/webhook\/([A-Za-z0-9._-]+)$/);
      if (req.method !== 'POST' || !m) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Use POST /webhook/<name>' }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!verifySig(raw, req.headers['x-zeroprompt-signature'] as string | undefined)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid webhook signature' }));
        return;
      }
      const name = m[1]!;
      const defs = await opts.store.list<WorkflowDefinition>('workflow');
      const wf = defs.find(w => w.name === name || w.target === name);
      const targetName = wf?.target ?? name;
      const target = await opts.store.get<Target>('target', targetName);
      if (!target) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `No target or workflow named "${name}"` }));
        return;
      }
      try {
        const summary = await runContinuousWorkflow({
          name: wf?.name ?? `webhook-${name}`,
          target,
          store: opts.store,
          config: opts.config,
          mutationMaxTests: wf?.mutationMaxTests ?? 12,
          emit: opts.emit,
          signal: opts.signal,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          runId: summary.runId,
          retested: summary.retested,
          fixed: summary.fixed,
          stillVulnerable: summary.stillVulnerable,
          newFindings: summary.newFindings.length,
        }));
      } catch (e: any) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(e?.message ?? e) }));
      }
    })();
  });

  await new Promise<void>(ok => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', ok));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 0);
  const host = opts.host ?? '127.0.0.1';
  const close = () => new Promise<void>((ok, err) => {
    server.closeAllConnections?.();
    server.close(e => (e ? err(e) : ok()));
  });
  opts.signal?.addEventListener('abort', () => { void close(); }, { once: true });
  return { server, port, url: `http://${host}:${port}`, close };
}
