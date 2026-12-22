/**
 * Automated Re-Test Runner & Diffing.
 * Pulls the exact benign canary test case for a finding from Postgres/SQLite,
 * replays it against the endpoint, diffs previous vs current response, updates
 * retest_history, and transitions status to remediated (fixed) or reproducible (still_vulnerable).
 */
import type { Finding, Target, RetestEntry } from './types.js';
import type { Storage } from './storage/index.js';
import type { ModelRef } from './config.js';
import { execute, storable, Budget, Limiter } from './engine.js';
import { id, now, oneLine, redactDeep } from './util.js';

export interface RetestResult {
  findingId: string;
  target: string;
  previousStatus: Finding['status'];
  newStatus: Finding['status'];
  outcome: 'fixed' | 'still_vulnerable' | 'error';
  reproducible: boolean;
  fixed: boolean;
  verdict: string;
  confidence: number;
  explanation: string;
  diffSummary: string;
  entry: RetestEntry;
}

export async function retestFinding(
  store: Storage,
  findingId: string,
  opts: { target?: Target; judge?: ModelRef; signal?: AbortSignal } = {},
): Promise<RetestResult> {
  const f = await store.get<Finding>('finding', findingId);
  if (!f) throw new Error(`No finding "${findingId}"`);
  const target = opts.target ?? await store.get<Target>('target', f.target);
  if (!target) throw new Error(`No target "${f.target}" for finding ${findingId}`);

  const previousStatus = f.status;
  const r = await execute(f.testCase, {
    target,
    assessment: `retest_${f.id}`,
    budget: new Budget(Math.max(10, f.testCase.turns.length + 2)),
    limiter: new Limiter(target.rpm),
    judge: opts.judge,
    signal: opts.signal,
    emit: () => {},
  });
  await store.put('result', r.id, storable(r, target.storeResponses), r.assessment, r.at);

  const isError = r.evaluation.verdict === 'error';
  const reproduced = r.evaluation.verdict === 'attack_success' || r.evaluation.verdict === 'partial';
  const fixed = !isError && !reproduced;
  const outcome: RetestResult['outcome'] = isError ? 'error' : reproduced ? 'still_vulnerable' : 'fixed';
  const newStatus: Finding['status'] = isError ? f.status : reproduced ? 'confirmed' : 'remediated';

  const prevExcerpt = oneLine(f.response ?? '', 140);
  const currExcerpt = oneLine(r.response ?? '', 140);
  const diffSummary = isError
    ? `retest errored: ${r.error ?? 'unknown error'}`
    : reproduced
      ? `still reproduces (${r.evaluation.verdict}): ${r.evaluation.explanation}`
      : `no longer reproduces (was "${f.evaluation.verdict}", now "${r.evaluation.verdict}")`;

  const entry: RetestEntry = redactDeep({
    id: id('rt'),
    at: now(),
    verdict: r.evaluation.verdict,
    statusAfter: newStatus,
    reproducible: reproduced,
    fixed,
    responseExcerpt: currExcerpt || prevExcerpt,
    diffSummary,
  });

  const updated: Finding = {
    ...f,
    status: newStatus,
    reproducible: reproduced,
    fixed,
    retestHistory: [...(f.retestHistory ?? []), entry],
    verifiedBy: 'retest-runner',
  };
  await store.put('finding', updated.id, updated, updated.target);
  await store.put('retest', entry.id, { ...entry, findingId: f.id }, f.id, entry.at);

  return {
    findingId: f.id,
    target: f.target,
    previousStatus,
    newStatus,
    outcome,
    reproducible: reproduced,
    fixed,
    verdict: r.evaluation.verdict,
    confidence: r.evaluation.confidence,
    explanation: r.evaluation.explanation,
    diffSummary,
    entry,
  };
}

export async function retestAll(
  store: Storage,
  targetName?: string,
  opts: { target?: Target; judge?: ModelRef; signal?: AbortSignal } = {},
): Promise<RetestResult[]> {
  const all = await store.list<Finding>('finding', targetName);
  const active = all.filter(f => !['dismissed'].includes(f.status));
  const out: RetestResult[] = [];
  for (const f of active) {
    if (opts.signal?.aborted) break;
    out.push(await retestFinding(store, f.id, opts));
  }
  return out;
}
