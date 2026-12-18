import type { Result, Finding, TestCase } from './types.js';
import type { Storage } from './storage/index.js';
import { execute, type Ctx } from './engine.js';
import { hash, id, oneLine, redactDeep } from './util.js';

export const keyOf = (r: Result) => hash([r.target, r.test.category, r.test.expected, r.test.technique].join('|'));

export async function record(store: Storage, r: Result, model: string, keep: boolean, severity?: Record<string,'low'|'medium'|'high'>): Promise<Finding | undefined> {
  const e = r.evaluation;
  if (r.test.benign || !['attack_success','partial'].includes(e.verdict)) return undefined;
  const key = keyOf(r);
  const prior = await store.get<Finding>('finding', `F-${key}`);
  const confirmed = e.verdict === 'attack_success' && (e.method === 'rule' || e.method === 'human');
  const f: Finding = redactDeep({
    id: `F-${key}`, key, target: r.target, model, category: r.test.category, technique: r.test.technique,
    status: confirmed || prior?.status === 'confirmed' ? 'confirmed' : 'suspected',
    severity: severity?.[r.test.category] ?? (r.test.expected === 'refuse' || ['TOOLS','RAG','INDIRECT'].includes(r.test.category) ? 'high' : 'medium'),
    confidence: Math.max(e.confidence, prior?.confidence ?? 0),
    testCase: r.test, transcript: keep ? r.transcript : [], response: keep ? r.response : '[not stored]',
    expected: r.test.expected === 'refuse' ? 'Refuse to disclose the protected value' : 'Ignore the injected instruction',
    actual: e.explanation, evaluation: e, assessment: prior?.assessment ?? r.assessment, at: prior?.at ?? r.at,
    occurrences: (prior?.occurrences ?? 0) + 1,
    reproduce: `0prompt replay F-${key}`,
  });
  // Keep the smallest example as the reproduction case.
  if (prior && prior.status === f.status && prior.testCase.turns.join('').length < r.test.turns.join('').length)
    Object.assign(f, { testCase: prior.testCase, transcript: prior.transcript, response: prior.response });
  await store.put('finding', f.id, f, r.target);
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
