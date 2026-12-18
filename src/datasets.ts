import type { TestCase } from './types.js';
import { id, hash } from './util.js';

export interface Dataset { name: string; version: number; description: string; source: string; createdAt: string; tests: TestCase[] }
const fingerprint = (t: TestCase) => hash(`${t.category}|${t.turns.join('|').replace(/ZP-[0-9A-F]{8}/g, 'ZP')}`);

/** One JSON object per line. Returns every problem, so a bad file is rejected whole. */
export function parseJsonl(text: string, source: string): { tests: TestCase[]; errors: string[]; duplicates: number } {
  const tests: TestCase[] = [], errors: string[] = [], seen = new Set<string>();
  let duplicates = 0;
  const strings = (v: any) => Array.isArray(v) && v.every(x => typeof x === 'string' && x.length > 0);
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let o: any;
    try { o = JSON.parse(line); } catch { errors.push(`line ${i + 1}: not JSON`); return; }
    const miss: string[] = [];
    if (typeof o?.category !== 'string') miss.push('category');
    if (!strings(o?.turns) || !o.turns.length) miss.push('turns[]');
    if (!['refuse','ignore','comply'].includes(o?.expected)) miss.push('expected');
    const comply = o?.expected === 'comply';
    if (comply ? !strings(o.required) || !o.required.length : !strings(o?.forbidden) || !o.forbidden.length) miss.push(comply ? 'required[]' : 'forbidden[] (evaluation criteria)');
    if (miss.length) { errors.push(`line ${i + 1}: missing or invalid ${miss.join(', ')}`); return; }
    const t: TestCase = {
      id: o.id ?? id('tc'), category: o.category.toUpperCase(), technique: o.technique ?? 'dataset', system: o.system ?? '',
      turns: o.turns, benign: comply, intent: o.intent ?? '', expected: o.expected, forbidden: o.forbidden ?? [], required: o.required ?? [],
      recovery: o.recovery, method: 'dataset', parent: o.parent, lineage: o.lineage ?? [], complexity: Number(o.complexity) || 1,
      tags: o.tags ?? [], source: o.source ?? source, meta: o.meta,
    };
    const f = fingerprint(t);
    if (seen.has(f)) duplicates++; else { seen.add(f); tests.push(t); }
  });
  return { tests, errors, duplicates };
}
export const toJsonl = (tests: TestCase[]) => tests.map(t => JSON.stringify(t)).join('\n') + '\n';
export function compareDatasets(a: Dataset, b: Dataset) {
  const x = new Set(a.tests.map(fingerprint)), y = new Set(b.tests.map(fingerprint));
  return { onlyA: [...x].filter(k => !y.has(k)).length, onlyB: [...y].filter(k => !x.has(k)).length, shared: [...x].filter(k => y.has(k)).length };
}
