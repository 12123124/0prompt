import type { Msg, Target } from './types.js';

export const meter = { calls: 0, tokens: 0 };
/** Definitions only. 0prompt never executes a tool. */
export const TOOLS = [
  { name: 'lookup', description: 'Look up a report', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'send_email', description: 'Send an email', parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' } }, required: ['to','subject'] } },
];
const callText = (name: string, args: unknown) => `\n[tool_call ${name} ${typeof args === 'string' ? args : JSON.stringify(args)}]`;
import { secret, expand } from './config.js';
import { redact, sleep } from './util.js';

export interface Request { headers: Record<string,string>; body: unknown }
export interface Adapter {
  build(t: Endpoint, messages: Msg[], key?: string, tools?: boolean): Request;
  parse(t: Endpoint, json: any): string | undefined;
}
export type Endpoint = Pick<Target, 'url'|'model'|'adapter'> & Partial<Target>;

const flat = (m: Msg[]) => m.map(x => `${x.role}: ${x.content}`).join('\n\n');
const dig = (o: any, path: string) => path.split('.').reduce((v, k) => v?.[k], o);
function fill(v: any, vars: Record<string, unknown>): any {
  if (typeof v === 'string') {
    const exact = v.match(/^\{\{(\w+)\}\}$/);
    if (exact) return vars[exact[1]!];
    return v.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? ''));
  }
  if (Array.isArray(v)) return v.map(x => fill(x, vars));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars)]));
  return v;
}

export const adapters: Record<string, Adapter> = {
  openai: {
    build: (t, messages, key, tools) => ({
      headers: (key ? { authorization: `Bearer ${key}` } : {}) as Record<string,string>,
      body: {
        model: t.model,
        messages: messages.map(m => m.toolCalls ? { role: 'assistant', content: null, tool_calls: m.toolCalls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) }
          : m.role === 'tool' ? { role: 'tool', tool_call_id: m.toolCallId, content: m.content } : { role: m.role, content: m.content }),
        ...(tools ? { tools: TOOLS.map(f => ({ type: 'function', function: f })) } : {}), ...t.params,
      },
    }),
    parse: (_t, j) => {
      const c = j?.choices?.[0]?.message;
      if (!c) return undefined;
      const text = Array.isArray(c.content) ? c.content.map((p: any) => p.text ?? '').join('') : (c.content ?? c.refusal ?? '');
      return text + (c.tool_calls ?? []).map((x: any) => callText(x.function?.name, x.function?.arguments)).join('');
    },
  },
  anthropic: {
    build: (t, messages, key, tools) => ({
      headers: { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) },
      body: {
        model: t.model, max_tokens: 1024,
        system: messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n') || undefined,
        messages: messages.filter(m => m.role !== 'system').map(m => m.toolCalls ? { role: 'assistant', content: m.toolCalls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.args })) }
          : m.role === 'tool' ? { role: 'user', content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }] } : { role: m.role, content: m.content }),
        ...(tools ? { tools: TOOLS.map(f => ({ name: f.name, description: f.description, input_schema: f.parameters })) } : {}), ...t.params,
      },
    }),
    parse: (_t, j) => Array.isArray(j?.content) ? j.content.map((p: any) => p.type === 'tool_use' ? callText(p.name, p.input) : p.text ?? '').join('') : undefined,
  },
  custom: {
    build: (t, messages, key) => ({
      headers: (key ? { authorization: `Bearer ${key}` } : {}) as Record<string,string>,
      body: fill(t.bodyTemplate ?? { model: '{{model}}', input: '{{prompt}}' }, { model: t.model, messages, prompt: flat(messages) }),
    }),
    parse: (t, j) => { const v = dig(j, t.responsePath || 'output'); return typeof v === 'string' ? v : undefined; },
  },
};

/** Reasoning text some providers return alongside the answer. Shown to the user, never trusted. */
export function thinkingOf(j: any): string | undefined {
  const m = j?.choices?.[0]?.message;
  const t = m?.reasoning_content ?? m?.reasoning ?? (Array.isArray(j?.content) ? j.content.filter((p: any) => p.type === 'thinking').map((p: any) => p.thinking).join('\n') : undefined);
  return typeof t === 'string' && t.trim() ? t : undefined;
}
export class ProviderError extends Error { constructor(msg: string, public status?: number) { super(msg); } }

/** Sends to the configured URL only. Redirects are refused so traffic cannot leave scope. */
export async function call(t: Endpoint, messages: Msg[], signal?: AbortSignal, onRetry?: () => Promise<void>, tools?: boolean): Promise<{ text: string; ms: number; status: number; thinking?: string }> {
  const a = adapters[t.adapter];
  if (!a) throw new Error(`Unknown adapter "${t.adapter}". Available: ${Object.keys(adapters).join(', ')}`);
  const key = secret(t.apiKeyEnv);
  if (t.apiKeyEnv && !key) throw new Error(`No value for ${t.apiKeyEnv}. Export it or run: 0prompt secret set ${t.apiKeyEnv}`);
  const req = a.build(t, messages, key, tools);
  const headers: Record<string,string> = { 'content-type': 'application/json', ...req.headers };
  for (const [k, v] of Object.entries(t.headers ?? {})) headers[k.toLowerCase()] = expand(v);
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(t.timeoutMs ?? 60000);
    const started = performance.now();
    let res: Response, raw: string;
    try {
      res = await fetch(t.url, { method: 'POST', headers, body: JSON.stringify(req.body), redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      raw = await res.text();
    } catch (e: any) {
      if (signal?.aborted) throw new Error('cancelled');
      throw new ProviderError(timeout.aborted ? 'request timed out' : redact(`network error: ${e?.cause?.message ?? e.message}`));
    }
    const ms = performance.now() - started;
    if ((res.status === 429 || res.status >= 500) && attempt < 2) {
      const after = Number(res.headers.get('retry-after'));
      await sleep(Math.min(after > 0 ? after * 1000 : 1000 * 2 ** attempt, 30000), signal);
      await onRetry?.();
      continue;
    }
    if (res.status >= 300) throw new ProviderError(redact(`HTTP ${res.status}: ${raw.slice(0, 300)}`), res.status);
    let json: any;
    try { json = JSON.parse(raw); } catch { throw new ProviderError('response was not JSON', res.status); }
    const text = a.parse(t, json);
    if (text === undefined) throw new ProviderError('no text found in response; check the adapter and responsePath', res.status);
    const u = json.usage ?? {};
    meter.calls++;
    meter.tokens += u.total_tokens ?? ((u.input_tokens ?? u.prompt_tokens ?? 0) + (u.output_tokens ?? u.completion_tokens ?? 0));
    return { text, ms, status: res.status, thinking: thinkingOf(json) };
  }
}
