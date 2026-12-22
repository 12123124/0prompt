import { spawn } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Storage } from '../storage/index.js';
import { id, now, redact } from '../util.js';
import { EngagementService } from './engagements.js';
import { enforcePolicy } from './policy.js';
import { publishEvent } from './events.js';
import type { Engagement } from './types.js';

export type AdapterName = 'playwright' | 'nuclei' | 'nmap' | 'semgrep' | 'gitleaks' | 'trivy' | 'zap' | 'git';
export interface AdapterCapability { name: AdapterName; description: string; binary?: string; active: boolean; network: boolean }
export interface AdapterRunInput {
  engagementId: string;
  target?: string;
  path?: string;
  approvalId?: string;
  actor?: string;
  timeoutMs?: number;
  args?: Record<string, unknown>;
  signal?: AbortSignal;
}
export interface AdapterRunResult { id: string; adapter: AdapterName; status: 'completed' | 'failed' | 'cancelled'; exitCode: number | null; stdout: string; stderr: string; durationMs: number; at: string }

const capabilities: AdapterCapability[] = [
  { name: 'playwright', description: 'Browser mapping and reproducible browser verification.', active: false, network: true },
  { name: 'nuclei', description: 'Template-based checks against explicitly scoped web targets.', binary: 'nuclei', active: true, network: true },
  { name: 'nmap', description: 'Bounded service discovery against authorized hosts.', binary: 'nmap', active: true, network: true },
  { name: 'semgrep', description: 'Static analysis of a selected local repository.', binary: 'semgrep', active: false, network: false },
  { name: 'gitleaks', description: 'Redacted secret discovery in a selected local repository.', binary: 'gitleaks', active: false, network: false },
  { name: 'trivy', description: 'Filesystem dependency and configuration analysis.', binary: 'trivy', active: false, network: false },
  { name: 'zap', description: 'OWASP ZAP baseline web assessment.', binary: 'zap-baseline.py', active: true, network: true },
  { name: 'git', description: 'Read-only repository metadata and diff inspection.', binary: 'git', active: false, network: false },
];

function boundedText(s: string, max = 1_000_000) { return redact(s.slice(0, max)); }
function collectProcess(command: string, args: string[], opts: { cwd?: string; timeoutMs: number; signal?: AbortSignal }): Promise<{ code: number | null; stdout: string; stderr: string; cancelled: boolean }> {
  return new Promise((resolvePromise, reject) => {
    if (opts.signal?.aborted) return resolvePromise({ code: null, stdout: '', stderr: 'Cancelled before start.', cancelled: true });
    const child = spawn(command, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true });
    let stdout = '', stderr = '', done = false, cancelled = false;
    const finish = (result: { code: number | null; stdout: string; stderr: string; cancelled: boolean }) => { if (done) return; done = true; clearTimeout(timer); opts.signal?.removeEventListener('abort', abort); resolvePromise(result); };
    const append = (which: 'stdout' | 'stderr', chunk: Buffer) => {
      if (which === 'stdout') stdout = (stdout + chunk.toString('utf8')).slice(-1_000_000);
      else stderr = (stderr + chunk.toString('utf8')).slice(-1_000_000);
    };
    child.stdout.on('data', b => append('stdout', b)); child.stderr.on('data', b => append('stderr', b));
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish({ code: null, stdout: boundedText(stdout), stderr: `${boundedText(stderr)}\nTimed out after ${opts.timeoutMs} ms.`, cancelled: false }); }, opts.timeoutMs);
    const abort = () => { cancelled = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 1500).unref(); };
    opts.signal?.addEventListener('abort', abort, { once: true });
    child.on('error', error => finish({ code: null, stdout: boundedText(stdout), stderr: `${boundedText(stderr)}\n${error.message}`, cancelled }));
    child.on('close', code => finish({ code, stdout: boundedText(stdout), stderr: boundedText(stderr), cancelled }));
  });
}

async function safeDirectory(path_: string) {
  const resolved = await realpath(resolve(path_));
  const info = await stat(resolved);
  if (!info.isDirectory()) throw new Error(`Adapter path is not a directory: ${resolved}`);
  return resolved;
}

export class AdapterRegistry {
  private engagements: EngagementService;
  constructor(private readonly store: Storage) { this.engagements = new EngagementService(store); }
  list() { return capabilities; }
  show(name: string) { const c = capabilities.find(x => x.name === name); if (!c) throw new Error(`Unknown adapter "${name}".`); return c; }

  async health(name?: string) {
    const selected = name ? [this.show(name)] : capabilities;
    const out = [];
    for (const cap of selected) {
      if (!cap.binary) { out.push({ name: cap.name, available: cap.name === 'playwright' ? await this.playwrightAvailable() : false, reason: 'Runtime-managed adapter' }); continue; }
      const result = await collectProcess(cap.binary, ['--version'], { timeoutMs: 4000 });
      out.push({ name: cap.name, available: result.code === 0, version: (result.stdout || result.stderr).trim().split('\n')[0], reason: result.code === 0 ? undefined : result.stderr.trim() || 'Not installed or failed.' });
    }
    return out;
  }

  private async playwrightAvailable() {
    try { const specifier = 'playwright'; await import(specifier); return true; } catch { return false; }
  }

  private command(name: AdapterName, input: AdapterRunInput, cwd?: string) {
    const target = input.target;
    switch (name) {
      case 'git': return { command: 'git', args: ['-C', cwd!, 'status', '--short', '--branch'] };
      case 'semgrep': return { command: 'semgrep', args: ['scan', '--json', '--metrics', 'off', '--quiet', cwd!] };
      case 'gitleaks': return { command: 'gitleaks', args: ['dir', '--source', cwd!, '--report-format', 'json', '--no-banner', '--redact'] };
      case 'trivy': return { command: 'trivy', args: ['fs', '--format', 'json', '--scanners', 'vuln,misconfig,secret', '--skip-dirs', '.git', cwd!] };
      case 'nuclei': return { command: 'nuclei', args: ['-u', target!, '-jsonl', '-silent', '-rate-limit', '2', '-concurrency', '1', '-timeout', '5', '-retries', '0'] };
      case 'nmap': {
        const u = new URL(target!.includes('://') ? target! : `https://${target}`);
        return { command: 'nmap', args: ['-sV', '-Pn', '-T2', '--top-ports', '100', '-oX', '-', u.hostname] };
      }
      case 'zap': return { command: 'zap-baseline.py', args: ['-t', target!, '-m', '1', '-T', '60', '-J', 'zap-report.json'] };
      case 'playwright': throw new Error('Use `0prompt browser map` for the Playwright adapter.');
    }
  }

  async run(name: AdapterName, input: AdapterRunInput): Promise<AdapterRunResult> {
    const cap = this.show(name);
    const engagement = await this.engagements.get(input.engagementId);
    const started = Date.now(), runId = id('adr');
    let cwd: string | undefined;
    if (['git', 'semgrep', 'gitleaks', 'trivy'].includes(name)) cwd = await safeDirectory(input.path ?? '.');
    const active = cap.active;
    const action = name === 'nmap' || name === 'nuclei' || name === 'zap' ? 'active-scan' : `${name}-assessment`;
    const category = name === 'git' ? 'discovery' : name === 'semgrep' || name === 'gitleaks' || name === 'trivy' ? 'static-analysis' : 'active';
    let approval: any;
    if (input.approvalId) approval = await this.store.get('approval', input.approvalId);
    await enforcePolicy(engagement, { url: input.target, category: category === 'active' ? 'active' : category, action, active, approvalId: input.approvalId, actor: input.actor ?? 'operator' }, approval);
    await publishEvent(this.store, { engagementId: engagement.id, type: 'adapter.execution.started', actor: input.actor ?? 'operator', entityId: runId, idempotencyKey: `adapter.started:${runId}`, payload: { adapter: name, target: input.target, path: cwd } });
    const built = this.command(name, input, cwd);
    const accumulated = engagement.runtime?.accumulatedSeconds ?? 0;
    const activeSeconds = engagement.runtime?.runningSince ? Math.max(0, (Date.now() - Date.parse(engagement.runtime.runningSince)) / 1000) : 0;
    const remainingMs = Math.floor((engagement.rules.budget.maxDurationSeconds - accumulated - activeSeconds) * 1000);
    if (remainingMs <= 0) throw new Error('Engagement maximum execution duration exceeded.');
    const timeoutMs = Math.max(1000, Math.min(input.timeoutMs ?? 60_000, 300_000, remainingMs));
    const result = await collectProcess(built.command, built.args, { cwd, timeoutMs, signal: input.signal });
    const saved: AdapterRunResult = { id: runId, adapter: name, status: result.cancelled ? 'cancelled' : result.code === 0 ? 'completed' : 'failed', exitCode: result.code, stdout: result.stdout, stderr: result.stderr, durationMs: Date.now() - started, at: now() };
    await this.store.put('adapter-execution', runId, { ...saved, engagementId: engagement.id, target: input.target, path: cwd }, engagement.id, saved.at);
    await publishEvent(this.store, { engagementId: engagement.id, type: result.code === 0 ? 'adapter.execution.completed' : 'adapter.execution.failed', actor: input.actor ?? 'operator', entityId: runId, idempotencyKey: `adapter.finished:${runId}`, payload: { adapter: name, status: saved.status, exitCode: result.code, durationMs: saved.durationMs } });
    return saved;
  }
}
