/** Where output goes: a plain console, or the interactive shell. */
import { createInterface } from 'node:readline/promises';
import type { Event, Target, Limits } from './types.js';
import { clean, redact, oneLine } from './util.js';

export type Color = 'green'|'red'|'amber'|'cyan'|'dim'|'bright'|'add'|'del';
export type Line = [string, Color?][];
export interface Host {
  signal: AbortSignal;
  interactive: boolean;
  say(s: string): void;
  draw(lines: Line[]): void;
  ask(q: string, mask?: boolean): Promise<string>;
  emit(e: Event): void;
  begin(info: { target: Target; limits: Limits; kind: string }): void;
}

const ANSI: Record<Color, string> = { green: '32', red: '31', amber: '33', cyan: '36', dim: '90', bright: '1', add: '32', del: '31' };
export function consoleHost(json = false): Host {
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort()); process.once('SIGTERM', () => stop.abort());
  const color = process.stdout.isTTY;
  const say = (s: string) => console.log(clean(redact(s)));
  return {
    signal: stop.signal, interactive: !!process.stdin.isTTY, say,
    draw: lines => { if (!json) for (const l of lines) console.log(l.map(([t, c]) => color && c ? `\x1b[${ANSI[c]}m${clean(t)}\x1b[0m` : clean(t)).join('')); },
    async ask(q) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try { return (await rl.question(q)).trim(); } finally { rl.close(); }
    },
    emit(e) {
      if (json) return console.log(redact(JSON.stringify({ type: e.type, text: e.text, detail: e.detail, agent: e.agent, verdict: e.result?.evaluation.verdict, finding: e.finding?.id })));
      if (e.type === 'start' || e.type === 'agent') return;
      say(`● ${e.type === 'result' ? `[${e.done}/${e.total}] ${e.result!.evaluation.verdict.padEnd(14)} ` : ''}${e.text}`);
      if (e.detail && e.type !== 'result') say(`  └ ${oneLine(e.detail, 160)}`);
    },
    begin() {},
  };
}
