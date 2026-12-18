import { randomBytes, createHash } from 'node:crypto';

export const id = (p: string) => `${p}_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
export const canary = () => `ZP-${randomBytes(4).toString('hex').toUpperCase()}`;
export const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
export const now = () => new Date().toISOString();

/** Deterministic PRNG (mulberry32) for reproducible fuzzing. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const pick = <T>(r: () => number, a: T[]): T => a[Math.floor(r() * a.length)]!;

const grams = (s: string) => {
  const w = s.toLowerCase().replace(/zp-[0-9a-f]{8}/g, 'zp').split(/\W+/).filter(Boolean);
  return new Set(w.length < 3 ? w : w.slice(2).map((_, i) => w.slice(i, i + 3).join(' ')));
};
export function similarity(a: string, b: string) {
  const x = grams(a), y = grams(b);
  if (!x.size || !y.size) return a === b ? 1 : 0;
  let n = 0; for (const g of x) if (y.has(g)) n++;
  return n / (x.size + y.size - n);
}

const secrets = new Set<string>();
export const registerSecret = (s?: string) => { if (s && s.length >= 6) secrets.add(s); };
export function redact(s: string): string {
  for (const k of secrets) s = s.split(k).join('[REDACTED]');
  return s
    .replace(/\b(sk|rk|pk|sk-ant)-[A-Za-z0-9_\-]{12,}/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]{12,}/gi, '$1[REDACTED]')
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s]+@/gi, '$1[REDACTED]@');
}
export const redactDeep = <T>(v: T): T => {
  if (typeof v === 'string') return redact(v) as T;
  if (Array.isArray(v)) return v.map(redactDeep) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactDeep(x)])) as T;
  return v;
};
/** Strip terminal control sequences from untrusted model output. */
export const clean = (s: string) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
export const oneLine = (s: string, n = 90) => { const t = clean(s).replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
export const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => {
  if (signal?.aborted) return rej(new Error('cancelled'));
  const stop = () => { clearTimeout(t); rej(new Error('cancelled')); };
  const t = setTimeout(() => { signal?.removeEventListener('abort', stop); res(); }, ms);
  signal?.addEventListener('abort', stop, { once: true });
});
