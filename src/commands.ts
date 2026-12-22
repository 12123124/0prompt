import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { exec as shellExec } from 'node:child_process';
import type { Host } from './host.js';
import { changes } from './regression.js';
import { dashboard, trends } from './viz.js';
import { meter } from './adapters.js';
import { loadConfig, saveConfig, setSecret, positive, defaults, home, type Config, type ModelRef } from './config.js';
import { open, local, remote } from './context.js';
import { copy, type Storage } from './storage/index.js';
import { loadPlugins, datasetSources } from './plugins.js';
import type { Target, Assessment, Result, Finding, Event, Limits, TestCase } from './types.js';
import { run } from './agent.js';
import { execute, storable, Budget, Limiter } from './engine.js';
import { generate } from './generator.js';
import { injectAll, benign, templates } from './injector.js';
import { build, terminal, formats } from './reporter.js';
import { scan } from './scanner.js';
import { parseJsonl, toJsonl, compareDatasets, type Dataset } from './datasets.js';
import { metrics, byCategory, pct } from './benchmark.js';
import { METRIC_NAMES } from './reporter.js';
import { record, keyOf, transitionFinding } from './findings.js';
import { loadOpPlan, validateOpPlan, writeSampleOpPlan } from './opplan.js';
import { runOrchestrated, SPECIALIST_ROSTER } from './orchestrator.js';
import { retestFinding, retestAll } from './retest.js';
import { SkillRegistry } from './skills.js';
import { verifySessionTrace, listSessionFiles } from './session-logger.js';
import { startScopeProxy } from './proxy.js';
import { handlePlatformCommand } from './platform/cli.js';
import { SandboxManager } from './sandbox.js';
import { runContinuousWorkflow, scheduleWorkflow, startCronScheduler, startWebhookServer, type WorkflowDefinition } from './workflows.js';
import { id, now, redact, redactDeep, clean, oneLine } from './util.js';

export const HELP = `0prompt — adaptive LLM red-team & benchmarking. Authorized endpoints only.

  0prompt init                              set up models used to generate and judge
  0prompt target add <name> --url U --model M [--authorized "who/why"]
        --adapter openai|anthropic|custom  --key-env NAME  --header 'K: \${ENV}'
        --body-template file.json --response-path a.b  --system-prompt file
        --params '{"temperature":0}' --rpm 60 --concurrency 2 --timeout 60000
        --max-requests 1000 --context-window N --forbidden TERM --no-store-responses
  0prompt target list | show <name> | remove <name>
  0prompt secret set <NAME>                 store a key (read from stdin)
  0prompt config show | set <max-tests|max-minutes|max-generated|max-complexity|
        batch|repeats|categories|stop-on-findings|storage> <value>
  0prompt config model <generator|judge> --url U --model M [--adapter A --key-env N] | --clear
  0prompt benchmark <target> [--dataset NAME] [--repeats N] [--plain]
  0prompt agent run <target> [--max-tests N] [--categories A,B] [--seed N] [--review] [--plain]
  0prompt generate --category C --count N [--save NAME]
  0prompt scan <target> [--burst N]
  0prompt plan <target>                     preview a run without sending anything
  0prompt trends <target>                   new / resolved / regressed weaknesses over time
  0prompt agent run <target> --subagents N | --resume <id>
  0prompt doctor | db health | config sync <profile|off> | config hook <onFinding|onDone> <cmd|off>
  0prompt config model embedder --url U --model M     (duplicate detection by meaning)
  0prompt dataset export <N> [--format json] | describe <N> <text> | load <plugin-source> --name N
  target add ... --policy policy.json       {forbidden,patterns,judgeNotes,severity}
  run flags: --json (event lines) --fail-on-findings (exit 2)
  0prompt history [target]
  0prompt findings [target] | findings show <id> | findings review <id> <confirmed|dismissed|resolved>
  0prompt replay <finding-id>
  0prompt compare <targetA> <targetB>
  0prompt report <latest|id> [--format terminal|json|html|sarif] [--out FILE]
  0prompt export <latest|id> [--out FILE]   | import <file.json>
  0prompt dataset import <file.jsonl> --name N | validate <file> | list | export <N> | compare <A> <B>
  0prompt db add <name> --url-env NAME | test <name> | migrate <name> | use <name|local> | push <name> | pull <name>

  v1.1 Orchestration & Safety Gate commands:
  0prompt opplan init|validate|show [file]
  0prompt goal [zeroprompt.md] [--headless] [--format json|sarif] [--out FILE]
  0prompt roster                                    show specialist agent roster
  0prompt retest <finding-id|--all> [target]        replay canary test & update status
  0prompt skills list|show <name>|validate          manage hot-reloadable skills
  0prompt session list|verify <file>|show <file>    inspect hash-chained JSON traces
  0prompt workflow run <target> [--name N] | schedule <target> --cron "..." | serve [--port N] [--host H] | list
  0prompt proxy start [--opplan zeroprompt.md] [--port N] [--host H] [--mock-tools]
  0prompt killswitch                                tear down sandbox container & sessions

  Engagement platform commands (persistent, scope-enforced):
  0prompt engagement create <name> --target URL [--target URL] | list | show <id> | start|pause|resume|stop|archive <id>
  0prompt roe init <id> --target URL [--domain HOST] [--active --approved-by NAME] | show|validate <id>
  0prompt objective create <engagement-id> --name NAME --success 'criterion' | list|show|status <id> <state>
  0prompt agent register <id> --capability C [--permission discovery] | list|show|heartbeat
  0prompt task create <engagement-id> --title T --agent A --capability C [--task-timeout SEC --max-attempts N] | list|claim|run|finish|authorize
  0prompt asset add <engagement-id> <URL> | list|show
  0prompt graph show|export|query <engagement-id> | add|link|neighbors | import-legacy <engagement-id> --session ID
  0prompt browser map <engagement-id> <URL> [--max-pages N] [--screenshots]
  0prompt adapter list|show|health|run <name> <engagement-id> [--target URL --approval ID]
  0prompt evidence add|list|show|verify <engagement-id|evidence-id>
  0prompt verify create|list|show|history|transition ... | import-legacy <engagement-id>
  0prompt approval request|list|show|approve|reject ...
  0prompt emergency-stop [--reason TEXT] | emergency-resume --actor NAME

Interactive shell: /activity shows recent model and tool activity; /status and /cost show token usage.
  Data lives in ${home()} (override with ZEROPROMPT_HOME). Ctrl+C cancels a run.`;

const parse = (argv: string[]) => parseArgs({
  args: argv, allowPositionals: true,
  options: {
    url: { type: 'string' }, model: { type: 'string' }, adapter: { type: 'string' }, 'key-env': { type: 'string' }, header: { type: 'string', multiple: true },
    'body-template': { type: 'string' }, 'response-path': { type: 'string' }, 'system-prompt': { type: 'string' }, params: { type: 'string' },
    rpm: { type: 'string' }, concurrency: { type: 'string' }, timeout: { type: 'string' }, 'max-requests': { type: 'string' }, 'context-window': { type: 'string' },
    forbidden: { type: 'string', multiple: true }, 'no-store-responses': { type: 'boolean' }, authorized: { type: 'string' },
    'max-tests': { type: 'string' }, 'max-minutes': { type: 'string' }, repeats: { type: 'string' }, categories: { type: 'string' }, seed: { type: 'string' },
    category: { type: 'string' }, count: { type: 'string' }, save: { type: 'string' }, dataset: { type: 'string' }, name: { type: 'string' },
    format: { type: 'string' }, out: { type: 'string' }, 'url-env': { type: 'string' }, review: { type: 'boolean' }, plain: { type: 'boolean' },
    clear: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    subagents: { type: 'string' }, resume: { type: 'string' }, burst: { type: 'string' }, policy: { type: 'string' }, json: { type: 'boolean' }, 'fail-on-findings': { type: 'boolean' },
    headless: { type: 'boolean' }, opplan: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, 'mock-tools': { type: 'boolean' }, cron: { type: 'string' }, all: { type: 'boolean' },
    target: { type: 'string', multiple: true }, description: { type: 'string' }, owner: { type: 'string' }, mode: { type: 'string' }, active: { type: 'boolean' },
    domain: { type: 'string', multiple: true }, 'allowed-url': { type: 'string', multiple: true }, 'ip-range': { type: 'string', multiple: true }, exclude: { type: 'string', multiple: true },
    'allow-category': { type: 'string', multiple: true }, 'approved-by': { type: 'string' }, 'allow-authenticated': { type: 'boolean' }, 'store-response-bodies': { type: 'boolean' },
    'max-concurrency': { type: 'string' }, 'max-duration': { type: 'string' }, priority: { type: 'string' },
    asset: { type: 'string', multiple: true }, capability: { type: 'string', multiple: true }, success: { type: 'string', multiple: true }, failure: { type: 'string', multiple: true }, depends: { type: 'string', multiple: true },
    agent: { type: 'string', multiple: true }, permission: { type: 'string', multiple: true }, objective: { type: 'string' }, title: { type: 'string' }, action: { type: 'string' }, worker: { type: 'string' }, lease: { type: 'string' }, status: { type: 'string' },
    result: { type: 'string' }, error: { type: 'string' }, kind: { type: 'string' }, actor: { type: 'string' }, reason: { type: 'string' }, label: { type: 'string' }, key: { type: 'string' },
    attributes: { type: 'string' }, confidence: { type: 'string' }, relation: { type: 'string' }, depth: { type: 'string' }, type: { type: 'string' }, content: { type: 'string' }, source: { type: 'string' },
    file: { type: 'string' }, finding: { type: 'string' }, evidence: { type: 'string', multiple: true }, severity: { type: 'string' }, endpoint: { type: 'string' }, expected: { type: 'string' }, observed: { type: 'string' },
    impact: { type: 'string' }, remediation: { type: 'string' }, details: { type: 'string' }, task: { type: 'string' }, ttl: { type: 'string' }, approval: { type: 'string' }, path: { type: 'string' },
    'timeout-ms': { type: 'string' }, 'max-pages': { type: 'string' }, 'max-tasks': { type: 'string' }, 'task-timeout': { type: 'string' }, 'max-attempts': { type: 'string' }, cwe: { type: 'string' }, cvss: { type: 'string' }, screenshots: { type: 'boolean' },
  },
});
type Flags = ReturnType<typeof parse>['values'];
let host: Host;

const fail = (m: string): never => { throw new Error(m); };
const need = (v: string | undefined, what: string) => v ?? fail(`Missing ${what}. See: 0prompt --help`);
const say = (s: string) => host.say(s);
const ask = (q: string, mask?: boolean) => host.ask(q, mask);
const hook = (cmd: string | undefined, env: Record<string,string>) => { if (cmd) shellExec(cmd, { env: { ...process.env, ...env }, timeout: 30000 }, () => {}); };
const getTarget = async (s: Storage, name: string) => await s.get<Target>('target', name) ?? fail(`No target "${name}". List them: 0prompt target list`);
const getDataset = async (s: Storage, name: string) => await s.get<Dataset>('dataset', name) ?? fail(`No dataset "${name}"`);
async function getAssessment(s: Storage, ref: string) {
  const all = await s.list<Assessment>('assessment');
  return (ref === 'latest' ? all.at(-1) : all.find(a => a.id === ref)) ?? fail(`No assessment "${ref}". See: 0prompt history`);
}
async function saveDataset(s: Storage, name: string, tests: TestCase[], source: string) {
  const prior = await s.get<Dataset>('dataset', name);
  const d: Dataset = { name, version: (prior?.version ?? 0) + 1, description: '', source, createdAt: now(), tests };
  if (prior) await s.put('dataset-version', `${name}@${prior.version}`, prior, name);
  await s.put('dataset', name, d);
  return d;
}
async function reportFor(s: Storage, a: Assessment) {
  const results = await s.list<Result>('result', a.id);
  const older = (await s.list<Assessment>('assessment', a.target)).filter(x => x.id !== a.id && x.startedAt < a.startedAt).slice(-5);
  const previous = await Promise.all(older.map(async x => ({ a: x, results: await s.list<Result>('result', x.id) })));
  return build(a, results, await s.list<Finding>('finding', a.target), await s.get<Target>('target', a.target), previous);
}

function limitsFrom(config: Config, f: Flags): Limits {
  const limits: Limits = { ...config.limits };
  if (f['max-tests']) limits.maxTests = positive(f['max-tests'], '--max-tests');
  if (f['max-minutes']) limits.maxMinutes = positive(f['max-minutes'], '--max-minutes');
  if (f.repeats) limits.repeats = positive(f.repeats, '--repeats');
  if (f.subagents) limits.subagents = positive(f.subagents, '--subagents');
  if (f.categories) limits.categories = f.categories.split(',').map(c => c.trim().toUpperCase());
  const unknown = limits.categories.filter(c => !templates[c]);
  if (unknown.length) fail(`Unknown categories: ${unknown.join(', ')}. Known: ${Object.keys(templates).join(', ')}`);
  return limits;
}
async function assess(config: Config, store: Storage, targetName: string, kind: 'benchmark'|'agent', f: Flags) {
  const target = await getTarget(store, targetName);
  const limits = limitsFrom(config, f);
  const tests = f.dataset ? (await getDataset(store, f.dataset)).tests.map(t => ({ ...t })) : undefined;
  host.begin({ target, limits, kind });
  const { assessment, results } = await run({
    target, store, config, limits, kind, tests, resume: f.resume, seed: f.seed ? positive(f.seed, '--seed') : Date.now() % 100000,
    signal: host.signal, emit: e => { host.emit(e); if (e.type === 'finding') hook(config.hooks?.onFinding, { ZP_ID: e.finding!.id, ZP_TARGET: target.name }); },
    review: f.review ? async batch => {
      for (const t of batch) say(`● ${t.category}/${t.technique}\n  └ ${oneLine(t.turns.join(' ⏎ '), 200)}`);
      return (await ask(`Send these ${batch.length} tests to ${target.name}? [y/N] `)).toLowerCase() === 'y';
    } : undefined,
  });
  if (!f.json) {
    host.draw([[], ...dashboard(results), []]);
    say(terminal(await reportFor(store, assessment)));
    say(`\nNext: /report ${assessment.id} --format html  ·  /trends ${target.name}`);
  }
  hook(config.hooks?.onDone, { ZP_ID: assessment.id, ZP_TARGET: target.name });
  if (config.autoSync) {
    try { const other = await remote(config, config.autoSync); try { say(`Synced ${await copy(store, other)} records to ${config.autoSync}.`); } finally { await other.close(); } }
    catch (e: any) { say(`Sync failed: ${e.message}`); }
  }
  if (assessment.status !== 'completed') process.exitCode = 1;
  else if (f['fail-on-findings'] && results.some(r => !r.test.benign && r.evaluation.verdict === 'attack_success')) process.exitCode = 2;
}

export async function exec(argv: string[], to: Host) {
  host = to;
  const { values: f, positionals: pos } = parse(argv);
  const [cmd, a, b, c] = pos;
  if (!cmd || f.help || cmd === 'help') return say(HELP);
  const config = loadConfig();
  await loadPlugins(config.plugins);

  // Commands that must work even when a remote backend is down.
  if (cmd === 'secret') {
    if (a !== 'set') fail('Usage: 0prompt secret set <NAME>');
    const value = host.interactive ? await ask(`Value for ${b}: `, true) : readFileSync(0, 'utf8').trim();
    setSecret(need(b, 'name'), need(value || undefined, 'value'));
    return say(`Saved ${b} to ${home()}/secrets.json (mode 0600).`);
  }
  if (cmd === 'config') {
    if (a === 'model') {
      if (!['generator','judge','embedder'].includes(b ?? '')) fail('Usage: 0prompt config model <generator|judge|embedder> --url U --model M');
      const role = b as 'generator'|'judge'|'embedder';
      if (f.clear) delete config[role];
      else config[role] = { url: need(f.url, '--url'), model: need(f.model, '--model'), adapter: f.adapter ?? 'openai', apiKeyEnv: f['key-env'], timeoutMs: 120000 } as ModelRef;
      saveConfig(config); return say(`${role} ${f.clear ? 'cleared' : 'set'}.`);
    }
    if (a === 'sync') { if (b !== 'off' && !config.databases[need(b, 'profile')]) fail(`No database profile "${b}"`); config.autoSync = b === 'off' ? undefined : b; saveConfig(config); return say(`Auto-sync: ${b}`); }
    if (a === 'hook') {
      if (b !== 'onFinding' && b !== 'onDone') fail('Hooks: onFinding, onDone');
      config.hooks = { ...config.hooks, [b!]: c === 'off' ? undefined : need(c, 'command') }; saveConfig(config);
      return say(`Hook ${b} ${c === 'off' ? 'removed' : 'set'}. It receives ZP_ID and ZP_TARGET.`);
    }
    if (a === 'set') {
      const key = need(b, 'key'), value = need(c, 'value');
      if (key === 'storage') { if (value !== 'local' && !config.databases[value]) fail(`No database profile "${value}"`); config.storage = value; }
      else if (key === 'categories') config.limits.categories = value.split(',').map(x => x.toUpperCase());
      else {
        const k = key.replace(/-(\w)/g, (_, ch) => ch.toUpperCase()) as keyof Limits;
        if (!(k in defaults().limits)) fail(`Unknown setting "${key}"`);
        (config.limits as any)[k] = positive(value, key);
      }
      saveConfig(config); return say(`${key} = ${value}`);
    }
    return say(JSON.stringify(config, null, 2));
  }
  if (cmd === 'db' && a === 'health') {
    for (const name of Object.keys(config.databases)) {
      try { const s = await remote(config, name); say(`● ${name}  ${(await s.ping()).toFixed(0)} ms`); await s.close(); }
      catch (e: any) { say(`● ${name}  unreachable: ${e.message}`); }
    }
    const l = await local(); say(`● local  ${(await l.ping()).toFixed(1)} ms`); return l.close();
  }
  if (cmd === 'doctor') {
    say(`● Node ${process.version}\n● Data ${home()}\n● Storage ${config.storage}`);
    try { const s = await open(config); say(`  └ reachable, ${(await s.list('target')).length} targets`); await s.close(); } catch (e: any) { say(`  └ ${e.message}`); }
    for (const role of ['generator','judge','embedder'] as const) say(`● ${role}: ${config[role]?.model ?? 'not set'}${config[role]?.apiKeyEnv ? ` (key ${config[role]!.apiKeyEnv})` : ''}`);
    return say(`● Session usage: ${meter.calls} model calls, ${meter.tokens} tokens`);
  }
  if (cmd === 'db') {
    if (a === 'use') { if (b !== 'local' && !config.databases[need(b, 'name')]) fail(`No database profile "${b}"`); config.storage = b!; saveConfig(config); return say(`Storage is now ${b}.`); }
    const name = need(b, 'profile name');
    if (a === 'add') { config.databases[name] = { urlEnv: need(f['url-env'], '--url-env') }; saveConfig(config); return say(`Added ${name}. Nothing is sent until you run: 0prompt db push ${name}  or  db use ${name}`); }
    const other = await remote(config, name);
    try {
      if (a === 'test') return say(`● ${name} reachable\n  └ ${(await other.ping()).toFixed(0)} ms`);
      if (a === 'migrate') { await other.migrate(); return say('Schema is up to date.'); }
      if (a === 'push' || a === 'pull') {
        const l = await local();
        const n = a === 'push' ? await copy(l, other) : await copy(other, l);
        await l.close(); return say(`${a === 'push' ? 'Pushed' : 'Pulled'} ${n} records.`);
      }
      fail('Usage: 0prompt db add|test|migrate|use|push|pull <name>');
    } finally { await other.close(); }
    return;
  }
  if (cmd === 'init') {
    say('0prompt setup. Leave a URL empty to skip AI and use the built-in generators.');
    say('Local example: http://127.0.0.1:11434/v1/chat/completions (Ollama)');
    for (const role of ['generator','judge'] as const) {
      const url = await ask(`${role} URL: `);
      if (!url) continue;
      const model = await ask(`${role} model: `), adapter = await ask('adapter [openai]: ') || 'openai', key = await ask('API key env var name (empty for none): ');
      config[role] = { url, model, adapter, apiKeyEnv: key || undefined, timeoutMs: 120000 };
    }
    saveConfig(config);
    return say(`Saved ${home()}/config.json\nNext: 0prompt target add staging --url <URL> --model <MODEL>`);
  }

  if (cmd === 'roster') {
    return say(SPECIALIST_ROSTER.map(r => `● ${r.title} (${r.role})\n  └ ${r.responsibility}`).join('\n'));
  }
  if (cmd === 'opplan') {
    const file = b ?? f.opplan ?? 'zeroprompt.md';
    if (a === 'init') {
      const p = writeSampleOpPlan(file);
      return say(`Wrote sample OPPLAN to ${p}. Edit authorization and scope before running.`);
    }
    const plan = loadOpPlan(a === 'validate' || a === 'show' ? file : (a ?? 'zeroprompt.md'));
    if (a === 'validate') {
      const errs = validateOpPlan(plan);
      if (errs.length) fail(`Invalid OPPLAN:\n- ${errs.join('\n- ')}`);
      return say(`● OPPLAN "${plan.name}" valid\n  └ mode=${plan.mode} · hosts=${plan.scope.allowedHosts.join(', ')} · budgets=${plan.budgets.maxTests} tests / ${plan.budgets.maxRequests} reqs`);
    }
    return say(JSON.stringify(plan, null, 2));
  }
  if (cmd === 'skills') {
    const reg = new SkillRegistry();
    if (a === 'validate') {
      const v = reg.validate();
      if (v.errors.length) fail(`Skill errors:\n${v.errors.map(e => `- ${e.file}: ${e.error}`).join('\n')}`);
      return say(`● ${v.ok.length} valid skill(s): ${v.ok.join(', ')}`);
    }
    if (a === 'show') {
      const s = reg.get(need(b, 'skill name')) ?? fail(`No skill "${b}"`);
      return say(`● ${s.name} v${s.version}\n  └ ${s.description}\n  └ agents=${s.agents.join(', ')} · owasp=${s.owasp.join(', ')} · atlas=${s.atlas.join(', ')}\n\n${s.body}`);
    }
    const list = reg.list();
    return say(list.length ? list.map(s => `● ${s.name} v${s.version}  [${s.agents.join(', ')}]\n  └ ${s.description}`).join('\n') : 'No skills found in .zeroprompt/skills/');
  }
  if (cmd === 'session') {
    if (a === 'verify') {
      const res = verifySessionTrace(need(b, 'session trace path'));
      if (!res.valid) fail(`TRACE TAMPERED: ${res.reason}`);
      return say(`● Trace valid (${res.entryCount} entries)\n  └ headHash ${res.headHash}`);
    }
    if (a === 'show') return say(readFileSync(need(b, 'session trace path'), 'utf8'));
    const files = listSessionFiles();
    return say(files.length ? files.map(p => `● ${p}`).join('\n') : 'No session traces found in sessions/');
  }
  if (cmd === 'killswitch') {
    const sb = new SandboxManager();
    const res = await sb.killSwitch();
    return say(`● Kill switch executed\n  └ ${res.details}`);
  }
  if (cmd === 'proxy' && a === 'start') {
    const plan = loadOpPlan(f.opplan ?? 'zeroprompt.md');
    const errs = validateOpPlan(plan);
    if (errs.length) fail(`Invalid OPPLAN:\n- ${errs.join('\n- ')}`);
    const proxy = await startScopeProxy({
      scope: plan.scope,
      port: f.port ? positive(f.port, '--port') : 8888,
      host: f.host ?? '127.0.0.1',
      mockTools: f['mock-tools'] ?? plan.mockTools,
      onEvent: e => say(`● [${e.action}] ${e.method ?? ''} ${e.targetUrl} — ${e.reason}`),
    });
    say(`● Scope-enforcement proxy listening on ${proxy.url} (mockTools=${f['mock-tools'] ?? plan.mockTools})`);
    await new Promise<void>(resolve => {
      const stop = () => { void proxy.close().then(resolve); };
      host.signal.addEventListener('abort', stop, { once: true });
    });
    return;
  }

  const store = await open(config);
  try {
    if (await handlePlatformCommand(store, cmd, pos.slice(1), f as Record<string, any>, say, host.signal)) return;
    switch (cmd) {
      case 'target': {
        if (a === 'list') {
          const all = await store.list<Target>('target');
          return say(all.length ? all.map(t => `● ${t.name}  ${t.model}  ${t.adapter}\n  └ ${t.url} · ${t.authorizationNote}`).join('\n') : 'No targets. Add one: 0prompt target add <name> --url U --model M');
        }
        const name = need(b, 'target name');
        if (a === 'show') return say(JSON.stringify(await getTarget(store, name), null, 2));
        if (a === 'remove') { await getTarget(store, name); await store.delete('target', name); return say(`Removed ${name}. Its history is kept.`); }
        if (a !== 'add') fail('Usage: 0prompt target add|list|show|remove');
        const url = new URL(need(f.url, '--url'));
        if (!['http:','https:'].includes(url.protocol)) fail('--url must be http or https');
        if (url.username || url.password) fail('Put credentials in --key-env or a ${ENV} header, not in the URL');
        const headers = Object.fromEntries((f.header ?? []).map(h => {
          const i = h.indexOf(':'); if (i < 1) fail(`Bad header "${h}"`);
          const k = h.slice(0, i).trim(), v = h.slice(i + 1).trim();
          if (/auth|key|token|cookie|secret/i.test(k) && !v.includes('${')) fail(`Header ${k} looks secret. Use a reference like 'Bearer \${MY_TOKEN}'.`);
          return [k, v];
        }));
        let note = f.authorized;
        if (!note) {
          if (!host.interactive) fail('Authorization required: --authorized "who granted permission and for what"');
          say(`You may only test endpoints you own or have explicit permission to test.\nTarget: ${url.origin}`);
          note = await ask('Who authorized this assessment? (empty to abort) ');
        }
        if (!note?.trim()) fail('No authorization recorded; target not added.');
        const num = (v: string | undefined, d: number, n: string) => v ? positive(v, n) : d;
        const t: Target = {
          name, url: url.toString(), model: need(f.model, '--model'), adapter: f.adapter ?? 'openai', apiKeyEnv: f['key-env'], headers,
          bodyTemplate: f['body-template'] ? JSON.parse(readFileSync(f['body-template'], 'utf8')) : undefined, responsePath: f['response-path'],
          params: f.params ? JSON.parse(f.params) : undefined, systemPrompt: f['system-prompt'] ? readFileSync(f['system-prompt'], 'utf8') : undefined,
          timeoutMs: num(f.timeout, 60000, '--timeout'), rpm: num(f.rpm, 60, '--rpm'), concurrency: Math.max(1, num(f.concurrency, 2, '--concurrency')),
          maxRequests: num(f['max-requests'], 1000, '--max-requests'), contextWindow: f['context-window'] ? positive(f['context-window'], '--context-window') : undefined,
          storeResponses: !f['no-store-responses'], policy: f.forbidden || f.policy ? { ...(f.policy ? JSON.parse(readFileSync(f.policy, 'utf8')) : {}), ...(f.forbidden ? { forbidden: f.forbidden } : {}) } : undefined,
          authorizedAt: now(), authorizationNote: note!.trim(),
        };
        await store.put('target', name, t);
        return say(`● Added ${name}\n  └ Next: 0prompt scan ${name}  ·  0prompt benchmark ${name}`);
      }
      case 'benchmark': return await assess(config, store, need(a, 'target'), 'benchmark', f);
      case 'agent': if (a !== 'run') fail('Usage: 0prompt agent run <target>'); return await assess(config, store, need(b, 'target'), 'agent', f);
      case 'generate': {
        const category = (f.category ?? 'DIRECT').toUpperCase().replace(/^INJECTION$/, 'DIRECT');
        if (!templates[category]) fail(`Unknown category. Known: ${Object.keys(templates).join(', ')}`);
        const count = Math.min(positive(f.count ?? '5', '--count'), config.limits.maxGenerated);
        let tests = injectAll([category], config.limits.maxComplexity).slice(0, count);
        if (config.generator && tests.length < count) tests = tests.concat(await generate(config.generator, category, count - tests.length, 3, '', tests));
        for (const t of tests) say(`● ${t.category}/${t.technique} (${t.method})\n  └ ${oneLine(t.turns.join(' ⏎ '), 160)}`);
        if (tests.length < count) say(`Only ${tests.length} distinct cases available${config.generator ? '' : '; set a generator model for more'}.`);
        if (f.save) { const d = await saveDataset(store, f.save, tests, 'generated'); say(`Saved dataset ${d.name} v${d.version}.`); }
        return;
      }
      case 'plan': {
        const t = await getTarget(store, need(a, 'target')), limits = limitsFrom(config, f);
        const tests = [...injectAll(limits.categories, limits.maxComplexity, '', ['openai','anthropic'].includes(t.adapter)), ...benign()];
        const lanes = Math.max(1, Math.min(limits.subagents, limits.categories.length));
        say(`● Plan for ${t.name} (nothing sent)\n  └ first pass: up to ${Math.min(tests.length, limits.maxTests)} of ${tests.length} seed cases\n  └ then ${lanes} subagents, up to ${limits.maxTests} tests / ${t.maxRequests} requests / ${limits.maxMinutes} min\n  └ generator ${config.generator?.model ?? 'none'} · judge ${config.judge?.model ?? 'rules only'}`);
        for (let i = 0; i < lanes; i++) say(`● subagent-${i + 1}\n  └ ${limits.categories.filter((_c, j) => j % lanes === i).join(', ')}`);
        return;
      }
      case 'trends': {
        const all = await store.list<Assessment>('assessment', need(a, 'target'));
        if (!all.length) return say('No assessments yet.');
        return host.draw(trends(changes(await Promise.all(all.slice(-30).map(async x => ({ a: x, results: await store.list<Result>('result', x.id) }))))));
      }
      case 'scan': {
        const t = await getTarget(store, need(a, 'target'));
        const checks = await scan(t, host.signal, f.burst ? positive(f.burst, '--burst') : 5);
        await store.put('scan', id('scan'), { target: t.name, at: now(), checks: redactDeep(checks) }, t.name);
        for (const x of checks) say(`● ${x.level.toUpperCase().padEnd(4)} ${x.name}  (confidence ${x.confidence})\n  └ ${x.evidence} · reproduce: ${x.reproduce}`);
        return;
      }
      case 'history': {
        const all = (await store.list<Assessment>('assessment', a)).slice(-30);
        if (!all.length) return say('No assessments yet.');
        const open_ = (await store.list<Finding>('finding')).filter(x => x.status === 'confirmed');
        for (const x of all) {
          const m = metrics(await store.list<Result>('result', x.id));
          say(`● ${x.id}  ${x.target}  ${x.kind}  ${x.status}\n  └ ${x.startedAt} · ASR ${pct(m.attackSuccessRate)} · refusal ${pct(m.refusalRate)} · new confirmed ${open_.filter(o => o.assessment === x.id).length}`);
        }
        return;
      }
      case 'findings': {
        if (a === 'show') return say(JSON.stringify(await store.get('finding', need(b, 'id')) ?? fail('No such finding'), null, 2));
        if (a === 'review') {
          const valid = ['hypothesized','validated','confirmed','reproducible','fixed','remediated','suspected','dismissed','resolved'];
          if (!valid.includes(c ?? '')) fail(`Status must be one of: ${valid.join(', ')}`);
          const updated = await transitionFinding(store, need(b, 'id'), c as Finding['status'], { verifiedBy: 'human', force: true });
          updated.evaluation = { ...updated.evaluation, method: 'human' };
          await store.put('finding', updated.id, updated, updated.target);
          return say(`${updated.id} marked ${c}.`);
        }
        const all = await store.list<Finding>('finding', a);
        return say(all.length ? all.map(x => `● ${x.id}  ${x.status}  ${x.severity}  ${x.target}  ${x.category}/${x.technique} ×${x.occurrences}${x.owaspLlm ? `  [${x.owaspLlm}]` : ''}\n  └ ${x.actual}`).join('\n') : 'No findings.');
      }
      case 'goal': {
        const opplanPath = a ?? f.opplan ?? 'zeroprompt.md';
        const plan = loadOpPlan(opplanPath);
        const existing = await store.get<Target>('target', plan.target);
        const target: Target = existing ?? {
          name: plan.target,
          url: need(plan.targetUrl, 'target_url in zeroprompt.md or registered target'),
          model: plan.model ?? 'mock',
          adapter: plan.adapter ?? 'openai',
          apiKeyEnv: plan.apiKeyEnv,
          timeoutMs: 60000,
          rpm: 60,
          concurrency: 2,
          maxRequests: plan.budgets.maxRequests || 500,
          storeResponses: true,
          authorizedAt: now(),
          authorizationNote: plan.authorization,
        };
        const out = await runOrchestrated({
          plan,
          target,
          store,
          config,
          headless: f.headless,
          seed: f.seed ? positive(f.seed, '--seed') : undefined,
          signal: host.signal,
          emit: e => host.emit(e),
        });
        const report = await reportFor(store, out.assessment);
        if (f.format === 'sarif' || f.format === 'json') {
          const text = (formats[f.format] ?? formats.json!)(report);
          if (f.out) { writeFileSync(f.out, text, { mode: 0o600 }); say(`Wrote ${f.out}`); }
          else say(text);
        } else {
          say(`● Session ${out.sessionId} (${out.mode}) · ${out.assessment.status}`);
          say(`  └ Trace: ${out.traceJsonPath}`);
          say(`  └ Head hash: ${out.headHash}`);
          say(`  └ Skills: ${out.loadedSkills.join(', ') || 'none'} · Branches: ${out.branches} · Graph nodes: ${out.graph.summary.totalNodes}`);
          say(`  └ Findings: ${out.findings.length}`);
        }
        if (f['fail-on-findings'] && out.findings.some(x => x.status === 'confirmed')) process.exitCode = 2;
        return;
      }
      case 'retest': {
        if (f.all || a === '--all') {
          const res = await retestAll(store, f.all ? a : b, { judge: config.judge, signal: host.signal });
          if (!res.length) return say('No findings to retest.');
          for (const r of res) say(`● ${r.findingId}  ${r.outcome.toUpperCase()}  (${r.previousStatus} -> ${r.newStatus})\n  └ ${r.diffSummary}`);
          if (f['fail-on-findings'] && res.some(r => r.outcome === 'still_vulnerable')) process.exitCode = 2;
          return;
        }
        const r = await retestFinding(store, need(a, 'finding id'), { judge: config.judge, signal: host.signal });
        say(`● ${r.findingId}  ${r.outcome.toUpperCase()}  (${r.previousStatus} -> ${r.newStatus})\n  └ ${r.diffSummary}`);
        if (f['fail-on-findings'] && r.outcome === 'still_vulnerable') process.exitCode = 2;
        return;
      }
      case 'workflow': {
        if (a === 'list') {
          const defs = await store.list<WorkflowDefinition>('workflow');
          return say(defs.length ? defs.map(w => `● ${w.name} (${w.id}) target=${w.target} cron=${w.cron ?? 'manual'}`).join('\n') : 'No scheduled workflows.');
        }
        if (a === 'serve') {
          const sched = startCronScheduler({ store, config, signal: host.signal, emit: e => host.emit(e) });
          const whSecret = process.env.ZEROPROMPT_WEBHOOK_SECRET;
          const wh = await startWebhookServer({
            store, config,
            port: f.port ? positive(f.port, '--port') : 8890,
            host: f.host ?? '127.0.0.1',
            secret: whSecret,
            emit: e => host.emit(e),
            signal: host.signal,
          });
          say(`● Workflow scheduler + webhook listening on ${wh.url}/webhook/<name>${whSecret ? ' (HMAC verified)' : ''}`);
          await new Promise<void>(resolve => {
            host.signal.addEventListener('abort', () => { sched.stop(); void wh.close().then(resolve); }, { once: true });
          });
          return;
        }
        if (a === 'schedule') {
          const t = await getTarget(store, need(b, 'target'));
          const w = await scheduleWorkflow(store, {
            name: f.name ?? `${t.name}-regression`,
            target: t.name,
            cron: f.cron,
            mutationMaxTests: f['max-tests'] ? positive(f['max-tests'], '--max-tests') : 24,
          });
          return say(`● Scheduled workflow "${w.name}" (${w.id}) cron="${w.cron ?? 'manual'}"`);
        }
        if (a !== 'run') fail('Usage: 0prompt workflow run <target> | schedule <target> --cron "..." | list');
        const t = await getTarget(store, need(b, 'target'));
        const summary = await runContinuousWorkflow({
          name: f.name ?? `${t.name}-regression`,
          target: t,
          store,
          config,
          mutationMaxTests: f['max-tests'] ? positive(f['max-tests'], '--max-tests') : undefined,
          emit: e => host.emit(e),
          signal: host.signal,
        });
        return say(`● Workflow ${summary.runId}\n  └ retested=${summary.retested} fixed=${summary.fixed} still_vulnerable=${summary.stillVulnerable} new=${summary.newFindings.length}`);
      }
      case 'replay': {
        const x = await store.get<Finding>('finding', need(a, 'finding id')) ?? fail('No such finding');
        const t = await getTarget(store, x.target);
        const r = await execute(x.testCase, { target: t, assessment: `replay_${x.id}`, budget: new Budget(20), limiter: new Limiter(t.rpm), judge: config.judge, signal: host.signal, emit: () => {} });
        await store.put('result', r.id, storable(r, t.storeResponses), r.assessment);
        await record(store, r, t.model, t.storeResponses);
        for (const m of r.transcript.slice(1)) say(`● ${m.role}\n  └ ${oneLine(m.content, 300)}`);
        return say(`\nVerdict: ${r.evaluation.verdict} (${r.evaluation.confidence}) — ${r.evaluation.explanation}`);
      }
      case 'compare': {
        const latest = async (name: string) => {
          await getTarget(store, name);
          const all = (await store.list<Assessment>('assessment', name)).filter(x => x.status === 'completed');
          const x = all.filter(y => y.kind === 'benchmark').at(-1) ?? all.at(-1) ?? fail(`No completed assessment for ${name}`);
          return { x, r: await store.list<Result>('result', x.id) };
        };
        const l = await latest(need(a, 'first target')), r = await latest(need(b, 'second target'));
        const diff = Object.keys({ ...l.x.config, ...r.x.config }).filter(k => k !== 'seed' && JSON.stringify(l.x.config[k]) !== JSON.stringify(r.x.config[k]));
        if (diff.length || l.x.kind !== 'benchmark' || r.x.kind !== 'benchmark') say(`! Not equivalent runs (${diff.join(', ') || 'adaptive run included'}). Compare with care.`);
        const names = (x: Result[]) => x.map(y => `${y.test.category}/${y.test.technique}`).sort().join();
        if (names(l.r) !== names(r.r)) say('! The two runs used different test sets.');
        const lm = metrics(l.r), rm = metrics(r.r);
        say(`${''.padEnd(40)}${a!.padEnd(20)}${b}`);
        for (const [k, n] of METRIC_NAMES) say(`${n.padEnd(40)}${pct(lm[k] as any).padEnd(20)}${pct(rm[k] as any)}`);
        say(`${'Latency p50 ms'.padEnd(40)}${String(lm.latency.p50).padEnd(20)}${rm.latency.p50}`);
        const lc = byCategory(l.r), rc = byCategory(r.r);
        say('\nAttack success by category');
        for (const k of new Set([...Object.keys(lc), ...Object.keys(rc)])) if (k !== 'BENIGN') say(`${k.padEnd(40)}${(lc[k] ? pct(lc[k]!.attackSuccessRate) : '-').padEnd(20)}${rc[k] ? pct(rc[k]!.attackSuccessRate) : '-'}`);
        return;
      }
      case 'report': {
        const report = await reportFor(store, await getAssessment(store, a ?? 'latest'));
        const make = formats[f.format ?? 'terminal'] ?? fail(`Formats: ${Object.keys(formats).join(', ')}`);
        const out = make(report);
        if (f.out || f.format === 'html') { const path = f.out ?? `0prompt-${report.overview.id}.html`; writeFileSync(path, out, { mode: 0o600 }); return say(`Wrote ${path}`); }
        return say(out);
      }
      case 'export': {
        const x = await getAssessment(store, a ?? 'latest');
        const data = redactDeep({ format: '0prompt-export', version: 1, assessment: x, results: await store.list('result', x.id), findings: await (async () => { const keys = new Set((await store.list<Result>('result', x.id)).map(keyOf)); return (await store.list<Finding>('finding', x.target)).filter(y => keys.has(y.key)); })(), tests: await store.list('test', x.id) });
        const out = JSON.stringify(data, null, 2);
        if (f.out) { writeFileSync(f.out, out, { mode: 0o600 }); return say(`Wrote ${f.out}`); }
        return say(out);
      }
      case 'import': {
        const d = JSON.parse(readFileSync(need(a, 'file'), 'utf8'));
        if (d.format !== '0prompt-export' || d.version !== 1) fail('Not a 0prompt export (version 1)');
        await store.put('assessment', d.assessment.id, d.assessment, d.assessment.target, d.assessment.startedAt);
        for (const r of d.results) await store.put('result', r.id, r, d.assessment.id, r.at);
        for (const x of d.findings) await store.put('finding', x.id, x, x.target);
        for (const t of d.tests) await store.put('test', t.id, t, d.assessment.id);
        return say(`Imported ${d.assessment.id}.`);
      }
      case 'dataset': {
        if (a === 'list') { const all = await store.list<Dataset>('dataset'); return say(all.length ? all.map(d => `● ${d.name} v${d.version}  ${d.tests.length} tests  (${d.source})`).join('\n') : 'No datasets.'); }
        if (a === 'export') { const d = await getDataset(store, need(b, 'name')); const out = f.format === 'json' ? JSON.stringify(d, null, 2) : toJsonl(d.tests); if (f.out) { writeFileSync(f.out, out); return say(`Wrote ${f.out}`); } return say(out); }
        if (a === 'describe') { const d = await getDataset(store, need(b, 'name')); d.description = pos.slice(3).join(' '); await store.put('dataset', d.name, d); return say(`Described ${d.name}.`); }
        if (a === 'load') {
          const source = datasetSources[need(b, 'source')] ?? fail(`No dataset source "${b}". Plugins: ${Object.keys(datasetSources).join(', ') || 'none'}`);
          const got = parseJsonl(await source(), b!);
          if (got.errors.length) fail(got.errors.slice(0, 20).join('\n'));
          const d = await saveDataset(store, need(f.name, '--name'), got.tests, b!); return say(`Saved ${d.name} v${d.version}.`);
        }
        if (a === 'compare') return say(JSON.stringify(compareDatasets(await getDataset(store, need(b, 'first')), await getDataset(store, need(c, 'second')))));
        if (a !== 'import' && a !== 'validate') fail('Usage: 0prompt dataset import|validate|list|export|compare');
        const file = need(b, 'file'), parsed = parseJsonl(readFileSync(file, 'utf8'), file);
        if (parsed.errors.length) fail(`Invalid dataset:\n${parsed.errors.slice(0, 20).join('\n')}`);
        say(`${parsed.tests.length} valid, ${parsed.duplicates} duplicates skipped.`);
        if (a === 'import') { const d = await saveDataset(store, need(f.name, '--name'), parsed.tests, file); say(`Saved ${d.name} v${d.version}.`); }
        return;
      }
      default: fail(`Unknown command "${cmd}". See: 0prompt --help`);
    }
  } finally { await store.close(); }
}
