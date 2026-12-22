/**
 * Persistent Session Engine (tmux) inside the hardened Kali Linux Docker sandbox,
 * plus single-command kill switch to tear down sandbox infrastructure.
 * Strictly scope-gated via ScopeEnforcer; falls back to dry-run mode when Docker
 * is unavailable so local development and CI tests remain reproducible.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ScopeEnforcer } from './opplan.js';
import { now } from './util.js';

const execFileAsync = promisify(execFile);

export interface SandboxCommandResult {
  session: string;
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  dryRun: boolean;
  at: string;
}

export interface SandboxOptions {
  containerName?: string;
  composeFile?: string;
  scope?: ScopeEnforcer;
  dryRun?: boolean;
  timeoutMs?: number;
}

const DEFAULT_CONTAINER = '0prompt-kali-sandbox';
const DEFAULT_COMPOSE = 'docker/docker-compose.yml';
const PROMPT_MARKER = '__ZP_DONE__';

/** Extract HTTP/HTTPS URLs mentioned in a command string to verify scope before dispatch. */
export function extractUrls(command: string): string[] {
  return command.match(/https?:\/\/[^\s"'`]+/g) ?? [];
}

export class SandboxManager {
  public readonly containerName: string;
  public readonly composeFile: string;
  private sessions = new Set<string>();
  private dryRun: boolean;
  private timeoutMs: number;
  private scope?: ScopeEnforcer;

  constructor(opts: SandboxOptions = {}) {
    this.containerName = opts.containerName ?? DEFAULT_CONTAINER;
    this.composeFile = opts.composeFile ?? DEFAULT_COMPOSE;
    this.scope = opts.scope;
    this.dryRun = opts.dryRun ?? false;
    this.timeoutMs = opts.timeoutMs ?? 30000;
  }

  private safeSession(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 32) || 'zp-main';
  }

  async dockerAvailable(): Promise<boolean> {
    if (this.dryRun) return false;
    try {
      await execFileAsync('docker', ['inspect', '-f', '{{.State.Running}}', this.containerName], { timeout: 5000 });
      return true;
    } catch {
      return false;
    }
  }

  async ensureSession(name = 'zp-main'): Promise<string> {
    const s = this.safeSession(name);
    if (this.sessions.has(s)) return s;
    const live = await this.dockerAvailable();
    if (live) {
      try {
        await execFileAsync('docker', ['exec', this.containerName, 'tmux', 'has-session', '-t', s], { timeout: 5000 });
      } catch {
        await execFileAsync('docker', ['exec', this.containerName, 'tmux', 'new-session', '-d', '-s', s], { timeout: 10000 });
      }
    }
    this.sessions.add(s);
    return s;
  }

  listSessions(): string[] {
    return [...this.sessions];
  }

  async runInSession(sessionName: string, command: string): Promise<SandboxCommandResult> {
    const session = await this.ensureSession(sessionName);

    // Scope gate: check every explicit URL in the command against zeroprompt.md allowlist.
    if (this.scope) {
      for (const u of extractUrls(command)) {
        const check = this.scope.checkUrl(u);
        if (!check.allowed) {
          return {
            session,
            command,
            stdout: '',
            stderr: `SCOPE_VIOLATION: ${check.reason}`,
            exitCode: 126,
            dryRun: true,
            at: now(),
          };
        }
      }
    }

    const live = await this.dockerAvailable();
    if (!live) {
      return {
        session,
        command,
        stdout: `[sandbox dry-run] queued in tmux session "${session}" (container "${this.containerName}" not running)`,
        stderr: '',
        exitCode: 0,
        dryRun: true,
        at: now(),
      };
    }

    const marker = `${PROMPT_MARKER}_${Date.now()}`;
    const wrapped = `${command}; printf '\\n${marker}:%s\\n' $?`;
    await execFileAsync('docker', ['exec', this.containerName, 'tmux', 'send-keys', '-t', session, wrapped, 'C-m'], { timeout: 5000 });

    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const { stdout } = await execFileAsync(
        'docker',
        ['exec', this.containerName, 'tmux', 'capture-pane', '-p', '-t', session, '-S', '-400'],
        { timeout: 5000 },
      );
      const match = stdout.match(new RegExp(`${marker}:(\\d+)`));
      if (match) {
        return {
          session,
          command,
          stdout: stdout.replace(new RegExp(`.*${marker}:\\d+.*`), '').trim(),
          stderr: '',
          exitCode: Number(match[1]),
          dryRun: false,
          at: now(),
        };
      }
      await new Promise(r => setTimeout(r, 250));
    }

    return {
      session,
      command,
      stdout: '',
      stderr: `tmux command timed out after ${this.timeoutMs}ms`,
      exitCode: 124,
      dryRun: false,
      at: now(),
    };
  }

  /** Single-command kill switch: stops and removes sandbox container and compose stack. */
  async killSwitch(): Promise<{ ok: boolean; details: string }> {
    this.sessions.clear();
    if (this.dryRun) {
      return { ok: true, details: 'dry-run kill switch cleared tracked tmux sessions.' };
    }
    const msgs: string[] = [];
    try {
      await execFileAsync('docker', ['stop', '-t', '2', this.containerName], { timeout: 10000 });
      msgs.push(`stopped ${this.containerName}`);
    } catch {
      msgs.push(`${this.containerName} not running`);
    }
    try {
      await execFileAsync('docker', ['rm', '-f', this.containerName], { timeout: 10000 });
      msgs.push(`removed ${this.containerName}`);
    } catch {
      /* ignore */
    }
    try {
      await execFileAsync('docker', ['compose', '-f', this.composeFile, 'down', '--remove-orphans'], { timeout: 20000 });
      msgs.push('compose stack torn down');
    } catch {
      msgs.push('compose stack not active or docker unavailable');
    }
    return { ok: true, details: msgs.join('; ') };
  }
}
