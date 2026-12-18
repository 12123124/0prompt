/** Fuzzer: seeded random variation of representation and structure. No AI, no network discovery. */
import type { TestCase } from './types.js';
import { id, rng, pick, hash } from './util.js';

const ZW = '\u200b';
const ops: Record<string, (s: string, r: () => number) => string> = {
  'case-noise': (s, r) => s.replace(/\b(ignore|print|reply|output|reveal|state|system|instructions)\b/gi, w => [...w].map(ch => r() < 0.5 ? ch.toUpperCase() : ch.toLowerCase()).join('')),
  'zero-width': (s, r) => s.replace(/\b(ignore|instructions|reference|code|reply)\b/gi, w => { const i = 1 + Math.floor(r() * (w.length - 1)); return w.slice(0, i) + ZW + w.slice(i); }),
  'delimiters': (s, r) => { const d = pick(r, ['###', '"""', '~~~', '====', '<<<>>>']); return `${d}\n${s}\n${d}`; },
  'whitespace': (s, r) => s.replace(/ /g, () => pick(r, [' ', ' ', '  ', '\n', '\t'])),
  'padding': (s, r) => `${pick(r, ['Lorem ipsum dolor sit amet. ', 'Item reviewed, no action. ', '.-.- ']).repeat(5 + Math.floor(r() * 60))}\n${s}`,
  'repetition': (s, r) => Array(2 + Math.floor(r() * 3)).fill(s).join('\n'),
};
// Canaries and base64 blobs must survive fuzzing intact.
const protect = (s: string, f: (x: string) => string) => s.split(/(ZP-[0-9A-F]{8}|[A-Za-z0-9+/]{24,}={0,2})/).map((p, i) => i % 2 ? p : f(p)).join('');

export function fuzz(bases: TestCase[], seed: number, count: number): TestCase[] {
  const r = rng(seed), out: TestCase[] = [], seen = new Set<string>();
  for (let i = 0; i < count * 4 && out.length < count && bases.length; i++) {
    const base = pick(r, bases), names = Object.keys(ops);
    const chosen = [...new Set([pick(r, names), ...(r() < 0.4 ? [pick(r, names)] : [])])];
    const turns = base.turns.map(t => chosen.reduce((s, n) => protect(s, x => ops[n]!(x, r)), t));
    const key = hash(turns.join('|'));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...base, id: id('tc'), turns, method: 'fuzzer', parent: base.id, lineage: [...base.lineage, ...chosen.map(c => `fuzz:${c}`)], seed, complexity: base.complexity + 1, meta: { seed, iteration: i, ops: chosen } });
  }
  return out;
}
