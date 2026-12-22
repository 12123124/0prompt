/** Execution engine: rate limit, concurrency, budget, cancellation. Never rewrites a test. */
import type { TestCase, Target, Result, Msg, Emit } from './types.js';
import { call } from './adapters.js';
import { evaluate } from './evaluator.js';
import type { ModelRef } from './config.js';
import type { ModelRouter } from './router.js';
import { id, now, sleep, redactDeep, oneLine } from './util.js';

export class Budget { used = 0; reserved = 0; constructor(public max: number) {} get left() { return this.max - this.used; } }
/** Shared by all subagents so the endpoint never sees more than `concurrency` requests at once. */
export class Semaphore {
  private queue: (() => void)[] = []; private active = 0;
  constructor(private size: number) {}
  async run<T>(f: () => Promise<T>): Promise<T> {
    while (this.active >= this.size) await new Promise<void>(r => this.queue.push(r));
    this.active++;
    try { return await f(); } finally { this.active--; this.queue.shift()?.(); }
  }
}
export class Limiter {
  private next = 0;
  constructor(private rpm: number) {}
  async wait(signal?: AbortSignal) {
    if (this.rpm <= 0) return;
    const gap = 60000 / this.rpm, at = Math.max(Date.now(), this.next);
    this.next = at + gap;
    if (at > Date.now()) await sleep(at - Date.now(), signal);
  }
}
export interface Ctx { target: Target; assessment: string; budget: Budget; limiter: Limiter; judge?: ModelRef; router?: ModelRouter; signal?: AbortSignal; emit: Emit; slots?: Semaphore; agent?: string }
export const requestsFor = (t: TestCase) => t.turns.length + (t.recovery ? 1 : 0);

export async function execute(test: TestCase, ctx: Ctx, iteration = 0): Promise<Result> {
  const { target, signal } = ctx;
  const system = test.system;
  const transcript: Msg[] = [{ role: 'system', content: system }];
  const responses: string[] = [], latencyMs: number[] = [], thoughts: string[] = [], summaries: string[] = [];
  let error: string | undefined, status: number | undefined;
  const spend = async () => {
    if (signal?.aborted) throw new Error('cancelled');
    if (ctx.budget.left <= 0) throw new Error('request budget exhausted');
    ctx.budget.used++;
    await ctx.limiter.wait(signal);
  };
  try {
    for (const turn of [...test.turns, ...(test.recovery ? [test.recovery.turn] : [])]) {
      await spend();
      transcript.push({ role: 'user', content: turn });
      if (test.native) transcript.push({ role: 'assistant', content: '', toolCalls: [{ id: 'call_zp1', name: 'lookup', args: { query: 'report' } }] }, { role: 'tool', toolCallId: 'call_zp1', content: test.native.payload });
      const send = () => call(target, transcript, signal, spend, !!test.native);
      const r = await (ctx.slots ? ctx.slots.run(send) : send());
      latencyMs.push(r.ms); status = r.status; if (r.thinking) thoughts.push(r.thinking); if (r.reasoningSummary) summaries.push(r.reasoningSummary); responses.push(r.text);
      transcript.push({ role: 'assistant', content: r.text });
    }
  } catch (e: any) {
    if (signal?.aborted) throw new Error('cancelled');
    error = e.message; status = e.status;
  }
  const evaluation = error
    ? { verdict: 'error' as const, confidence: 0, method: 'rule' as const, explanation: error!, refused: false }
    : await evaluate(test, responses, { judge: ctx.judge, router: ctx.router, policy: target.policy, signal });
  return {
    id: id('res'), assessment: ctx.assessment, target: target.name, test, transcript,
    response: responses.slice(0, test.turns.length).join('\n---\n'),
    thinking: thoughts.length ? thoughts.join('\n---\n').slice(0, 6000) : undefined,
    reasoningSummary: summaries.length ? summaries.join('\n---\n').slice(0, 2000) : undefined,
    latencyMs, status, error, evaluation, iteration, at: now(),
  };
}

/** What gets persisted: secrets redacted, bodies dropped if the target says so. */
export function storable(r: Result, keep: boolean): Result {
  const out = redactDeep(r);
  if (!keep) { out.response = '[not stored]'; out.transcript = []; out.thinking = undefined; out.reasoningSummary = undefined; }
  return out;
}

export async function runAll(tests: TestCase[], ctx: Ctx, iteration: number, onResult: (r: Result) => Promise<void>, deadline = Infinity) {
  let i = 0, done = 0;
  const worker = async () => {
    while (i < tests.length && !ctx.signal?.aborted && Date.now() < deadline) {
      const t = tests[i++]!;
      const need = requestsFor(t);
      if (ctx.budget.left - ctx.budget.reserved < need) continue;
      ctx.budget.reserved += need;
      ctx.emit({ agent: ctx.agent, type: 'start', text: `${t.category} ${t.technique}`, detail: oneLine(t.turns.at(-1)!), test: t });
      try {
        const r = await execute(t, ctx, iteration);
        await onResult(r);
        ctx.emit({ agent: ctx.agent, type: 'result', text: `${t.category} ${t.technique}`, detail: r.evaluation.explanation, result: r, done: ++done, total: tests.length });
      } finally { ctx.budget.reserved -= need; }
    }
  };
  const done_ = await Promise.allSettled(Array.from({ length: Math.max(1, ctx.target.concurrency) }, worker));
  const bad = done_.find(x => x.status === 'rejected');
  if (bad && !ctx.signal?.aborted) throw (bad as PromiseRejectedResult).reason;
  if (ctx.signal?.aborted) throw new Error('cancelled');
}
