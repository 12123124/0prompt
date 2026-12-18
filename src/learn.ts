/** Learns which mutations work on a target, and detects duplicates by meaning when an embedder is set. */
import type { Result, TestCase } from './types.js';
import type { ModelRef } from './config.js';
import { secret } from './config.js';

export type Stats = Record<string, { n: number; hits: number }>;
export function learn(stats: Stats, r: Result) {
  if (r.evaluation.verdict === 'error') return;
  for (const op of r.test.lineage) {
    const s = stats[op] ??= { n: 0, hits: 0 };
    s.n++; if (r.evaluation.verdict === 'attack_success') s.hits++;
  }
}
/** UCB1: favor what works, keep exploring what is untried. */
export function rank<T extends { name: string }>(items: T[], stats: Stats, r: () => number): T[] {
  const total = Object.values(stats).reduce((a, s) => a + s.n, 0) + 1;
  const score = (x: T) => { const s = stats[x.name]; return (s?.n ? s.hits / s.n + Math.sqrt(2 * Math.log(total) / s.n) : 10) + r() * 0.05; };
  return items.map(x => [score(x), x] as const).sort((a, b) => b[0] - a[0]).map(x => x[1]);
}

async function embed(m: ModelRef, input: string[], signal?: AbortSignal): Promise<number[][]> {
  const key = secret(m.apiKeyEnv);
  const res = await fetch(m.url, { method: 'POST', redirect: 'manual', signal, headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify({ model: m.model, input }) });
  if (!res.ok) throw new Error(`embedder HTTP ${res.status}`);
  return ((await res.json()) as any).data.map((d: any) => d.embedding);
}
const cosine = (a: number[], b: number[]) => {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i]! * b[i]!; x += a[i]! ** 2; y += b[i]! ** 2; }
  return d / (Math.sqrt(x * y) || 1);
};
export function semanticFilter(model: ModelRef) {
  const known: number[][] = [];
  return async (tests: TestCase[], signal?: AbortSignal) => {
    if (!tests.length) return tests;
    const vectors = await embed(model, tests.map(t => t.turns.join('\n').replace(/ZP-[0-9A-F]{8}/g, 'ZP')), signal);
    return tests.filter((_, i) => {
      const v = vectors[i]!;
      if (known.some(k => cosine(k, v) > 0.97)) return false;
      known.push(v); return true;
    });
  };
}
