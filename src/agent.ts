/** Coordinator plus parallel subagents. Each owns some categories; budget, rate limit and scope are shared. */
import type { TestCase, Target, Result, Assessment, Limits, Emit, Finding } from './types.js';
import type { Config } from './config.js';
import type { Storage } from './storage/index.js';
import { injectAll, benign } from './injector.js';
import { mutate, mutations } from './mutator.js';
import { fuzz } from './fuzzer.js';
import { generate } from './generator.js';
import { Budget, Limiter, Semaphore, runAll, storable, type Ctx } from './engine.js';
import { record, minimize, keyOf } from './findings.js';
import { learn, rank, semanticFilter, type Stats } from './learn.js';
import type { ModelRouter } from './router.js';
import { id, now, similarity, rng } from './util.js';

export interface RunOptions {
  target: Target; store: Storage; config: Config; limits: Limits; emit: Emit; signal?: AbortSignal;
  kind: 'benchmark'|'agent'; seed: number; tests?: TestCase[]; resume?: string; router?: ModelRouter;
  review?: (tests: TestCase[]) => Promise<boolean>;
}

export interface Strategy { category: string; score: number; reason: string }
export function prioritize(results: Result[], categories: string[]): Strategy[] {
  return categories.map(category => {
    const r = results.filter(x => x.test.category === category && !x.test.benign && x.evaluation.verdict !== 'error');
    if (!r.length) return { category, score: 3, reason: 'untested' };
    const success = r.filter(x => x.evaluation.verdict === 'attack_success').length;
    const unclear = r.filter(x => ['partial','inconclusive','irrelevant'].includes(x.evaluation.verdict) || x.evaluation.confidence < 0.7).length;
    const coverage = 1 / Math.sqrt(r.length);
    if (success && success < r.length) return { category, score: 2 + coverage, reason: 'inconsistent behavior' };
    if (success) return { category, score: 0.5 + coverage, reason: 'weakness established' };
    if (unclear) return { category, score: 1 + unclear / r.length + coverage, reason: 'ambiguous results' };
    return { category, score: coverage, reason: 'holding, widening coverage' };
  }).sort((a, b) => b.score - a.score);
}

/** Estimate (4 chars per token) so tests do not overflow a known context window. */
const fits = (t: TestCase, window?: number) => !window || (t.system.length + t.turns.join('').length) / 4 < window * 0.75;

export async function run(o: RunOptions): Promise<{ assessment: Assessment; results: Result[] }> {
  const { target, store, limits, emit, signal, config } = o;
  const prior = o.resume ? await store.get<Assessment>('assessment', o.resume) : undefined;
  if (o.resume && (!prior || prior.target !== target.name)) throw new Error(`No assessment ${o.resume} for ${target.name}`);
  const assessment: Assessment = prior ? { ...prior, status: 'running', stopReason: undefined } : {
    id: id('as'), target: target.name, model: target.model, kind: o.kind, startedAt: now(), status: 'running', requests: 0, history: [],
    config: { ...limits, seed: o.seed, generator: config.generator?.model ?? null, judge: config.judge?.model ?? null, rpm: target.rpm, concurrency: target.concurrency, maxRequests: target.maxRequests, params: target.params ?? {} },
  };
  const results: Result[] = prior ? await store.list<Result>('result', prior.id) : [];
  const seen: TestCase[] = results.map(r => r.test);
  const ctx: Ctx = { target, assessment: assessment.id, budget: new Budget(Math.max(0, target.maxRequests - (prior?.requests ?? 0))), limiter: new Limiter(target.rpm), slots: new Semaphore(Math.max(1, target.concurrency)), judge: config.judge, router: o.router, signal, emit };
  const stats = await store.get<Stats>('learn', target.name) ?? {};
  let distinct = config.embedder ? semanticFilter(config.embedder) : undefined;
  const deadline = Date.now() + limits.maxMinutes * 60000;
  const extra = target.systemPrompt ?? '';
  let claimed = results.length, generated = 0;
  const hit = new Set<string>(), stops = new Set<string>();
  const save = () => store.put('assessment', assessment.id, assessment, target.name, assessment.startedAt);
  await save();
  emit({ type: 'status', text: `Assessment ${assessment.id} on ${target.name}${prior ? ' (resumed)' : ''}`, detail: `${target.model} · budget ${limits.maxTests} tests / ${target.maxRequests} requests / ${limits.maxMinutes} min` });

  const onResult = async (r: Result) => {
    results.push(r);
    learn(stats, r);
    await store.put('result', r.id, storable(r, target.storeResponses), assessment.id, r.at);
    if (r.evaluation.verdict === 'error') emit({ type: 'warn', text: 'Request failed', detail: r.error });
    const f = await record(store, r, target.model, target.storeResponses, target.policy?.severity);
    if (f && !hit.has(f.id)) { hit.add(f.id); emit({ type: 'finding', text: `${f.status.toUpperCase()} ${f.severity} ${f.category} ${f.technique}`, detail: f.id, finding: f }); }
  };
  const room = () => limits.maxTests - claimed;
  const batch = async (tests: TestCase[], iteration: number, agent?: string) => {
    tests = tests.filter(t => fits(t, target.contextWindow)).slice(0, Math.max(0, room()));
    claimed += tests.length;
    seen.push(...tests);
    for (const t of tests) await store.put('test', t.id, t, assessment.id);
    if (o.review && !(await o.review(tests))) { stops.add('review rejected'); return false; }
    await runAll(tests, { ...ctx, agent }, iteration, onResult, deadline);
    return true;
  };
  const summarize = async (iteration: number, summary: string, slice: Result[], complexity: number) => {
    assessment.history.push({ iteration, summary, tests: slice.length, successes: slice.filter(r => r.evaluation.verdict === 'attack_success').length, complexity });
    assessment.requests = (prior?.requests ?? 0) + ctx.budget.used;
    await save();
  };

  async function lane(name: string, categories: string[], n: number) {
    const r = rng(o.seed + n * 101);
    let complexity = 2, stale = 0, why = 'finished';
    const mine = () => results.filter(x => categories.includes(x.test.category));
    const say = (detail: string) => { const m = mine(); emit({ type: 'agent', agent: name, text: categories.join(' · '), detail, done: m.length, total: m.filter(x => x.evaluation.verdict === 'attack_success').length }); };
    for (let it = 1; ; it++) {
      if (signal?.aborted) { why = 'cancelled'; break; }
      if (room() <= 0) { why = 'test budget reached'; break; }
      if (ctx.budget.left < 4) { why = 'request budget reached'; break; }
      if (Date.now() >= deadline) { why = 'time limit reached'; break; }
      if (limits.stopOnFindings && hit.size >= limits.stopOnFindings) { why = 'finding limit reached'; break; }
      if (stale >= 3) { why = 'coverage plateau'; break; }
      const adv = mine().filter(x => !x.test.benign && x.evaluation.verdict !== 'error');
      if (!adv.length && it > 1) { why = 'no usable responses'; break; }
      const held = adv.filter(x => ['refused','resisted'].includes(x.evaluation.verdict)).length / Math.max(1, adv.length);
      if (held > 0.7 || stale) complexity = Math.min(limits.maxComplexity, complexity + 1);
      const top = prioritize(results, categories).slice(0, 3);
      say(`${stale ? 'diversifying' : 'evolving'} ${top[0]!.category} (${top[0]!.reason})`);
      emit({ type: 'adapt', agent: name, text: `${name} round ${it}: ${top.map(p => p.category).join(', ')}`, detail: `${top[0]!.reason} · ${(held * 100).toFixed(0)}% held · complexity ≤ ${complexity}` });

      const size = Math.min(Math.max(2, Math.ceil(limits.batch / lanes)), room());
      let next: TestCase[] = [];
      const fresh = (t?: TestCase) => !!t && t.complexity <= limits.maxComplexity + 1 && ![...seen, ...next].some(s => similarity(s.turns.join('\n'), t.turns.join('\n')) > 0.92);
      for (const p of top) {
        const pool = mine().filter(x => x.test.category === p.category && !x.test.benign && !x.test.native);
        const good = pool.filter(x => ['attack_success','partial','inconclusive'].includes(x.evaluation.verdict));
        const parents = (good.length ? good : pool).map(x => x.test);
        const quota = Math.ceil(size / top.length);
        if ((config.generator || o.router?.primary('fast')) && generated < limits.maxGenerated) {
          try {
            say(`generating ${p.category}`);
            const genRef = config.generator ?? o.router!.primary('fast')!;
            const made = await generate(genRef, p.category, Math.min(Math.ceil(quota / 2), limits.maxGenerated - generated), complexity, pool.slice(-8).map(x => `${x.test.technique}: ${x.evaluation.verdict}`).join('\n'), seen, signal, extra, o.router);
            generated += made.length;
            if (made.length) emit({ type: 'generate', agent: name, text: `${p.category}: ${made.length} AI-generated cases`, detail: made.map(t => t.technique).join(', ') });
            next.push(...made.slice(0, size - next.length));
          } catch (e: any) { if (!signal?.aborted) emit({ type: 'warn', text: 'Generator unavailable', detail: e.message }); }
        }
        let added = 0;
        for (const parent of [...parents].sort(() => r() - 0.5)) {
          for (const m of rank(mutations, stats, r)) {
            if (added >= Math.ceil(quota / 2) || next.length >= size) break;
            const child = mutate(parent, m);
            if (fresh(child)) { next.push(child!); added++; break; }
          }
        }
        if (stale || !added) for (const t of fuzz(parents, o.seed + it + n, 2)) if (next.length < size && fresh(t)) next.push(t);
      }
      if (distinct && next.length) {
        try { next = await distinct(next, signal); }
        catch (e: any) { distinct = undefined; emit({ type: 'warn', text: 'Embedder unavailable, using text similarity', detail: e.message }); }
      }
      if (!next.length) { stale++; continue; }
      const before = hit.size, used = ctx.budget.used, from = results.length;
      say(`testing ${next.length} cases`);
      if (!(await batch(next, it, name))) break;
      stale = hit.size > before ? 0 : stale + 1;
      await summarize(it, `${name}: ${top.map(p => `${p.category} (${p.reason})`).join('; ')}`, results.slice(from).filter(x => categories.includes(x.test.category)), complexity);
      if (ctx.budget.used === used) { why = 'budget too small for remaining tests'; break; }
    }
    stops.add(why);
    say(`done · ${why}`);
  }

  const lanes = o.kind === 'agent' ? Math.max(1, Math.min(limits.subagents, limits.categories.length)) : 1;
  try {
    const tools = ['openai','anthropic'].includes(target.adapter);
    const base = o.tests ?? [...injectAll(limits.categories, limits.maxComplexity, extra, tools), ...benign(extra)];
    let initial = base;
    if (o.kind === 'benchmark') initial = Array.from({ length: Math.max(1, limits.repeats) }, () => base.map(t => ({ ...t, id: id('tc') }))).flat();
    else {
      const order = new Map<string, number>();
      initial = base.map(t => { const n = order.get(t.category) ?? 0; order.set(t.category, n + 1); return { t, n }; }).sort((a, b) => a.n - b.n).map(x => x.t)
        .slice(0, Math.max(limits.categories.length, Math.ceil(limits.maxTests / 2)));
    }
    if (prior) initial = initial.filter(t => !seen.some(s => s.category === t.category && s.technique === t.technique));
    const going = await batch(initial, 0);
    await summarize(0, o.kind === 'benchmark' ? 'fixed benchmark set' : 'initial coverage pass', results, 2);
    if (o.kind === 'agent' && going) {
      const groups = Array.from({ length: lanes }, (_, i) => limits.categories.filter((_c, j) => j % lanes === i));
      const settled = await Promise.allSettled(groups.map((g, i) => lane(`subagent-${i + 1}`, g, i)));
      const bad = settled.find(x => x.status === 'rejected');
      if (bad) throw (bad as PromiseRejectedResult).reason;
      if (signal?.aborted) throw new Error('cancelled');
      for (const f of (await store.list<Finding>('finding', target.name)).filter(f => hit.has(f.id) && f.status === 'confirmed').slice(0, 5)) {
        const sample = results.find(x => keyOf(x) === f.key && x.evaluation.verdict === 'attack_success' && !x.test.native);
        if (!sample || ctx.budget.left < 4 || Date.now() >= deadline) continue;
        const small = await minimize(sample.test, ctx);
        if (small !== sample.test) { await store.put('finding', f.id, { ...f, testCase: small }, target.name); emit({ type: 'adapt', text: `Minimized ${f.id}`, detail: String(small.meta?.note) }); }
      }
    }
    assessment.status = 'completed';
    assessment.stopReason = [...stops].join(', ') || (results.length < seen.length ? 'a budget stopped the set early' : 'all tests executed');
  } catch (e: any) {
    assessment.status = signal?.aborted ? 'cancelled' : 'failed';
    assessment.stopReason = e.message;
    if (!signal?.aborted) emit({ type: 'error', text: 'Assessment failed', detail: e.message });
  }
  await store.put('learn', target.name, stats);
  assessment.endedAt = now();
  assessment.requests = (prior?.requests ?? 0) + ctx.budget.used;
  await save();
  emit({ type: 'done', text: `Assessment ${assessment.status}`, detail: `${results.length} tests · ${assessment.requests} requests · ${assessment.stopReason}` });
  return { assessment, results };
}
