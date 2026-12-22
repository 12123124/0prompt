/**
 * Hot-reloadable Claude Code-style Skills System (.zeroprompt/skills/).
 * Loads modular Markdown/YAML playbooks on demand so specialist agents gain
 * domain-specific testing procedures without bloating base system prompts.
 */
import { existsSync, readdirSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { join, basename } from 'node:path';
import { parseFrontmatter } from './opplan.js';
import type { SpecialistRole } from './types.js';

export interface Skill {
  name: string;
  version: string;
  description: string;
  triggers: string[];
  agents: SpecialistRole[];
  owasp: string[];
  atlas: string[];
  path: string;
  body: string;
  loadedAt: string;
}

export function parseSkill(filePath: string): Skill {
  const raw = readFileSync(filePath, 'utf8');
  const { meta, body } = parseFrontmatter(raw);
  const toArr = (v: unknown): string[] => Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : [];
  const name = String(meta.name ?? basename(filePath, '.md'));
  return {
    name,
    version: String(meta.version ?? '1.0'),
    description: String(meta.description ?? '').trim(),
    triggers: toArr(meta.triggers),
    agents: toArr(meta.agents) as SpecialistRole[],
    owasp: toArr(meta.owasp),
    atlas: toArr(meta.atlas),
    path: filePath,
    body,
    loadedAt: new Date().toISOString(),
  };
}

export class SkillRegistry {
  private skills = new Map<string, Skill>();
  private watcher?: FSWatcher;

  constructor(public readonly dir = join(process.cwd(), '.zeroprompt', 'skills')) {
    this.reload();
  }

  reload(): number {
    this.skills.clear();
    if (!existsSync(this.dir)) return 0;
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.md') && !file.endsWith('.yaml') && !file.endsWith('.yml')) continue;
      try {
        const s = parseSkill(join(this.dir, file));
        this.skills.set(s.name, s);
      } catch {
        // Skip malformed skill files; validate() reports them explicitly.
      }
    }
    return this.skills.size;
  }

  startWatching(onReload?: (count: number) => void): void {
    if (!existsSync(this.dir) || this.watcher) return;
    this.watcher = watch(this.dir, () => {
      const n = this.reload();
      onReload?.(n);
    });
  }

  stopWatching(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  list(): Skill[] { return [...this.skills.values()].sort((a, b) => a.name.localeCompare(b.name)); }
  get(name: string): Skill | undefined { return this.skills.get(name); }

  /** On-demand selection matching specialist role and/or keyword triggers. */
  selectFor(opts: { role?: SpecialistRole; query?: string; names?: string[] }): Skill[] {
    const q = opts.query?.toLowerCase() ?? '';
    return this.list().filter(s => {
      if (opts.names?.length && opts.names.includes(s.name)) return true;
      if (opts.role && s.agents.length && s.agents.includes(opts.role)) return true;
      if (q && s.triggers.some(t => q.includes(t.toLowerCase()))) return true;
      return false;
    });
  }

  validate(): { ok: string[]; errors: { file: string; error: string }[] } {
    const ok: string[] = [];
    const errors: { file: string; error: string }[] = [];
    if (!existsSync(this.dir)) return { ok, errors };
    for (const file of readdirSync(this.dir)) {
      if (!file.endsWith('.md')) continue;
      const p = join(this.dir, file);
      try {
        const s = parseSkill(p);
        if (!s.name) throw new Error('missing name');
        if (!s.description) throw new Error('missing description');
        if (!s.body.trim()) throw new Error('empty skill body');
        ok.push(s.name);
      } catch (e: any) {
        errors.push({ file, error: e.message });
      }
    }
    return { ok, errors };
  }

  formatPromptContext(skills: Skill[]): string {
    if (!skills.length) return '';
    return skills.map(s => `### Skill: ${s.name} (v${s.version})\n${s.body}`).join('\n\n');
  }
}
