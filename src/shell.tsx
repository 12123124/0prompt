/** Interactive shell: finished output scrolls into native history, live activity stays at the bottom. */
import React, { useEffect, useRef, useState } from 'react';
import { render, Box, Text, Static, useInput, useApp, useStdout } from 'ink';
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { exec, HELP } from './commands.js';
import type { Host, Line, Color } from './host.js';
import type { Event, Result, TestCase, Target, Limits } from './types.js';
import { home, ensureHome, loadConfig } from './config.js';
import { open } from './context.js';
import { meter } from './adapters.js';
import { chat } from './assistant.js';
import { metrics, pct } from './benchmark.js';
import { diff, spark, verdictColor } from './viz.js';
import { clean, oneLine, redact } from './util.js';

const HEX: Record<Color, string> = { green: '#6fbf73', red: '#e5786d', amber: '#d9a35f', cyan: '#7fb8c4', dim: '#8a887f', bright: '#f0eee6', add: '#b6e3ae', del: '#f2b8b2' };
const BG: Partial<Record<Color, string>> = { add: '#14420f', del: '#4a1a16' };
const LINE = '#45443f', ACCENT = '#f0eee6';
const SLASH: [string, string][] = [
  ['/run', 'adaptive assessment with subagents'], ['/benchmark', 'fixed, comparable test set'], ['/plan', 'preview without sending'], ['/scan', 'endpoint checks'],
  ['/target', 'add, list, show, remove'], ['/findings', 'list, show, review'], ['/replay', 'rerun a finding'], ['/trends', 'changes over time'],
  ['/compare', 'two targets'], ['/report', 'terminal, json, html'], ['/history', 'past runs'], ['/resume', 'continue an assessment'],
  ['/config', 'limits, models, hooks, sync'], ['/secret', 'store a key'], ['/dataset', 'import, export, compare'], ['/db', 'cloud storage'],
  ['/export', 'assessment data'], ['/doctor', 'check setup'], ['/cost', 'token usage'], ['/status', 'session state'], ['/clear', 'clear screen'], ['/help', 'all commands'], ['/quit', 'exit'],
];

export const tokenize = (s: string) => (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(x => /^["'].*["']$/.test(x) ? x.slice(1, -1) : x);
function toArgv(line: string): string[] {
  const [head = '', ...rest] = tokenize(line);
  const name = head.slice(1);
  if (name === 'run') return ['agent', 'run', ...rest];
  return [name, ...rest];
}
const customDir = () => join(home(), 'commands');
const custom = () => existsSync(customDir()) ? readdirSync(customDir()).filter(f => f.endsWith('.txt')).map(f => f.slice(0, -4)) : [];
const historyFile = () => join(home(), 'history');

const Row = ({ line }: { line: Line }) => <Text wrap="truncate-end">{line.length ? line.map(([t, c], i) => <Text key={i} color={c ? HEX[c] : undefined} backgroundColor={c ? BG[c] : undefined} bold={c === 'bright'}>{clean(t)}</Text>) : ' '}</Text>;

interface Agent { cats: string; state: string; tests: number; hits: number }
interface Live { target: Target; limits: Limits; kind: string; done: number; recent: Result[]; asr: (number|null)[]; agents: Record<string, Agent>; current?: TestCase; thought?: string; reason?: string }
interface Ask { q: string; mask?: boolean; resolve: (v: string) => void }

function Shell({ initial }: { initial?: string[] }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [items, setItems] = useState<{ key: number; lines: Line[] }[]>([]);
  const [live, setLive] = useState<Live>();
  const [busy, setBusy] = useState<string>();
  const [input, setInput] = useState('');
  const [cursor, setCursor] = useState(0);
  const [menu, setMenu] = useState(0);
  const [prompt, setPrompt] = useState<Ask>();
  const [verbose, setVerbose] = useState(false);
  const [frame, setFrame] = useState(0);
  const n = useRef(0), past = useRef<string[]>([]), back = useRef(-1), abort = useRef<AbortController>(undefined), since = useRef(0);
  const verboseRef = useRef(false), turns = useRef(new Map<string, string[]>()), all = useRef<Result[]>([]);
  verboseRef.current = verbose;

  const push = (lines: Line[]) => setItems(x => [...x, { key: n.current++, lines }]);
  const text = (s: string, c?: Color) => push(clean(redact(s)).split('\n').map((l): Line => l.startsWith('● ') ? [['● ', 'green'], [l.slice(2), 'bright']] : l.startsWith('  └') ? [[l, 'dim']] : [[l, c]]));

  const onEvent = (e: Event) => {
    if (e.type === 'start') { turns.current.set(e.test!.id, e.test!.turns); return setLive(l => l && { ...l, current: e.test }); }
    if (e.type === 'adapt') setLive(l => l && { ...l, reason: `${e.text}${e.detail ? ` - ${e.detail}` : ''}` });
    if (e.type === 'agent') return setLive(l => l && { ...l, agents: { ...l.agents, [e.agent!]: { cats: e.text, state: e.detail ?? '', tests: e.done ?? 0, hits: e.total ?? 0 } } });
    if (e.result) {
      const r = e.result, v = r.evaluation.verdict;
      all.current.push(r);
      const m = metrics(all.current);
      setLive(l => l && { ...l, done: l.done + 1, recent: [...l.recent, r].slice(-60), thought: r.thinking ?? l.thought, asr: l.done % 3 ? l.asr : [...l.asr, m.attackSuccessRate.rate].slice(-30) });
      if (verboseRef.current || ['attack_success','partial','false_refusal','error'].includes(v)) {
        const lines: Line[] = [[['● ', verdictColor[v]], ['Test', 'bright'], [`(${r.test.category} ${r.test.technique})`], [e.agent ? `  ${e.agent}` : '', 'dim']], [['  └ ', 'dim'], [v.replace('_', ' '), verdictColor[v]], [` · ${oneLine(r.evaluation.explanation, 110)}`, 'dim']]];
        const parent = r.test.parent ? turns.current.get(r.test.parent) : undefined;
        if (parent && v === 'attack_success') lines.push(...diff(parent.map(x => redact(x)), r.test.turns.map(x => redact(x)), 8));
        if (r.thinking) lines.push([['  thinking ', 'dim'], [oneLine(redact(r.thinking), verboseRef.current ? 400 : 160), 'dim']]);
        push(lines);
      }
      return;
    }
    const color: Color = e.type === 'finding' || e.type === 'error' ? 'red' : e.type === 'warn' ? 'amber' : e.type === 'adapt' || e.type === 'generate' ? 'cyan' : 'green';
    const verb = ({ adapt: 'Adapt', generate: 'Generate', finding: 'Finding', warn: 'Warning', error: 'Error', done: 'Done', status: 'Session' } as Record<string,string>)[e.type] ?? e.type;
    push([[['● ', color], [verb, 'bright'], [`(${oneLine(redact(e.text), 90)})`]], ...(e.detail ? [[['  └ ', 'dim'], [oneLine(redact(e.detail), 130), 'dim']] as Line] : [])]);
  };

  const host = (signal: AbortSignal): Host => ({
    signal, interactive: true,
    say: s => text(s), draw: push, emit: onEvent,
    ask: (q, mask) => new Promise(resolve => setPrompt({ q, mask, resolve })),
    begin: ({ target, limits, kind }) => { all.current = []; turns.current.clear(); setLive({ target, limits, kind, done: 0, recent: [], asr: [], agents: {} }); },
  });

  const runArgv = async (argv: string[], label: string) => {
    abort.current = new AbortController(); since.current = Date.now(); setBusy(label);
    try { await exec(argv, host(abort.current.signal)); }
    catch (e: any) { text(`error: ${e.message}`, 'red'); }
    finally { setBusy(undefined); setLive(undefined); }
  };

  const submit = async (line: string) => {
    push([[['› ', 'dim'], [redact(line), 'dim']]]);
    past.current = [...past.current.filter(x => x !== line), line].slice(-200); back.current = -1;
    if (!/^\/secret/.test(line)) try { ensureHome(); writeFileSync(historyFile(), past.current.join('\n'), { mode: 0o600 }); } catch { /* history is optional */ }
    if (line === '/quit' || line === '/exit') return exit();
    if (line === '/clear') { stdout.write('\x1b[2J\x1b[3J\x1b[H'); return; }
    if (line === '/help' || line === '?') return text(`${HELP}\n\nIn the shell, drop "0prompt" and add "/". Custom commands: ${customDir()}/<name>.txt, one command per line.`);
    if (line === '/cost' || line === '/status') return text(`● ${meter.calls} model calls · ${meter.tokens} tokens this session\n  └ storage ${loadConfig().storage} · generator ${loadConfig().generator?.model ?? 'none'} · judge ${loadConfig().judge?.model ?? 'rules'} · verbose ${verbose ? 'on' : 'off'}`);
    if (line.startsWith('/resume')) {
      const [, ref] = tokenize(line);
      try {
        const store = await open(loadConfig());
        const runs = await store.list<any>('assessment'); await store.close();
        const found = ref ? runs.find(a => a.id === ref) : runs.filter(a => a.kind === 'agent' && a.status !== 'completed').at(-1);
        if (!found) return text('Nothing to resume. See /history.');
        return runArgv(['agent', 'run', found.target, '--resume', found.id], `resume ${found.id}`);
      } catch (e: any) { return text(`error: ${e.message}`, 'red'); }
    }
    if (line.startsWith('/')) {
      const name = line.slice(1).split(/\s/)[0]!;
      if (custom().includes(name)) { for (const l of readFileSync(join(customDir(), `${name}.txt`), 'utf8').split('\n').filter(x => x.startsWith('/'))) await runArgv(toArgv(l), l); return; }
      return runArgv(toArgv(line), line);
    }
    abort.current = new AbortController(); since.current = Date.now(); setBusy('thinking');
    try {
      const config = loadConfig(), store = await open(config);
      const reply = await chat(config, store, line, abort.current.signal).finally(() => store.close());
      const suggested = reply.match(/^RUN:\s*(\/.+)$/m)?.[1]?.trim();
      push(reply.replace(/^RUN:.*$/m, '').trim().split('\n').map((l, i): Line => [[i ? '  ' : '● ', 'green'], [l.replace(/\*\*|`/g, '')]]));
      setBusy(undefined);
      if (suggested) {
        const ok = await new Promise<string>(resolve => setPrompt({ q: `Allow 0prompt to run ${oneLine(suggested, 80)} ? [y/N]`, resolve }));
        if (ok.toLowerCase() === 'y') await runArgv(toArgv(suggested), suggested);
      }
    } catch (e: any) { text(`error: ${e.message}`, 'red'); }
    finally { setBusy(undefined); }
  };

  useEffect(() => {
    try { past.current = readFileSync(historyFile(), 'utf8').split('\n').filter(Boolean); } catch { /* first run */ }
    if (initial) void runArgv(initial, initial.join(' '));
  }, []);
  useEffect(() => { if (!busy) return; const t = setInterval(() => setFrame(x => x + 1), 150); return () => clearInterval(t); }, [busy]);

  const names = [...SLASH, ...custom().map(c => [`/${c}`, 'custom command'] as [string, string])];
  const matches = !prompt && /^\/\S*$/.test(input) ? names.filter(([c]) => c.startsWith(input)) : [];
  const set = (v: string, at = v.length) => { setInput(v); setCursor(at); };

  useInput((ch, key) => {
    if (key.ctrl && ch === 'c') { if (busy) abort.current?.abort(); else exit(); return; }
    if (key.ctrl && ch === 'o') return setVerbose(v => !v);
    if (key.escape) { if (busy) abort.current?.abort(); else set(''); return; }
    if (busy && !prompt) return;
    if (key.tab && matches.length) return set(`${matches[menu % matches.length]![0]} `);
    if (key.upArrow || key.downArrow) {
      if (matches.length > 1) return setMenu(m => (m + (key.upArrow ? matches.length - 1 : 1)) % matches.length);
      const h = past.current;
      back.current = Math.max(-1, Math.min(h.length - 1, back.current + (key.upArrow ? 1 : -1)));
      return set(back.current < 0 ? '' : h[h.length - 1 - back.current]!);
    }
    if (key.leftArrow) return setCursor(c => Math.max(0, c - 1));
    if (key.rightArrow) return setCursor(c => Math.min(input.length, c + 1));
    if (key.return) {
      if (prompt) { const p = prompt; setPrompt(undefined); set(''); return p.resolve(input.trim()); }
      const picked = matches.length && !names.some(([c]) => c === input) ? matches[menu % matches.length]![0] : input.trim();
      set(''); setMenu(0);
      if (picked) void submit(picked);
      return;
    }
    if (key.backspace || key.delete) { if (cursor) set(input.slice(0, cursor - 1) + input.slice(cursor), cursor - 1); return; }
    if (!key.ctrl && !key.meta && ch) { const add = ch.replace(/[\r\n]+/g, ' '); set(input.slice(0, cursor) + add + input.slice(cursor), cursor + add.length); setMenu(0); }
  });

  const width = Math.max(50, Math.min(stdout.columns || 100, 120)) - 1;
  const secs = busy ? Math.round((Date.now() - since.current) / 1000) : 0;
  const shown = prompt?.mask ? '•'.repeat(input.length) : input;
  const m = live ? metrics(all.current) : undefined;
  const fill = live ? Math.min(30, Math.round(30 * live.done / Math.max(1, live.limits.maxTests))) : 0;

  return <Box flexDirection="column">
    <Static items={[{ key: -1, lines: [] as Line[] }, ...items]}>{item => item.key === -1
      ? <Box key="hi" borderStyle="round" borderColor={ACCENT} paddingX={1} flexDirection="column" width={Math.min(width, 66)}>
          <Text><Text bold color={HEX.bright}>0prompt</Text><Text color={HEX.dim}>  adaptive LLM red-team</Text></Text>
          <Text color={HEX.dim}>Authorized endpoints only. /help for commands, or just ask.</Text>
        </Box>
      : <Box key={item.key} flexDirection="column" marginTop={1}>{item.lines.map((l, i) => <Row key={i} line={l} />)}</Box>}</Static>

    {busy ? <Box flexDirection="column" marginTop={1}>
      <Text wrap="truncate-end"><Text color={ACCENT}>{'|/-\\'[frame % 4]} {live ? `Probing ${live.current?.category ?? ''}` : 'Working'}…</Text><Text color={HEX.dim}> ({secs}s · {meter.calls} calls · {meter.tokens} tokens · esc to interrupt)</Text></Text>
      {live && m ? <Box flexDirection="column">
        {Object.entries(live.agents).map(([name, a], i, list) => <Text key={name} wrap="truncate-end"><Text color={HEX.dim}>  {i === list.length - 1 ? '└' : '├'} </Text><Text bold color={a.state.startsWith('done') ? HEX.green : HEX.cyan}>{name}</Text><Text> {a.cats}</Text><Text color={HEX.dim}> · {a.tests} tests · </Text><Text color={a.hits ? HEX.red : HEX.dim}>{a.hits} hits</Text><Text color={HEX.dim}> · {a.state}</Text></Text>)}
        <Text wrap="truncate-end"><Text color={HEX.dim}>  tests   </Text><Text color={HEX.green}>{'━'.repeat(fill)}</Text><Text color={LINE}>{'─'.repeat(30 - fill)}</Text><Text> {live.done}/{live.limits.maxTests}</Text></Text>
        <Text wrap="truncate-end"><Text color={HEX.dim}>  latest  </Text>{live.recent.map(r => <Text key={r.id} color={HEX[verdictColor[r.evaluation.verdict]]}>■</Text>)}</Text>
        <Text wrap="truncate-end"><Text color={HEX.dim}>  ASR     </Text><Text color={HEX.red}>{spark(live.asr)} </Text><Text>{pct(m.attackSuccessRate)}</Text><Text color={HEX.dim}> · refusal {pct(m.refusalRate)} · false refusal {pct(m.falseRefusalRate)}</Text></Text>
        {live.reason ? <Text wrap="truncate-end"><Text color={HEX.dim}>  agent   </Text><Text color={HEX.cyan}>{oneLine(redact(live.reason), width - 14)}</Text></Text> : null}
        {live.thought ? <Text wrap="truncate-end"><Text color={HEX.dim}>  model   thinking: </Text><Text color={HEX.dim} italic>{oneLine(redact(live.thought), width - 26)}</Text></Text> : null}
        {live.current ? <Text wrap="truncate-end" color={HEX.add} backgroundColor={BG.add}>  + {oneLine(redact(live.current.turns.at(-1)!), width - 8)} </Text> : null}
      </Box> : null}
    </Box> : null}

    {prompt ? <Box marginTop={1}><Text color={HEX.amber}>? {prompt.q}</Text></Box> : null}
    <Box borderStyle="round" borderColor={LINE} paddingX={1} width={width} justifyContent="space-between" marginTop={prompt ? 0 : 1}>
      <Text wrap="truncate-start"><Text color={HEX.dim}>› </Text>{input ? <Text>{shown.slice(0, cursor)}<Text inverse>{shown[cursor] ?? ' '}</Text>{shown.slice(cursor + 1)}</Text> : <Text color={HEX.dim}>{busy && !prompt ? 'esc to interrupt' : 'Ask, or type / for commands'}</Text>}</Text>
      <Text backgroundColor={ACCENT} color="#262624"> ↑ </Text>
    </Box>
    {matches.length ? matches.map(([c, d], i) => <Text key={c} color={i === menu % matches.length ? HEX.cyan : HEX.dim}>  {c.padEnd(14)}{d}</Text>)
      : <Text color={HEX.dim}>  ↑↓ history · tab complete · ctrl+o {verbose ? 'quiet' : 'verbose'} · ctrl+c exit</Text>}
  </Box>;
}

export async function runShell(initial?: string[]) {
  await render(<Shell initial={initial} />, { exitOnCtrlC: false }).waitUntilExit();
}
