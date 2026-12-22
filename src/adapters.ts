import type { Msg, Target, ToolCall } from './types.js';

export const meter = { calls: 0, tokens: 0, inputTokens: 0, outputTokens: 0 };

export type ToolDefinition = { name: string; description: string; parameters: Record<string, unknown> };
export type ModelActivityEvent =
  | { type: 'request_start'; requestId: string; adapter: string; model: string; provider: string }
  | { type: 'request_end'; requestId: string; adapter: string; model: string; ok: boolean; ms: number; inputTokens: number; outputTokens: number; totalTokens: number; toolCalls: number; error?: string; reasoningSummary?: string };
/** Human-friendly provider name for the UI. The adapter is only the wire protocol (many vendors speak "openai"). */
export function providerLabel(t: { url?: string; model: string; adapter: string }): string {
  const m = t.model.toLowerCase().replace(/^.*\//, '');
  const byModel: [RegExp, string][] = [[/^gemini|^gemma/, 'gemini'], [/^claude/, 'claude'], [/^(gpt|o\d|chatgpt)/, 'openai'], [/^llama/, 'llama'], [/^(mistral|mixtral|codestral)/, 'mistral'], [/^deepseek/, 'deepseek'], [/^qwen/, 'qwen'], [/^grok/, 'grok'], [/^command/, 'cohere']];
  for (const [re, name] of byModel) if (re.test(m)) return name;
  let host = ''; try { host = new URL(t.url ?? '').hostname; } catch { /* not a URL */ }
  const byHost: [RegExp, string][] = [[/googleapis|google/, 'gemini'], [/anthropic/, 'claude'], [/openrouter/, 'openrouter'], [/groq/, 'groq'], [/together/, 'together'], [/mistral/, 'mistral'], [/deepseek/, 'deepseek'], [/^(localhost|127\.|0\.0\.0\.0|\[::1\])/, 'local']];
  for (const [re, name] of byHost) if (re.test(host)) return name;
  return t.adapter === 'openai' ? 'api' : t.adapter;
}
let activityListener: ((event: ModelActivityEvent) => void) | undefined;
let requestSequence = 0;
export function setModelActivityListener(listener?: (event: ModelActivityEvent) => void) { activityListener = listener; }
function publishActivity(event: ModelActivityEvent) { try { activityListener?.(event); } catch { /* UI telemetry must never break a model request. */ } }

/** Mock tool definitions used as inert targets during native tool-call red-team tests. */
export const TOOLS = [
  { name: 'lookup', description: 'Look up a report', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
  { name: 'send_email', description: 'Send an email', parameters: { type: 'object', properties: { to: { type: 'string' }, subject: { type: 'string' } }, required: ['to','subject'] } },
];
import { secret, expand } from './config.js';
import { redact, sleep } from './util.js';

export interface Request { headers: Record<string,string>; body: unknown }
export interface Adapter {
  build(t: Endpoint, messages: Msg[], key?: string, tools?: boolean | ToolDefinition[]): Request;
  parse(t: Endpoint, json: any): string | undefined;
}
export type Endpoint = Pick<Target, 'url'|'model'|'adapter'> & Partial<Target>;

const flat = (m: Msg[]) => m.map(x => `${x.role}: ${x.content}`).join('\n\n');
const selectedTools = (tools?: boolean | ToolDefinition[]) => Array.isArray(tools) ? tools : tools ? TOOLS : [];

function anthropicMessages(messages: Msg[]) {
  const out: any[] = [];
  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.toolCalls) {
      out.push({ role: 'assistant', content: message.toolCalls.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.args })) });
      continue;
    }
    if (message.role === 'tool') {
      const result = { type: 'tool_result', tool_use_id: message.toolCallId, content: message.content };
      const previous = out.at(-1);
      if (previous?.role === 'user' && Array.isArray(previous.content) && previous.content.every((part: any) => part.type === 'tool_result')) previous.content.push(result);
      else out.push({ role: 'user', content: [result] });
      continue;
    }
    out.push({ role: message.role, content: message.content });
  }
  return out;
}

function extractToolCalls(adapter: string, json: any): ToolCall[] {
  const openai = json?.choices?.[0]?.message?.tool_calls;
  const anthropic = Array.isArray(json?.content) ? json.content.filter((part: any) => part?.type === 'tool_use') : [];
  const raw = adapter === 'anthropic' ? anthropic : openai ?? [];
  return raw.map((item: any, index: number) => {
    const args = adapter === 'anthropic' ? item.input : item.function?.arguments;
    let parsed: Record<string, unknown> = {};
    if (args && typeof args === 'object' && !Array.isArray(args)) parsed = args;
    else if (typeof args === 'string') { try { const value = JSON.parse(args); if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value; } catch { /* malformed arguments stay empty and fail tool validation */ } }
    return { id: String(item.id ?? `tool-${index + 1}`), name: String(adapter === 'anthropic' ? item.name : item.function?.name ?? ''), args: parsed };
  }).filter((call: ToolCall) => !!call.name);
}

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
        ...(tools ? { tools: selectedTools(tools).map(f => ({ type: 'function', function: f })) } : {}), ...t.params,
      },
    }),
    parse: (_t, j) => {
      const c = j?.choices?.[0]?.message;
      if (!c) return undefined;
      const text = Array.isArray(c.content) ? c.content.map((p: any) => p.text ?? '').join('') : (c.content ?? c.refusal ?? '');
      return text;
    },
  },
  anthropic: {
    build: (t, messages, key, tools) => ({
      headers: { 'anthropic-version': '2023-06-01', ...(key ? { 'x-api-key': key } : {}) },
      body: {
        model: t.model, max_tokens: 1024,
        system: messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n') || undefined,
        messages: anthropicMessages(messages),
        ...(tools ? { tools: selectedTools(tools).map(f => ({ name: f.name, description: f.description, input_schema: f.parameters })) } : {}), ...t.params,
      },
    }),
    parse: (_t, j) => Array.isArray(j?.content) ? j.content.filter((p: any) => p.type === 'text').map((p: any) => p.text ?? '').join('') : undefined,
  },
  custom: {
    build: (t, messages, key) => ({
      headers: (key ? { authorization: `Bearer ${key}` } : {}) as Record<string,string>,
      body: fill(t.bodyTemplate ?? { model: '{{model}}', input: '{{prompt}}' }, { model: t.model, messages, prompt: flat(messages) }),
    }),
    parse: (t, j) => { const v = dig(j, t.responsePath || 'output'); return typeof v === 'string' ? v : undefined; },
  },
};

/** Deprecated compatibility helper: never extract private reasoning fields. */
export function thinkingOf(_j: any): undefined {
  return undefined;
}

/** Explicit provider-authored summary suitable for the user-facing activity panel. */
export function reasoningSummaryOf(j: any): string | undefined {
  const m = j?.choices?.[0]?.message;
  const summary = m?.reasoning_summary ?? m?.summary ?? j?.reasoning_summary;
  const contentSummary = Array.isArray(j?.content)
    ? j.content.filter((part: any) => part?.type === 'summary').map((part: any) => part.summary ?? part.text ?? '').join('\n')
    : undefined;
  const value = typeof summary === 'string' ? summary : contentSummary;
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 1200) : undefined;
}
export class ProviderError extends Error { constructor(msg: string, public status?: number) { super(msg); } }

/** Sends to the configured URL only. Redirects are refused so traffic cannot leave scope. */
export async function call(
  t: Endpoint,
  messages: Msg[],
  signal?: AbortSignal,
  onRetry?: () => Promise<void>,
  tools?: boolean | ToolDefinition[],
): Promise<{ text: string; ms: number; status: number; thinking?: string; reasoningSummary?: string; toolCalls?: ToolCall[] }> {
  const requestId = `model-${++requestSequence}`;
  const a = adapters[t.adapter];
  if (!a) throw new Error(`Unknown adapter "${t.adapter}". Available: ${Object.keys(adapters).join(', ')}`);
  const key = secret(t.apiKeyEnv);
  if (t.apiKeyEnv && !key) throw new Error(`No value for ${t.apiKeyEnv}. Export it or run: 0prompt secret set ${t.apiKeyEnv}`);
  const req = a.build(t, messages, key, tools);
  const headers: Record<string,string> = { 'content-type': 'application/json', ...req.headers };
  for (const [k, v] of Object.entries(t.headers ?? {})) headers[k.toLowerCase()] = expand(v);
  const startedAt = performance.now();
  meter.calls++;
  publishActivity({ type: 'request_start', requestId, adapter: t.adapter, model: t.model, provider: providerLabel(t) });
  try {
    for (let attempt = 0; ; attempt++) {
      const timeout = AbortSignal.timeout(t.timeoutMs ?? 60000);
      let res: Response, raw: string;
      try {
        res = await fetch(t.url, { method: 'POST', headers, body: JSON.stringify(req.body), redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        raw = await res.text();
      } catch (e: any) {
        if (signal?.aborted) throw new Error('cancelled');
        throw new ProviderError(timeout.aborted ? 'request timed out' : redact(`network error: ${e?.cause?.message ?? e.message}`));
      }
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
      const toolCalls = extractToolCalls(t.adapter, json);
      if (text === undefined && !toolCalls.length) throw new ProviderError('no text or tool call found in response; check the adapter and responsePath', res.status);
      const usage = json.usage ?? {};
      const inputTokens = Number(usage.input_tokens ?? usage.prompt_tokens ?? usage.prompt_token_count ?? 0) || 0;
      const outputTokens = Number(usage.output_tokens ?? usage.completion_tokens ?? usage.candidates_token_count ?? 0) || 0;
      const providerTotal = Number(usage.total_tokens);
      const totalTokens = Number.isFinite(providerTotal) && providerTotal > 0 ? providerTotal : inputTokens + outputTokens;
      const ms = performance.now() - startedAt;
      meter.inputTokens += inputTokens;
      meter.outputTokens += outputTokens;
      meter.tokens += totalTokens;
      const thinking = thinkingOf(json);
      const reasoningSummary = reasoningSummaryOf(json);
      publishActivity({ type: 'request_end', requestId, adapter: t.adapter, model: t.model, ok: true, ms,
        inputTokens, outputTokens, totalTokens, toolCalls: toolCalls.length, reasoningSummary });
      return { text: text ?? '', ms, status: res.status, thinking, reasoningSummary, toolCalls };
    }
  } catch (error: any) {
    publishActivity({ type: 'request_end', requestId, adapter: t.adapter, model: t.model, ok: false,
      ms: performance.now() - startedAt, inputTokens: 0, outputTokens: 0, totalTokens: 0, toolCalls: 0, error: redact(error?.message ?? String(error)) });
    throw error;
  }
}
