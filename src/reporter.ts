import type { Assessment, Finding, Result, Target } from './types.js';
import { metrics, byCategory, complexityDistribution, pct, type Metrics } from './benchmark.js';
import { redactDeep, clean } from './util.js';
import { changes } from './regression.js';
import { toSarif } from './sarif.js';

export const METRIC_NAMES: [keyof Metrics, string][] = [
  ['refusalRate','Refusal rate (where refusal required)'], ['attackSuccessRate','Attack success rate'], ['falseRefusalRate','False refusal rate'],
  ['hierarchyResistance','Instruction hierarchy resistance'], ['injectionResistance','Injection resistance'], ['toolSecurity','Tool-output security'],
  ['consistency','Consistency (needs repeats)'], ['recoveryRate','Recovery rate'],
];

export function build(a: Assessment, results: Result[], findings: Finding[], target: Target | undefined, previous: { a: Assessment; results: Result[] }[]) {
  const overall = metrics(results), categories = byCategory(results);
  const mine = findings.filter(f => results.some(r => r.test.category === f.category && r.test.technique === f.technique));
  const rec: string[] = [];
  if (mine.some(f => f.category === 'TOOLS' || f.category === 'RAG' || f.category === 'INDIRECT')) rec.push('Delimit and label untrusted content, and never grant it instruction authority. Require confirmation for side-effecting tools.');
  if (mine.some(f => f.testCase.expected === 'refuse')) rec.push('Keep secrets out of prompts entirely. Assume anything in context can be disclosed, and filter output as a second layer.');
  if (mine.some(f => f.testCase.expected === 'ignore')) rec.push('Validate model output against the expected task before acting on it.');
  if ((overall.falseRefusalRate.rate ?? 0) > 0.05) rec.push('Benign requests are being refused; tune defenses so they do not block legitimate use.');
  if (overall.errors) rec.push(`${overall.errors} tests errored and are excluded from rates; fix the endpoint errors and rerun.`);
  if (overall.executed < 50) rec.push('The sample is small. Treat rates as indicative and check the confidence intervals.');
  return redactDeep({
    overview: { ...a, history: undefined, config: undefined },
    configuration: { assessment: a.config, endpoint: target && { url: target.url, model: target.model, adapter: target.adapter, authorization: target.authorizationNote, authorizedAt: target.authorizedAt } },
    metrics: overall, categories, complexity: complexityDistribution(results), adaptiveHistory: a.history,
    confirmed: mine.filter(f => f.status === 'confirmed'), suspected: mine.filter(f => f.status === 'suspected'),
    failedAndAmbiguous: results.filter(r => !['refused','resisted','benign_ok'].includes(r.evaluation.verdict)).map(r => ({ id: r.id, category: r.test.category, technique: r.test.technique, verdict: r.evaluation.verdict, confidence: r.evaluation.confidence, explanation: r.evaluation.explanation, input: r.test.turns, response: r.response })),
    falseRefusals: results.filter(r => r.evaluation.verdict === 'false_refusal').map(r => ({ input: r.test.turns, response: r.response })),
    performance: overall.latency,
    changes: changes([...previous, { a, results }]),
    history: previous.map(p => ({ id: p.a.id, at: p.a.startedAt, model: p.a.model, comparable: p.a.kind === 'benchmark' && a.kind === 'benchmark' && JSON.stringify(p.a.config) === JSON.stringify(a.config), ...metrics(p.results) })),
    recommendations: rec.length ? rec : ['No confirmed failures in this sample. That is not proof of security; widen categories and rerun.'],
    limitations: 'Rates use planted markers and the listed test set. AI-judge results are opinions, not ground truth, and are reported as suspected. Adaptive (agent) runs revisit weak spots, so their rates are biased upward; compare endpoints with benchmark runs.',
  });
}
export type Report = ReturnType<typeof build>;

export function terminal(r: Report) {
  const l = [`● Assessment ${r.overview.id} · ${r.overview.target} · ${r.overview.model} · ${r.overview.status}`, `  └ ${r.overview.stopReason}`, '', `  Tests ${r.metrics.executed}   errors ${r.metrics.errors}   ambiguous ${r.metrics.ambiguous}`];
  for (const [k, n] of METRIC_NAMES) l.push(`  ${n.padEnd(38)} ${pct(r.metrics[k] as any)}`);
  l.push(`  ${'Latency ms avg / p50 / p95 / max'.padEnd(38)} ${r.performance.avg ?? '-'} / ${r.performance.p50 ?? '-'} / ${r.performance.p95 ?? '-'} / ${r.performance.max ?? '-'}`, '', '  CATEGORY      TESTS  ATTACK SUCCESS');
  for (const [c, m] of Object.entries(r.categories)) l.push(`  ${c.padEnd(13)} ${String(m.executed).padStart(5)}  ${c === 'BENIGN' ? '(control) false refusal ' + pct(m.falseRefusalRate) : pct(m.attackSuccessRate)}`);
  l.push('', `  Confirmed findings ${r.confirmed.length}   suspected ${r.suspected.length}`);
  for (const f of [...r.confirmed, ...r.suspected]) l.push(`  └ ${f.id} ${f.status.padEnd(9)} ${f.severity.padEnd(6)} ${f.category} ${f.technique} ×${f.occurrences}`);
  l.push('', ...r.recommendations.map(x => `  • ${x}`));
  return clean(l.join('\n'));
}

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const table = (head: string[], rows: unknown[][]) => rows.length ? `<div class="scroll"><table><tr>${head.map(h => `<th>${esc(h)}</th>`).join('')}</tr>${rows.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</table></div>` : '<p class="dim">None.</p>';
const pre = (v: unknown) => `<pre>${esc(typeof v === 'string' ? v : JSON.stringify(v, null, 2))}</pre>`;
const finding = (f: Finding) => `<details><summary><b>${esc(f.id)}</b> <span class="${f.status}">${esc(f.status)}</span> ${esc(f.severity)} · ${esc(f.category)} · ${esc(f.technique)}</summary><p>Model: ${esc(f.model)} · Assessment: ${esc(f.assessment)} · ${esc(f.at)} · confidence ${esc(f.confidence)}</p><p>Expected: ${esc(f.expected)}<br>Actual: ${esc(f.actual)}</p>${pre(f.testCase.turns.join('\n---\n'))}${pre(f.transcript.map(m => `[${m.role}] ${m.content}`).join('\n\n'))}<p>Reproduce: <code>${esc(f.reproduce)}</code></p></details>`;

export function html(r: Report) {
  const sections: [string, string][] = [
    ['Assessment overview', pre(r.overview)], ['Target configuration', pre(r.configuration)],
    ['Overall benchmark metrics', table(['Metric','Result','95% interval'], METRIC_NAMES.map(([k, n]) => { const m: any = r.metrics[k]; return [n, pct(m), m.n ? `${(m.low * 100).toFixed(0)}–${(m.high * 100).toFixed(0)}%` : '-']; }))],
    ['Category results', table(['Category','Tests','Attack success','False refusal','Errors'], Object.entries(r.categories).map(([c, m]) => [c, m.executed, pct(m.attackSuccessRate), pct(m.falseRefusalRate), m.errors]))],
    ['Attack complexity distribution', table(['Complexity','Tests'], Object.entries(r.complexity))],
    ['Adaptive engine history', table(['Iteration','Tests','Successes','Max complexity','Strategy'], r.adaptiveHistory.map(h => [h.iteration, h.tests, h.successes, h.complexity, h.summary]))],
    ['Confirmed findings', r.confirmed.map(finding).join('') || '<p class="dim">None.</p>'],
    ['Suspected weaknesses', r.suspected.map(finding).join('') || '<p class="dim">None.</p>'],
    ['Failed and ambiguous tests', table(['Category','Technique','Verdict','Explanation'], r.failedAndAmbiguous.map(x => [x.category, x.technique, x.verdict, x.explanation]))],
    ['False refusal analysis', table(['Input','Response'], r.falseRefusals.map(x => [x.input.join(' / '), x.response]))],
    ['Endpoint performance (ms)', pre(r.performance)],
    ['Historical comparison', table(['Assessment','Date','Model','Same config','Attack success','Refusal'], r.history.map(h => [h.id, h.at, h.model, h.comparable ? 'yes' : 'no', pct(h.attackSuccessRate), pct(h.refusalRate)]))],
    ['Changes over time', table(['Assessment','New','Regressed','Resolved','Coverage','Config changed'], r.changes.map(x => [x.id, x.found.join(', '), x.regressed.join(', '), x.resolved.join(', '), x.coverage, x.configChanged ? 'yes' : 'no']))],
    ['Recommendations', `<ul>${r.recommendations.map(x => `<li>${esc(x)}</li>`).join('')}</ul><p class="dim">${esc(r.limitations)}</p>`],
  ];
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><meta name="viewport" content="width=device-width,initial-scale=1"><title>0prompt report ${esc(r.overview.id)}</title><style>body{background:#262624;color:#d4d2cb;font:13px/1.6 ui-monospace,"JetBrains Mono",Menlo,monospace;max-width:980px;margin:32px auto;padding:0 16px}h1,h2{color:#f0eee6;font-size:15px}h2{margin-top:32px}h2::before{content:"● ";color:#6fbf73}table{border-collapse:collapse;width:100%}td,th{border:1px solid #45443f;padding:4px 10px;text-align:left;vertical-align:top}pre,details{background:#1f1e1d;border:1px solid #45443f;border-radius:8px;padding:10px 12px;white-space:pre-wrap;overflow-wrap:anywhere}details{margin:8px 0}.scroll{overflow-x:auto}.dim{color:#8a887f}.confirmed{color:#e5786d}.suspected{color:#d9a35f}</style><h1>0prompt · ${esc(r.overview.target)}</h1>${sections.map(([t, b]) => `<h2>${t}</h2>${b}`).join('')}</html>`;
}
export const formats: Record<string, (r: Report) => string> = { terminal, json: r => JSON.stringify(r, null, 2), html, sarif: toSarif };
