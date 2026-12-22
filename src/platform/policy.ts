import { isIP } from 'node:net';
import type { Engagement, RulesOfEngagement } from './types.js';

export interface PolicyRequest {
  url?: string;
  category: string;
  action: string;
  active?: boolean;
  authenticated?: boolean;
  sideEffect?: boolean;
  approvalId?: string;
  actor?: string;
}

function hostMatches(host: string, rule: string): boolean {
  const normalized = rule.trim().toLowerCase().replace(/^\*\./, '');
  if (!normalized) return false;
  if (normalized.includes('/')) {
    const [network, bitsText] = normalized.split('/');
    if (isIP(network!) !== 4 || isIP(host) !== 4) return false;
    const bits = Number(bitsText);
    if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
    const toInt = (ip: string) => ip.split('.').reduce((n, part) => ((n << 8) | Number(part)) >>> 0, 0);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (toInt(host) & mask) === (toInt(network!) & mask);
  }
  if (host === normalized) return true;
  return !isIP(normalized) && host.endsWith(`.${normalized}`);
}

function parseTarget(target: string): { host: string; origin?: string; pathname?: string } {
  try {
    const u = new URL(target.includes('://') ? target : `https://${target}`);
    if (u.username || u.password) throw new Error('Credentials embedded in target URLs are not allowed.');
    return { host: u.hostname.toLowerCase(), origin: u.origin.toLowerCase(), pathname: u.pathname };
  } catch (error) {
    if (error instanceof Error && error.message.includes('Credentials')) throw error;
    throw new Error(`Invalid target in Rules of Engagement: ${target}`);
  }
}

export function validateRules(rules: RulesOfEngagement): string[] {
  const errors: string[] = [];
  if (rules.version !== 1) errors.push('Unsupported Rules of Engagement version.');
  if (!['read-only', 'active'].includes(rules.mode)) errors.push('Mode must be read-only or active.');
  if (!rules.authorizedTargets.length && !rules.allowedDomains.length && !rules.allowedUrls.length && !rules.allowedIpRanges.length) errors.push('At least one authorized target is required.');
  for (const [key, value] of Object.entries(rules.budget)) if (!Number.isFinite(value) || value <= 0) errors.push(`Budget ${key} must be positive.`);
  if (!rules.allowedCategories.length) errors.push('At least one assessment category must be allowed.');
  if (rules.dataHandling.maxEvidenceBytes < 1024) errors.push('Maximum evidence size must be at least 1024 bytes.');
  if (rules.testingWindow?.startsAt && Number.isNaN(Date.parse(rules.testingWindow.startsAt))) errors.push('Invalid testing-window start.');
  if (rules.testingWindow?.endsAt && Number.isNaN(Date.parse(rules.testingWindow.endsAt))) errors.push('Invalid testing-window end.');
  if (rules.testingWindow?.startsAt && rules.testingWindow?.endsAt && Date.parse(rules.testingWindow.startsAt) >= Date.parse(rules.testingWindow.endsAt)) errors.push('Testing-window start must precede end.');
  for (const t of [...rules.authorizedTargets, ...rules.allowedDomains, ...rules.allowedUrls, ...rules.excludedAssets]) {
    try { parseTarget(t); } catch (e) { errors.push((e as Error).message); }
  }
  return errors;
}

export function isUrlInScope(url: string, rules: RulesOfEngagement): boolean {
  let parsed: ReturnType<typeof parseTarget>;
  try { parsed = parseTarget(url); } catch { return false; }
  const allowed = [...rules.authorizedTargets, ...rules.allowedDomains, ...rules.allowedUrls, ...rules.allowedIpRanges];
  const matches = allowed.some(rule => {
    try {
      const r = parseTarget(rule);
      if (!hostMatches(parsed.host, rule.includes('/') && !rule.includes('://') ? rule : r.host)) return false;
      if (rule.includes('://')) {
        const expected = new URL(rule);
        if (expected.origin.toLowerCase() !== parsed.origin) return false;
        if (expected.pathname !== '/' && parsed.pathname !== expected.pathname && !parsed.pathname?.startsWith(expected.pathname.endsWith('/') ? expected.pathname : `${expected.pathname}/`)) return false;
      }
      return true;
    } catch { return false; }
  });
  if (!matches) return false;
  return !rules.excludedAssets.some(rule => {
    try {
      const ex = parseTarget(rule);
      if (rule.includes('://')) {
        const u = new URL(rule);
        return parsed.origin === u.origin.toLowerCase() && (parsed.pathname === u.pathname || parsed.pathname?.startsWith(u.pathname.endsWith('/') ? u.pathname : `${u.pathname}/`));
      }
      return hostMatches(parsed.host, rule.includes('/') ? rule : ex.host);
    } catch { return false; }
  });
}

export async function enforcePolicy(
  engagement: Engagement,
  request: PolicyRequest,
  approval?: { id: string; status: string; action: string; decidedBy?: string; requestedBy: string },
): Promise<void> {
  const errors = validateRules(engagement.rules);
  if (errors.length) throw new Error(`Rules of Engagement invalid: ${errors.join('; ')}`);
  if (engagement.status !== 'running') throw new Error(`Engagement is ${engagement.status}; operations require a running engagement.`);
  if (request.url && !isUrlInScope(request.url, engagement.rules)) throw new Error(`Scope blocked: ${request.url} is not explicitly authorized.`);
  if (!engagement.rules.allowedCategories.includes(request.category)) throw new Error(`Policy blocked category "${request.category}".`);
  if (engagement.rules.prohibitedActions.includes(request.action)) throw new Error(`Policy prohibits action "${request.action}".`);
  if (request.authenticated && !engagement.rules.authentication.allowAuthenticated) throw new Error('Authenticated operations are prohibited by the Rules of Engagement.');
  if (request.active && engagement.rules.mode !== 'active') throw new Error('Active assessment is disabled; use an approved active Rules of Engagement profile.');
  if (request.sideEffect || request.active || engagement.rules.approvalRequired.includes(request.action)) {
    if (!request.approvalId || !approval || approval.id !== request.approvalId || approval.status !== 'approved' || approval.action !== request.action) {
      throw new Error(`Human approval is required for "${request.action}".`);
    }
    if (request.actor && approval.decidedBy === request.actor) throw new Error('An actor cannot approve its own restricted operation.');
  }
  const nowMs = Date.now();
  const accumulated = engagement.runtime?.accumulatedSeconds ?? 0;
  const activeSeconds = engagement.runtime?.runningSince ? Math.max(0, (nowMs - Date.parse(engagement.runtime.runningSince)) / 1000) : 0;
  if (accumulated + activeSeconds > engagement.rules.budget.maxDurationSeconds) throw new Error('Engagement maximum execution duration exceeded.');
  if (engagement.rules.testingWindow?.startsAt && nowMs < Date.parse(engagement.rules.testingWindow.startsAt)) throw new Error('Outside the authorized testing window.');
  if (engagement.rules.testingWindow?.endsAt && nowMs > Date.parse(engagement.rules.testingWindow.endsAt)) throw new Error('Outside the authorized testing window.');
}

export function defaultRules(targets: string[] = []): RulesOfEngagement {
  return {
    version: 1, mode: 'read-only', authorizedTargets: [...targets], allowedDomains: [], allowedIpRanges: [], allowedUrls: [], excludedAssets: [],
    allowedCategories: ['discovery', 'passive', 'static-analysis', 'verification'],
    prohibitedActions: ['denial-of-service', 'credential-stuffing', 'data-exfiltration', 'persistence', 'destructive-write'],
    budget: { maxRequests: 500, maxConcurrency: 2, maxDurationSeconds: 1800, maxModelTokens: 100000, maxCostUsd: 10 },
    authentication: { allowAuthenticated: false, secretRefsOnly: true },
    dataHandling: { redactSecrets: true, storeResponseBodies: false, maxEvidenceBytes: 2_000_000 },
    approvalRequired: ['active-scan', 'authenticated-write', 'sensitive-data-access', 'scope-expansion'],
    emergencyStopConditions: ['operator-request', 'budget-exceeded', 'scope-violation'],
  };
}
