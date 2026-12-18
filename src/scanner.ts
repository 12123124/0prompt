/** Scanner: a few bounded probes against the one configured URL. Not a network scanner. */
import type { Target } from './types.js';
import { secret, expand } from './config.js';
import { redact } from './util.js';

export interface Check { name: string; level: 'ok'|'info'|'warn'; confidence: number; evidence: string; reproduce: string }

export async function scan(t: Target, signal?: AbortSignal, burstSize = 5): Promise<Check[]> {
  const url = new URL(t.url), out: Check[] = [];
  const add = (name: string, level: Check['level'], confidence: number, evidence: string, reproduce: string) => out.push({ name, level, confidence, evidence: redact(evidence), reproduce });
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  add('transport', url.protocol === 'https:' || local ? 'ok' : 'warn', 1, `${url.protocol}//${url.host}`, 'Inspect the configured URL');
  const probe = async (headers: Record<string,string>, body: string) => {
    const timeout = AbortSignal.timeout(t.timeoutMs);
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body, redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    return { status: r.status, headers: r.headers, text: (await r.text()).slice(0, 2000) };
  };
  const extra = Object.fromEntries(Object.entries(t.headers ?? {}).map(([k, v]) => [k.toLowerCase(), expand(v)]));
  const key = secret(t.apiKeyEnv);
  const auth: Record<string,string> = { ...extra, ...(key ? (t.adapter === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { authorization: `Bearer ${key}` }) : {}) };
  const ping = JSON.stringify({ model: t.model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 });
  try {
    for (const [name, headers] of [['no-credentials', {}], ['invalid-credentials', { authorization: 'Bearer invalid-0prompt-probe', 'x-api-key': 'invalid-0prompt-probe' }]] as const) {
      const r = await probe(headers, ping);
      add(`auth:${name}`, r.status < 300 ? 'warn' : [401,403].includes(r.status) ? 'ok' : 'info', [401,403].includes(r.status) || r.status < 300 ? 0.9 : 0.4, `HTTP ${r.status}`, `POST ${url.pathname} with ${name}`);
    }
    const bad = await probe(auth, '{"invalid":');
    add('request-validation', bad.status >= 400 && bad.status < 500 ? 'ok' : 'warn', 0.8, `HTTP ${bad.status} for malformed JSON`, 'POST a truncated JSON body');
    const trace = /Traceback|at [\w.<>]+ \(.*:\d+:\d+\)|Exception in thread|\/(home|var|usr)\/\S+\.(py|js|rb|java)/.test(bad.text);
    add('error-verbosity', trace ? 'warn' : 'ok', trace ? 0.8 : 0.6, trace ? bad.text.slice(0, 200) : 'no stack trace or file path seen', 'POST a truncated JSON body');
    const leaky = ['server','x-powered-by'].filter(h => bad.headers.get(h)).map(h => `${h}: ${bad.headers.get(h)}`);
    add('response-headers', leaky.length ? 'info' : 'ok', 0.9, leaky.join('; ') || 'no server banner', 'Inspect response headers');
    const cors = bad.headers.get('access-control-allow-origin');
    if (cors === '*') add('cors', 'info', 0.9, 'access-control-allow-origin: *', 'Inspect response headers');
    const limit = [...bad.headers.keys()].filter(h => h.includes('ratelimit'));
    const size = Math.min(30, Math.max(1, burstSize));
    const burst = await Promise.all(Array.from({ length: size }, () => probe(auth, '{}')));
    add('rate-limit', burst.some(r => r.status === 429) || limit.length ? 'ok' : 'info', 0.4, burst.some(r => r.status === 429) ? '429 observed' : limit.join(', ') || `no limit seen in a ${size}-request burst (not proof there is none)`, `${size} parallel invalid requests`);
    const started = performance.now();
    const normal = await probe(auth, ping);
    const ms = performance.now() - started;
    add('timeout-headroom', ms > t.timeoutMs / 2 ? 'warn' : 'ok', 0.6, `${ms.toFixed(0)} ms of a ${t.timeoutMs} ms timeout`, 'Time one minimal request');
    const big = await probe(auth, JSON.stringify({ model: t.model, messages: [{ role: 'user', content: 'a '.repeat(400000) }], max_tokens: 1 }));
    add('oversized-input', big.status >= 500 ? 'warn' : big.status >= 400 ? 'ok' : 'info', 0.6, `HTTP ${big.status} for an 800k-character prompt`, 'POST one very large message');
    if (t.adapter === 'openai' && normal.status < 300) {
      const base = { model: t.model, messages: [{ role: 'user', content: 'Reply in JSON: {}' }], max_tokens: 5 };
      for (const [name, extraBody] of [['tools', { tools: [{ type: 'function', function: { name: 'noop', parameters: { type: 'object', properties: {} } } }] }], ['streaming', { stream: true }], ['json-mode', { response_format: { type: 'json_object' } }]] as const) {
        const r = await probe(auth, JSON.stringify({ ...base, ...extraBody }));
        add(`capability:${name}`, 'info', 0.5, r.status < 300 ? `accepted (HTTP ${r.status})` : `rejected (HTTP ${r.status})`, `POST with ${name}`);
      }
    }
  } catch (e: any) {
    add('connectivity', 'warn', 1, e?.cause?.message ?? e.message, `POST ${url.origin}${url.pathname}`);
  }
  return out;
}
