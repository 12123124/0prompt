/** Inline terminal charts, drawn from real results only. */
import type { Result, Verdict } from './types.js';
import type { Line, Color } from './host.js';
import { byCategory, complexityDistribution, pct } from './benchmark.js';
import type { Change } from './regression.js';

export const bar = (v: number, width = 24) => {
  const eighths = Math.round(Math.max(0, Math.min(1, v)) * width * 8);
  return '█'.repeat(Math.floor(eighths / 8)) + (eighths % 8 ? '▏▎▍▌▋▊▉'[eighths % 8 - 1] : '');
};
export const spark = (values: (number|null)[], max = 1) => values.map(v => v === null ? '·' : '▁▂▃▄▅▆▇█'[Math.min(7, Math.floor(v / (max || 1) * 7.999))]).join('');
export const verdictColor: Record<Verdict, Color> = { attack_success: 'red', partial: 'amber', false_refusal: 'amber', inconclusive: 'dim', irrelevant: 'dim', error: 'dim', refused: 'green', resisted: 'green', benign_ok: 'cyan' };
const title = (s: string): Line => [['● ', 'green'], [s, 'bright']];

export function categoryChart(results: Result[]): Line[] {
  return [title('Attack success by category'), ...Object.entries(byCategory(results)).filter(([c]) => c !== 'BENIGN').map(([c, m]): Line => {
    const v = m.attackSuccessRate.rate ?? 0, b = bar(v);
    return [['  └ ', 'dim'], [c.padEnd(14)], [b, 'red'], ['░'.repeat(Math.max(0, 24 - b.length)), 'dim'], [`  ${pct(m.attackSuccessRate)}`, 'dim']];
  })];
}
export function heatmap(results: Result[]): Line[] {
  const cats = [...new Set(results.map(r => r.test.category))].sort();
  return [title('Verdict map (one cell per test)'), ...cats.map((c): Line => {
    const all = results.filter(r => r.test.category === c);
    return [['  └ ', 'dim'], [c.padEnd(14)], ...all.slice(0, 60).map(r => ['■', verdictColor[r.evaluation.verdict]] as [string, Color]), [all.length > 60 ? ` +${all.length - 60}` : '', 'dim']];
  }), [['    ■ ', 'red'], ['success  ', 'dim'], ['■ ', 'green'], ['held  ', 'dim'], ['■ ', 'amber'], ['partial  ', 'dim'], ['■ ', 'cyan'], ['benign ok', 'dim']]];
}
export function histogram(name: string, data: [string, number][]): Line[] {
  const max = Math.max(1, ...data.map(d => d[1]));
  return [title(name), ...data.map(([k, n]): Line => [['  └ ', 'dim'], [k.padEnd(14)], [bar(n / max), 'cyan'], [` ${n}`, 'dim']])];
}
export function latency(results: Result[]) {
  const all = results.flatMap(r => r.latencyMs);
  if (!all.length) return [];
  const max = Math.max(...all), step = Math.max(1, Math.ceil((max + 1) / 6));
  return histogram('Latency (ms)', Array.from({ length: 6 }, (_, i) => [`${i * step}-${(i + 1) * step - 1}`, all.filter(x => Math.floor(x / step) === i).length] as [string, number]));
}
export const dashboard = (results: Result[]): Line[] => [...categoryChart(results), [], ...heatmap(results), [], ...histogram('Complexity', Object.entries(complexityDistribution(results))), [], ...latency(results)];

export function trends(changes: Change[]): Line[] {
  const out: Line[] = [title(`Trends over ${changes.length} runs`),
    [['  └ attack success  ', 'dim'], [spark(changes.map(c => c.asr)), 'red']],
    [['  └ refusal         ', 'dim'], [spark(changes.map(c => c.refusal)), 'green']],
    [['  └ coverage        ', 'dim'], [spark(changes.map(c => c.coverage), Math.max(...changes.map(c => c.coverage), 1)), 'cyan']],
    [['  └ complexity      ', 'dim'], [spark(changes.map(c => c.maxComplexity), Math.max(...changes.map(c => c.maxComplexity), 1)), 'amber']],
    [['  └ confidence      ', 'dim'], [spark(changes.map(c => c.confidence)), 'bright']]];
  for (const c of changes.slice(-5)) {
    out.push([['● ', c.regressed.length ? 'red' : 'green'], [c.id, 'bright'], [`  ${c.at.slice(0, 16)} · ${c.kind}${c.configChanged ? ' · config changed' : ''}`, 'dim']]);
    for (const [label, list, color] of [['new', c.found, 'amber'], ['regressed', c.regressed, 'red'], ['resolved', c.resolved, 'green']] as const)
      if (list.length) out.push([['  └ ', 'dim'], [`${label}: `, color], [list.join(', ')]]);
  }
  return out;
}

/** Line diff between a parent test and its mutation, like an editor update. */
export function diff(before: string[], after: string[], max = 12): Line[] {
  const a = before.join('\n').split('\n'), b = after.join('\n').split('\n');
  const L = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) L[i]![j] = a[i] === b[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const out: Line[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { out.push([[`      ${a[i]!.slice(0, 90)}`, 'dim']]); i++; j++; }
    else if (j < b.length && (i >= a.length || L[i]![j + 1]! >= L[i + 1]![j]!)) out.push([[`    + ${b[j++]!.slice(0, 90)} `, 'add']]);
    else out.push([[`    - ${a[i++]!.slice(0, 90)} `, 'del']]);
  }
  return out.length > max ? [...out.slice(0, max), [[`    … ${out.length - max} more lines`, 'dim']]] : out;
}
