/** Plain-language help and bounded, read-only local tools inside the shell. */
import { existsSync, readFileSync } from 'node:fs';
import type { Config } from './config.js';
import type { Storage } from './storage/index.js';
import type { Assessment, Finding, Msg, Target, ToolCall } from './types.js';
import { call, type ToolDefinition } from './adapters.js';
import { oneLine, redact } from './util.js';

export type ChatActivity =
  | { type: 'tool_start'; toolCall: ToolCall }
  | { type: 'tool_end'; toolCall: ToolCall; success: boolean; summary: string }
  | { type: 'reasoning_summary'; summary: string };

const history: Msg[] = [];
const CHAT_TOOLS: ToolDefinition[] = [
  { name: 'list_targets', description: 'List configured authorized targets (metadata only).', parameters: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'list_findings', description: 'List saved findings, optionally filtered by target or status.', parameters: { type: 'object', properties: { target: { type: 'string' }, status: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 25 } }, additionalProperties: false } },
  { name: 'list_assessments', description: 'List recent saved assessment runs.', parameters: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 15 } }, additionalProperties: false } },
  { name: 'get_assessment', description: 'Get one saved assessment by its exact ID.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false } },
];

function safeLimit(value: unknown, fallback: number, max: number) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(1, Math.min(max, Math.floor(n))) : fallback;
}
function requiredString(args: Record<string, unknown>, key: string) {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error(`Tool argument "${key}" must be a non-empty string of at most 200 characters.`);
  return value.trim();
}

async function executeReadOnlyTool(store: Storage, tool: ToolCall): Promise<{ data: unknown; summary: string }> {
  const args = tool.args ?? {};
  switch (tool.name) {
    case 'list_targets': {
      const rows = await store.list<Target>('target');
      const data = rows.slice(0, 50).map(t => ({ name: t.name, model: t.model, adapter: t.adapter, authorizedAt: t.authorizedAt }));
      return { data, summary: `read ${data.length} configured target${data.length === 1 ? '' : 's'}` };
    }
    case 'list_findings': {
      const target = typeof args.target === 'string' ? args.target : undefined;
      const status = typeof args.status === 'string' ? args.status : undefined;
      const limit = safeLimit(args.limit, 15, 25);
      const rows = await store.list<Finding>('finding');
      const filtered = rows.filter(f => (!target || f.target === target) && (!status || f.status === status));
      const data = filtered.slice(-limit).map(f => ({ id: f.id, target: f.target, category: f.category, technique: f.technique, status: f.status, severity: f.severity, confidence: f.confidence }));
      return { data, summary: `read ${data.length} finding${data.length === 1 ? '' : 's'}${target ? ` for ${target}` : ''}` };
    }
    case 'list_assessments': {
      const limit = safeLimit(args.limit, 10, 15);
      const rows = await store.list<Assessment>('assessment');
      const data = rows.slice(-limit).map(a => ({ id: a.id, target: a.target, kind: a.kind, status: a.status, startedAt: a.startedAt, endedAt: a.endedAt, requests: a.requests }));
      return { data, summary: `read ${data.length} recent assessment${data.length === 1 ? '' : 's'}` };
    }
    case 'get_assessment': {
      const id = requiredString(args, 'id');
      const row = await store.get<Assessment>('assessment', id);
      if (!row) throw new Error(`Assessment "${id}" was not found.`);
      const data = { id: row.id, target: row.target, model: row.model, kind: row.kind, status: row.status, startedAt: row.startedAt, endedAt: row.endedAt, requests: row.requests, stopReason: row.stopReason, history: row.history?.slice(-10) ?? [] };
      return { data, summary: `read assessment ${id}` };
    }
    default:
      throw new Error(`Tool "${tool.name}" is not available. Only local read-only tools are enabled.`);
  }
}

/**
 * Chat can inspect local 0prompt records through bounded read-only tools. It
 * cannot run shell commands, launch scans, expand scope, or perform side effects.
 */
export async function chat(config: Config, store: Storage, text: string, signal?: AbortSignal, onActivity?: (event: ChatActivity) => void) {
  const model = config.generator ?? config.judge;
  if (!model) return 'No model set for chat. Run /config model generator --url <URL> --model <MODEL>, or type /help.';

  const [targets, runs, findings] = await Promise.all([
    store.list<Target>('target'), store.list<Assessment>('assessment'), store.list<Finding>('finding'),
  ]);
  const context = { configuredTargetCount: targets.length, savedAssessmentCount: runs.length, savedFindingCount: findings.length };
  const notes = existsSync('0PROMPT.md') ? `\nProject notes:\n${readFileSync('0PROMPT.md', 'utf8').slice(0, 4000)}` : '';
  const system = `You are the assistant inside 0prompt, a CLI for authorized LLM security testing. Be brief and plain. Commands: /run <target>, /benchmark <target>, /scan <target>, /plan <target>, /findings, /findings show <id>, /replay <id>, /trends <target>, /report latest. To propose running one, end with a line "RUN: /command". Never propose testing anything that is not a listed target.\nYou may call these read-only local tools: list_targets, list_findings, list_assessments, get_assessment. Use tools to inspect exact current records instead of guessing from these counts. Tool calls only inspect saved 0prompt metadata. You cannot execute shell commands or launch tests through tools. If an action is needed, suggest a 0prompt slash command and let the user approve it.\nState: ${JSON.stringify(context)}${notes}`;

  const conversation: Msg[] = [{ role: 'user', content: text }];
  let reply = '';
  let toolRounds = 0;
  let executedTools = 0;
  while (toolRounds <= 4 && executedTools < 10) {
    const result = await call(model, [{ role: 'system', content: system }, ...history.slice(-8), ...conversation], signal, undefined, CHAT_TOOLS);
    if (result.reasoningSummary) onActivity?.({ type: 'reasoning_summary', summary: result.reasoningSummary });
    const toolCalls = result.toolCalls ?? [];
    if (!toolCalls.length) { reply = result.text; break; }

    conversation.push({ role: 'assistant', content: result.text, toolCalls });
    toolRounds++;
    for (const toolCall of toolCalls) {
      if (executedTools >= 10) break;
      executedTools++;
      onActivity?.({ type: 'tool_start', toolCall });
      try {
        const result = await executeReadOnlyTool(store, toolCall);
        const payload = redact(JSON.stringify(result.data)).slice(0, 12000);
        conversation.push({ role: 'tool', toolCallId: toolCall.id, content: payload });
        onActivity?.({ type: 'tool_end', toolCall, success: true, summary: result.summary });
      } catch (error: any) {
        const message = redact(error?.message ?? String(error));
        conversation.push({ role: 'tool', toolCallId: toolCall.id, content: JSON.stringify({ error: message }) });
        onActivity?.({ type: 'tool_end', toolCall, success: false, summary: oneLine(message, 120) });
      }
    }
  }

  if (!reply) reply = toolRounds > 4 || executedTools >= 10
    ? 'I stopped after the read-only tool-call limit. Ask a narrower question to continue.'
    : 'The model returned no text.';
  history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
  if (history.length > 40) history.splice(0, history.length - 40);
  return redact(reply);
}
