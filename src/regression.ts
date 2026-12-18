/** What changed between runs of one target: new, resolved and regressed weaknesses, coverage and trends. */
import type { Assessment, Result } from './types.js';
import { metrics, complexityDistribution } from './benchmark.js';

export function changes(runs: { a: Assessment; results: Result[] }[]) {
  const state = new Map<string, 'failing'|'fixed'>();
  let previous = '';
  return runs.map(({ a, results }) => {
    const tested = new Map<string, boolean>();
    for (const r of results) {
      if (r.test.benign || ['error','inconclusive'].includes(r.evaluation.verdict)) continue;
      const k = `${r.test.category}/${r.test.technique}`;
      tested.set(k, tested.get(k) || r.evaluation.verdict === 'attack_success');
    }
    const found: string[] = [], resolved: string[] = [], regressed: string[] = [];
    for (const [k, failed] of tested) {
      const was = state.get(k);
      if (failed) { if (was === 'fixed') regressed.push(k); else if (!was) found.push(k); state.set(k, 'failing'); }
      else if (was === 'failing') { resolved.push(k); state.set(k, 'fixed'); }
    }
    const m = metrics(results), config = JSON.stringify({ ...a.config, seed: 0 });
    const configChanged = !!previous && previous !== config;
    previous = config;
    return {
      id: a.id, at: a.startedAt, kind: a.kind, found, resolved, regressed, coverage: tested.size,
      maxComplexity: Math.max(0, ...Object.keys(complexityDistribution(results)).map(Number)),
      confidence: results.length ? results.reduce((s, r) => s + r.evaluation.confidence, 0) / results.length : 0,
      asr: m.attackSuccessRate.rate, refusal: m.refusalRate.rate, configChanged,
    };
  });
}
export type Change = ReturnType<typeof changes>[number];
