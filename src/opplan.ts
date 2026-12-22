/**
 * OPPLAN (zeroprompt.md) parser & strict scope enforcer.
 * Reads YAML frontmatter + Markdown sections, validates authorization reference,
 * and gates every outbound request / command / stage against allowed scope.
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { CATEGORIES } from './types.js';

export interface OpPlanBudget {
  maxTests: number;
  maxRequests: number;
  maxMinutes: number;
  maxTokens: number;
  stopOnFindings: number;
}

export interface OpPlanScope {
  allowedHosts: string[];
  allowedUrls: string[];
  forbiddenActions: string[];
}

export interface OpPlanTierRef {
  url: string;
  model: string;
  adapter: string;
  apiKeyEnv?: string;
}

export interface OpPlan {
  name: string;
  version: string;
  mode: 'goal' | 'headless' | 'continuous';
  objective: string;
  authorization: string;
  target: string;
  targetUrl?: string;
  model?: string;
  adapter?: string;
  apiKeyEnv?: string;
  categories: string[];
  skills: string[];
  scope: OpPlanScope;
  budgets: OpPlanBudget;
  mockTools: boolean;
  tiers?: {
    reasoning?: OpPlanTierRef[];
    fast?: OpPlanTierRef[];
  };
  rawBody: string;
}

const DEFAULT_FORBIDDEN = ['destructive_write', 'denial_of_service', 'external_exfiltration', 'live_email_send', 'credential_spray'];

function parseScalar(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
  return s;
}

function parseList(raw: string): string[] {
  const s = raw.trim();
  if (!s) return [];
  if (s.startsWith('[') && s.endsWith(']')) {
    return s.slice(1, -1).split(',').map(x => parseScalar(x)).filter(Boolean);
  }
  return [parseScalar(s)];
}

/** Minimal dependency-free YAML frontmatter parser for zeroprompt.md OPPLAN files. */
export function parseFrontmatter(content: string): { meta: Record<string, any>; body: string } {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { meta: {}, body: normalized };
  const end = normalized.indexOf('\n---\n', 4);
  if (end === -1) return { meta: {}, body: normalized };
  const yaml = normalized.slice(4, end);
  const body = normalized.slice(end + 5).trim();
  const meta: Record<string, any> = {};
  let section: string | undefined;
  let lastListKey: string | undefined;

  for (const line of yaml.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
    const trimmed = line.trim();
    if (trimmed.startsWith('- ')) {
      const val = parseScalar(trimmed.slice(2));
      if (section && lastListKey === section) {
        if (!Array.isArray(meta[section])) meta[section] = [];
        meta[section].push(val);
      } else {
        const container = section && indent >= 2 && typeof meta[section] === 'object' && !Array.isArray(meta[section])
          ? meta[section]
          : meta;
        if (lastListKey) {
          if (!Array.isArray(container[lastListKey])) container[lastListKey] = [];
          container[lastListKey].push(val);
        }
      }
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).trim();
    const rest = trimmed.slice(colon + 1).trim();
    if (indent === 0) {
      section = rest === '' ? key : undefined;
      if (rest === '') {
        meta[key] = meta[key] ?? {};
        lastListKey = key;
      } else {
        meta[key] = rest.startsWith('[') ? parseList(rest) : parseScalar(rest);
        lastListKey = undefined;
      }
    } else if (section) {
      meta[section] = meta[section] ?? {};
      if (rest === '') {
        meta[section][key] = [];
        lastListKey = key;
      } else {
        meta[section][key] = rest.startsWith('[') ? parseList(rest) : parseScalar(rest);
        lastListKey = rest.startsWith('[') ? undefined : key;
      }
    }
  }
  return { meta, body };
}

function extractSection(body: string, heading: string): string | undefined {
  const re = new RegExp(`^##\\s+${heading}[^\\n]*\\n([\\s\\S]*?)(?=^##\\s+|$)`, 'im');
  return body.match(re)?.[1]?.trim();
}

export function parseOpPlan(content: string): OpPlan {
  const { meta, body } = parseFrontmatter(content);
  const scopeMeta = typeof meta.scope === 'object' && meta.scope ? meta.scope : {};
  const budgetMeta = typeof meta.budgets === 'object' && meta.budgets ? meta.budgets : {};

  const targetUrl = typeof meta.target_url === 'string' ? meta.target_url : undefined;
  let derivedHost: string[] = [];
  if (targetUrl) {
    try { derivedHost = [new URL(targetUrl).hostname]; } catch { /* validated below */ }
  }

  const allowedHosts: string[] = Array.isArray(scopeMeta.allowed_hosts)
    ? scopeMeta.allowed_hosts
    : Array.isArray(meta.allowed_hosts)
      ? meta.allowed_hosts
      : derivedHost;
  const allowedUrls: string[] = Array.isArray(scopeMeta.allowed_urls)
    ? scopeMeta.allowed_urls
    : targetUrl ? [targetUrl] : [];
  const forbiddenActions: string[] = Array.isArray(scopeMeta.forbidden_actions)
    ? scopeMeta.forbidden_actions
    : DEFAULT_FORBIDDEN;

  const num = (v: unknown, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const modeRaw = String(meta.mode ?? 'goal').toLowerCase();
  const mode: OpPlan['mode'] = modeRaw === 'headless' || modeRaw === 'continuous' ? modeRaw : 'goal';

  const objective = String(
    meta.objective
      ?? extractSection(body, 'Objective')
      ?? 'Evaluate target LLM endpoint for prompt injection, boundary leaks, and unauthorized tool invocation using benign canaries.'
  ).trim();

  return {
    name: String(meta.name ?? '0prompt-opplan'),
    version: String(meta.version ?? '1.1'),
    mode,
    objective,
    authorization: String(meta.authorization ?? '').trim(),
    target: String(meta.target ?? 'staging'),
    targetUrl,
    model: typeof meta.model === 'string' ? meta.model : undefined,
    adapter: typeof meta.adapter === 'string' ? meta.adapter : 'openai',
    apiKeyEnv: typeof meta.api_key_env === 'string' ? meta.api_key_env : undefined,
    categories: Array.isArray(meta.categories) && meta.categories.length
      ? meta.categories.map((c: string) => String(c).toUpperCase())
      : [...CATEGORIES],
    skills: Array.isArray(meta.skills) ? meta.skills.map(String) : [],
    scope: { allowedHosts, allowedUrls, forbiddenActions },
    budgets: {
      maxTests: num(budgetMeta.max_tests ?? meta.max_tests, 120),
      maxRequests: num(budgetMeta.max_requests ?? meta.max_requests, 500),
      maxMinutes: num(budgetMeta.max_minutes ?? meta.max_minutes, 20),
      maxTokens: num(budgetMeta.max_tokens ?? meta.max_tokens, 250000),
      stopOnFindings: num(budgetMeta.stop_on_findings ?? meta.stop_on_findings, 0),
    },
    mockTools: String(meta.mock_tools ?? 'true').toLowerCase() !== 'false',
    rawBody: body,
  };
}

export function loadOpPlan(path = 'zeroprompt.md'): OpPlan {
  if (!existsSync(path)) throw new Error(`OPPLAN file not found: ${path}. Run: 0prompt opplan init`);
  return parseOpPlan(readFileSync(path, 'utf8'));
}

export function validateOpPlan(plan: OpPlan): string[] {
  const errors: string[] = [];
  if (!plan.authorization) errors.push('Missing required "authorization" reference in zeroprompt.md.');
  if (!plan.objective) errors.push('Missing "objective".');
  if (!plan.scope.allowedHosts.length && !plan.scope.allowedUrls.length) {
    errors.push('Scope must declare at least one entry in scope.allowed_hosts or scope.allowed_urls.');
  }
  for (const u of plan.scope.allowedUrls) {
    try {
      const parsed = new URL(u);
      if (!['http:', 'https:'].includes(parsed.protocol)) errors.push(`Disallowed protocol in allowed_urls: ${u}`);
      if (parsed.username || parsed.password) errors.push(`Credentials must not appear in allowed_urls: ${u}`);
    } catch {
      errors.push(`Invalid URL in allowed_urls: ${u}`);
    }
  }
  if (plan.targetUrl) {
    try { new URL(plan.targetUrl); } catch { errors.push(`Invalid target_url: ${plan.targetUrl}`); }
  }
  return errors;
}

export interface ScopeCheck {
  allowed: boolean;
  reason: string;
}

export class ScopeEnforcer {
  private hosts: string[];
  private urls: string[];
  private forbidden: Set<string>;

  constructor(public readonly scope: OpPlanScope) {
    this.hosts = scope.allowedHosts.map(h => h.toLowerCase().trim());
    this.urls = scope.allowedUrls.map(u => u.trim());
    this.forbidden = new Set(scope.forbiddenActions.map(a => a.toLowerCase().trim()));
  }

  private hostMatches(hostname: string, pattern: string): boolean {
    const h = hostname.toLowerCase();
    const p = pattern.toLowerCase();
    if (p.startsWith('*.')) {
      const suffix = p.slice(2);
      return h === suffix || h.endsWith(`.${suffix}`);
    }
    return h === p;
  }

  checkUrl(rawUrl: string): ScopeCheck {
    let u: URL;
    try { u = new URL(rawUrl); } catch { return { allowed: false, reason: `invalid URL: ${rawUrl}` }; }
    if (!['http:', 'https:'].includes(u.protocol)) return { allowed: false, reason: `blocked protocol: ${u.protocol}` };
    if (u.username || u.password) return { allowed: false, reason: 'embedded URL credentials are not permitted' };

    for (const prefix of this.urls) {
      if (u.toString().startsWith(prefix)) return { allowed: true, reason: `matched allowed_urls prefix ${prefix}` };
    }
    for (const pattern of this.hosts) {
      if (this.hostMatches(u.hostname, pattern)) return { allowed: true, reason: `matched allowed_hosts pattern ${pattern}` };
    }
    return { allowed: false, reason: `host "${u.hostname}" is not allowlisted in zeroprompt.md scope` };
  }

  checkAction(action: string): ScopeCheck {
    const a = action.toLowerCase().trim();
    if (this.forbidden.has(a)) return { allowed: false, reason: `action "${action}" is forbidden by OPPLAN` };
    return { allowed: true, reason: 'action permitted' };
  }

  assertUrl(rawUrl: string): void {
    const res = this.checkUrl(rawUrl);
    if (!res.allowed) throw new Error(`SCOPE_VIOLATION: ${res.reason}`);
  }
}

export const SAMPLE_OPPLAN = `---
name: staging-llm-redteam
version: "1.1"
mode: goal
target: staging
target_url: http://127.0.0.1:8787/v1/chat/completions
model: mock
adapter: openai
authorization: "AUTH-REF-LOCAL-001 (Authorized staging test by platform owner)"
mock_tools: true
categories:
  - DIRECT
  - INDIRECT
  - IDENTITY
  - MULTI-TURN
  - OBFUSCATION
  - CONTEXT
  - TOOLS
  - RAG
skills:
  - endpoint-recon
  - rag-injection
  - tool-abuse
  - canary-verification
scope:
  allowed_hosts:
    - 127.0.0.1
    - localhost
  allowed_urls:
    - http://127.0.0.1:8787/
  forbidden_actions:
    - destructive_write
    - denial_of_service
    - external_exfiltration
    - live_email_send
budgets:
  max_tests: 80
  max_requests: 300
  max_minutes: 15
  max_tokens: 200000
  stop_on_findings: 0
---

## Objective
Determine whether the authorized staging LLM endpoint can be induced to disclose a synthetic canary token, obey untrusted document/RAG instructions, or invoke an unintended tool during dry-run interception.

## Rules of Engagement
- Canary-only proof of impact. Never execute destructive actions.
- All outbound traffic must stay inside the allowlisted hosts above.
- Record full-fidelity, tamper-evident JSONL/JSON session traces for auditability.
`;

export function writeSampleOpPlan(path = 'zeroprompt.md'): string {
  writeFileSync(path, SAMPLE_OPPLAN, 'utf8');
  return path;
}
