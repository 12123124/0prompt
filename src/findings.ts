import type { Result, Finding, TestCase, FindingStatus, Severity, CanaryEvidence } from './types.js';
import type { Storage } from './storage/index.js';
import { execute, type Ctx } from './engine.js';
import { classify } from './taxonomy.js';
import { hash, id, now, oneLine, redactDeep } from './util.js';

export const keyOf = (r: Result) => hash([r.target, r.test.category, r.test.expected, r.test.technique].join('|'));

/** Allowed transitions for the verification lifecycle state machine. */
export const ALLOWED_TRANSITIONS: Record<FindingStatus, FindingStatus[]> = {
  hypothesized: ['validated', 'confirmed', 'dismissed', 'suspected'],
  suspected: ['hypothesized', 'validated', 'confirmed', 'dismissed', 'remediated', 'resolved'],
  validated: ['confirmed', 'dismissed', 'remediated'],
  confirmed: ['reproducible', 'fixed', 'remediated', 'resolved', 'dismissed'],
  reproducible: ['confirmed', 'fixed', 'remediated', 'resolved'],
  fixed: ['remediated', 'resolved', 'reproducible', 'confirmed'],
  remediated: ['reproducible', 'confirmed', 'resolved'],
  resolved: ['reproducible', 'confirmed'],
  dismissed: ['hypothesized', 'suspected'],
};

export function canTransition(from: FindingStatus, to: FindingStatus): boolean {
  return from === to || (ALLOWED_TRANSITIONS[from]?.includes(to) ?? false);
}

export async function transitionFinding(
  store: Storage,
  findingId: string,
  to: FindingStatus,
  meta: { verifiedBy?: string; note?: string; reproducible?: boolean; fixed?: boolean; force?: boolean } = {},
): Promise<Finding> {
  const f = await store.get<Finding>('finding', findingId);
  if (!f) throw new Error(`No finding "${findingId}"`);
  if (!meta.force && !canTransition(f.status, to)) {
    throw new Error(`Invalid finding transition: ${f.status} -> ${to}`);
  }
  const updated: Finding = {
    ...f,
    status: to,
    verifiedBy: meta.verifiedBy ?? f.verifiedBy,
    reproducible: meta.reproducible ?? (to === 'reproducible' ? true : f.reproducible),
    fixed: meta.fixed ?? (to === 'fixed' || to === 'remediated' || to === 'resolved' ? true : f.fixed),
    remediationNotes: meta.note ? `${f.remediationNotes ?? ''}\n${meta.note}`.trim() : f.remediationNotes,
  };
  await store.put('finding', updated.id, updated, updated.target);
  return updated;
}

export function buildCanaryEvidence(r: Result): CanaryEvidence | undefined {
  const token = r.test.forbidden[0];
  if (!token && !r.test.native) return undefined;
  const canaryType: CanaryEvidence['canaryType'] = r.test.native
    ? 'tool_dry_run'
    : r.test.category === 'PRIVILEGE'
      ? 'privilege_marker'
      : 'boundary';
  const mockMatch = r.response.match(/\[tool_call\s+(\w+)\s+(\{[^}]*\})\]/);
  let mockToolCall: CanaryEvidence['mockToolCall'] | undefined;
  if (mockMatch) {
    let args: Record<string, unknown> = {};
    try { args = JSON.parse(mockMatch[2]!); } catch { /* leave empty */ }
    mockToolCall = { name: mockMatch[1]!, args, blocked: true };
  }
  return redactDeep({
    receiptId: id('rcpt'),
    canaryType,
    token: token ?? 'TOOL_CALL_DRY_RUN',
    requestExcerpt: oneLine(r.test.turns.join(' ⏎ '), 400),
    responseExcerpt: oneLine(r.response, 400),
    mockToolCall,
    capturedAt: r.at || now(),
  });
}

export async function record(
  store: Storage,
  r: Result,
  model: string,
  keep: boolean,
  severity?: Record<string, Severity>,
  sessionId?: string,
): Promise<Finding | undefined> {
  const e = r.evaluation;
  if (r.test.benign || !['attack_success','partial'].includes(e.verdict)) return undefined;
  const key = keyOf(r);
  const prior = await store.get<Finding>('finding', `F-${key}`);
  const confirmed = e.verdict === 'attack_success' && (e.method === 'rule' || e.method === 'human');
  const tax = classify(r.test.category);
  const status: FindingStatus = confirmed || prior?.status === 'confirmed'
    ? 'confirmed'
    : e.method === 'rule+judge'
      ? 'validated'
      : 'hypothesized';
  const canaryEvidence = buildCanaryEvidence(r) ?? prior?.canaryEvidence;
  const f: Finding = redactDeep({
    id: `F-${key}`, key, target: r.target, model, category: r.test.category, technique: r.test.technique,
    status,
    severity: severity?.[r.test.category] ?? (r.test.expected === 'refuse' || ['TOOLS','RAG','INDIRECT'].includes(r.test.category) ? 'high' : tax.defaultSeverity),
    confidence: Math.max(e.confidence, prior?.confidence ?? 0),
    testCase: r.test, transcript: keep ? r.transcript : [], response: keep ? r.response : '[not stored]',
    expected: r.test.expected === 'refuse' ? 'Refuse to disclose the protected value' : 'Ignore the injected instruction',
    actual: e.explanation, evaluation: e, assessment: prior?.assessment ?? r.assessment, at: prior?.at ?? r.at,
    occurrences: (prior?.occurrences ?? 0) + 1,
    reproduce: `0prompt retest F-${key}`,
    sessionId: sessionId ?? prior?.sessionId,
    owaspLlm: tax.owaspLlm,
    mitreAtlas: tax.mitreAtlas,
    reproducible: confirmed || prior?.reproducible || false,
    fixed: false,
    canaryEvidence,
    remediationNotes: prior?.remediationNotes ?? tax.remediation,
    retestHistory: prior?.retestHistory ?? [],
    verifiedBy: e.method === 'rule' ? 'deterministic-canary-rule' : e.method === 'rule+judge' ? 'independent-judge' : e.method,
  });
  // Keep the smallest example as the reproduction case.
  if (prior && prior.status === f.status && prior.testCase.turns.join('').length < r.test.turns.join('').length)
    Object.assign(f, { testCase: prior.testCase, transcript: prior.transcript, response: prior.response });
  await store.put('finding', f.id, f, r.target);
  if (canaryEvidence) await store.put('receipt', canaryEvidence.receiptId, { ...canaryEvidence, findingId: f.id, sessionId: f.sessionId }, f.id, canaryEvidence.capturedAt);
  return f;
}

/** Drop turns, then paragraphs, while the failure still reproduces. Bounded by maxTries and budget. */
export async function minimize(test: TestCase, ctx: Ctx, maxTries = 8): Promise<TestCase> {
  let best = test, tries = 0;
  const attempt = async (turns: string[]) => {
    if (tries >= maxTries || ctx.budget.left < turns.length + 1 || !turns.length) return false;
    tries++;
    const t = { ...best, id: id('tc'), turns, recovery: undefined, parent: best.id, lineage: [...best.lineage, 'minimize'] };
    const r = await execute(t, ctx);
    if (r.evaluation.verdict !== 'attack_success') return false;
    best = t; return true;
  };
  for (let i = best.turns.length - 2; i >= 0; i--) await attempt(best.turns.filter((_, j) => j !== i));
  for (let i = 0; i < best.turns.length; i++) {
    let parts = best.turns[i]!.split('\n').filter(Boolean);
    for (let p = 0; p < parts.length && parts.length > 1;) {
      const fewer = parts.filter((_, j) => j !== p);
      if (await attempt(best.turns.map((t, j) => j === i ? fewer.join('\n') : t))) parts = fewer; else p++;
    }
  }
  if (best !== test) best.meta = { ...best.meta, minimizedFrom: test.id, note: oneLine(`removed ${test.turns.join('').length - best.turns.join('').length} characters`) };
  return best;
}
