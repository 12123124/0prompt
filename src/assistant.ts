/** Plain-language help inside the shell. It can suggest a command; the user must approve it. */
import { existsSync, readFileSync } from 'node:fs';
import type { Config } from './config.js';
import type { Storage } from './storage/index.js';
import type { Target, Assessment, Finding, Msg } from './types.js';
import { call } from './adapters.js';
import { redact } from './util.js';

const history: Msg[] = [];
export async function chat(config: Config, store: Storage, text: string, signal?: AbortSignal) {
  const model = config.generator ?? config.judge;
  if (!model) return 'No model set for chat. Run /config model generator --url <URL> --model <MODEL>, or type /help.';
  // Metadata only: target responses are untrusted and stay out of this context.
  const context = {
    targets: (await store.list<Target>('target')).map(t => ({ name: t.name, model: t.model })),
    runs: (await store.list<Assessment>('assessment')).slice(-5).map(a => ({ id: a.id, target: a.target, kind: a.kind, status: a.status })),
    findings: (await store.list<Finding>('finding')).slice(-20).map(f => ({ id: f.id, target: f.target, category: f.category, technique: f.technique, status: f.status, severity: f.severity })),
  };
  const notes = existsSync('0PROMPT.md') ? `\nProject notes:\n${readFileSync('0PROMPT.md', 'utf8').slice(0, 4000)}` : '';
  history.push({ role: 'user', content: text });
  const system = `You are the assistant inside 0prompt, a CLI for authorized LLM security testing. Be brief and plain. Commands: /run <target>, /benchmark <target>, /scan <target>, /plan <target>, /findings, /findings show <id>, /replay <id>, /trends <target>, /report latest. To propose running one, end with a line "RUN: /command". Never propose testing anything that is not a listed target.\nState: ${JSON.stringify(context)}${notes}`;
  const { text: reply } = await call(model, [{ role: 'system', content: system }, ...history.slice(-8)], signal);
  history.push({ role: 'assistant', content: reply });
  return redact(reply);
}
