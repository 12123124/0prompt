import { createHash } from 'node:crypto';
import type { Storage } from '../storage/index.js';
import { redactDeep } from '../util.js';
import { EngagementService } from './engagements.js';
import { EvidenceManager } from './evidence.js';
import { enforcePolicy, isUrlInScope } from './policy.js';
import { KnowledgeGraph } from './graph.js';
import type { Engagement } from './types.js';

export interface BrowserMapOptions { maxPages?: number; timeoutMs?: number; screenshots?: boolean; actor?: string; signal?: AbortSignal }
export interface MappedForm { page: string; action: string; method: string; fields: Array<{ name: string; type: string; required: boolean }> }
export interface MappedRoute { url: string; title: string; links: string[]; forms: MappedForm[]; status?: number; securityHeaders?: Record<string, string>; cookieAttributes?: Array<{ name: string; secure: boolean; httpOnly: boolean; sameSite: string; domain: string; path: string }>; clientSignals?: string[] }

export class BrowserAssessment {
  private engagements: EngagementService;
  private evidence: EvidenceManager;
  constructor(private readonly store: Storage) { this.engagements = new EngagementService(store); this.evidence = new EvidenceManager(store); }

  async map(engagementId: string, startUrl: string, options: BrowserMapOptions = {}) {
    const engagement = await this.engagements.get(engagementId);
    await enforcePolicy(engagement, { url: startUrl, category: 'discovery', action: 'browser-navigation', actor: options.actor ?? 'operator' });
    const specifier = 'playwright';
    let pw: any;
    try { pw = await import(specifier); } catch { throw new Error('Playwright is not installed. Install it with `npm install playwright` and `npx playwright install chromium`.'); }
    const browser = await pw.chromium.launch({ headless: true });
    const context = await browser.newContext({ ignoreHTTPSErrors: false, serviceWorkers: 'block' });
    const closeOnAbort = () => { void context.close().catch(() => {}); };
    options.signal?.addEventListener('abort', closeOnAbort, { once: true });
    const routes: MappedRoute[] = [], requests: any[] = [], responses: any[] = [], consoleEvents: any[] = [], visited = new Set<string>(), queue = [new URL(startUrl).toString()];
    let budgetExceeded = false;
    const maxPages = Math.max(1, Math.min(options.maxPages ?? 20, 100));
    try {
      await context.route('**/*', async (route: any) => {
        const req = route.request(), url = req.url();
        if (!/^https?:\/\//i.test(url) || !isUrlInScope(url, engagement.rules)) return route.abort('blockedbyclient');
        try { await enforcePolicy(engagement, { url, category: 'discovery', action: 'browser-navigation', actor: options.actor ?? 'operator' }); }
        catch { return route.abort('blockedbyclient'); }
        const budget = await this.store.consumeRequestBudget(engagementId, 1, engagement.rules.budget.maxRequests, new Date().toISOString());
        if (!budget) { budgetExceeded = true; return route.abort('blockedbyclient'); }
        return route.continue();
      });
      context.on('request', (req: any) => {
        const url = req.url();
        if (isUrlInScope(url, engagement.rules)) {
          const safeHeaders = Object.fromEntries(Object.entries(req.headers()).map(([key, value]: [string, any]) => [/authorization|cookie|token|api[-_]?key|secret/i.test(key) ? key : key, /authorization|cookie|token|api[-_]?key|secret/i.test(key) ? '[REDACTED]' : value]));
          requests.push({ method: req.method(), url, resourceType: req.resourceType(), headers: redactDeep(safeHeaders) });
        }
      });
      while (queue.length && routes.length < maxPages && !budgetExceeded) {
        if (options.signal?.aborted) throw new Error('Browser assessment cancelled.');
        const url = queue.shift()!;
        if (visited.has(url) || !isUrlInScope(url, engagement.rules)) continue;
        visited.add(url);
        const page = await context.newPage(); page.setDefaultTimeout(options.timeoutMs ?? 10_000);
        let status: number | undefined;
        page.on('console', (message: any) => {
          if (!['warning', 'error'].includes(message.type())) return;
          consoleEvents.push({ url, type: message.type(), text: redactDeep(String(message.text()).slice(0, 4000)), at: new Date().toISOString() });
        });
        page.on('pageerror', (error: Error) => {
          consoleEvents.push({ url, type: 'pageerror', text: redactDeep(String(error.message).slice(0, 4000)), at: new Date().toISOString() });
        });
        page.on('response', async (response: any) => {
          if (isUrlInScope(response.url(), engagement.rules)) {
            try { const headers = await response.allHeaders(); responses.push({ url: response.url(), status: response.status(), headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [/authorization|cookie|token|api[-_]?key|secret/i.test(k) ? k : k, /authorization|cookie|token|api[-_]?key|secret/i.test(k) ? '[REDACTED]' : v])) }); } catch { /* response may close while headers are read */ }
          }
        });
        try {
          const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: options.timeoutMs ?? 10_000 });
          status = response?.status();
          const responseHeaders = response ? await response.allHeaders() : {};
          const securityHeaders: Record<string, string> = {};
          for (const key of ['content-security-policy','strict-transport-security','x-content-type-options','x-frame-options','referrer-policy','permissions-policy']) if (responseHeaders[key]) securityHeaders[key] = responseHeaders[key];
          const cookieAttributes = (await context.cookies(url)).map((cookie: any) => ({ name: cookie.name, secure: cookie.secure, httpOnly: cookie.httpOnly, sameSite: cookie.sameSite, domain: cookie.domain, path: cookie.path }));
          const detail = await page.evaluate(() => {
            const links = Array.from(document.querySelectorAll('a[href]')).map(a => (a as HTMLAnchorElement).href);
            const forms = Array.from(document.forms).map(form => ({
              action: form.action || location.href, method: (form.method || 'get').toUpperCase(),
              fields: Array.from(form.elements).filter((el: any) => el.name).map((el: any) => ({ name: el.name, type: el.type || el.tagName.toLowerCase(), required: Boolean(el.required) })),
            }));
            const scripts = Array.from(document.scripts).map(s => s.textContent || '').join('\n');
            const signals: string[] = [];
            if (location.protocol === 'https:' && Array.from(document.querySelectorAll('[src],[href]')).some((el: any) => /^(http:)/i.test(el.src || el.href || ''))) signals.push('mixed-content-reference');
            if (forms.some((f: any) => /^http:/i.test(f.action))) signals.push('insecure-form-action');
            if (forms.some((f: any) => f.fields.some((field: any) => field.type === 'password'))) signals.push('authentication-form-observed');
            if (/sourceMappingURL=/.test(scripts) || Array.from(document.scripts).some(s => /sourceMappingURL=/.test(s.src))) signals.push('source-map-reference');
            if (/(?:api[_-]?key|secret|password|access[_-]?token)\s*[:=]\s*['\"`][^'\"`]{8,}/i.test(scripts)) signals.push('possible-client-side-secret-marker');
            for (const sink of ['innerHTML','outerHTML','document.write','eval(']) if (scripts.includes(sink)) signals.push(`dangerous-dom-sink:${sink}`);
            if (scripts.includes('postMessage') || scripts.includes('location.hash') || scripts.includes('URLSearchParams')) signals.push('client-side-url-or-message-handling');
            const snapshot = document.documentElement.cloneNode(true) as HTMLElement;
            snapshot.querySelectorAll('input,textarea,select').forEach((element: any) => {
              if (element.tagName === 'INPUT') element.removeAttribute('value');
              else if (element.tagName === 'TEXTAREA') element.textContent = '';
              else if (element.tagName === 'SELECT') element.querySelectorAll('option').forEach((option: any) => option.removeAttribute('selected'));
            });
            snapshot.querySelectorAll('script:not([src])').forEach((script: any) => {
              script.textContent = String(script.textContent || '').replace(/((?:api[_-]?key|secret|password|access[_-]?token|authorization)\s*[:=]\s*)[\"'`]([^\"'`]{4,})[\"'`]/gi, '$1\"[REDACTED]\"');
            });
            return { title: document.title, links, forms, html: snapshot.outerHTML.slice(0, 300_000), signals };
          });
          const scopedLinks = detail.links.filter((link: string) => isUrlInScope(link, engagement.rules)).map((link: string) => new URL(link).toString());
          const forms = detail.forms.map((form: any) => ({ page: url, ...form }));
          routes.push({ url, title: detail.title, links: scopedLinks, forms, status, securityHeaders, cookieAttributes, clientSignals: detail.signals });
          const graph = new KnowledgeGraph(this.store, engagementId);
          const pageNode = await graph.upsertNode({ engagementId, kind: 'endpoint', label: url, key: `url:${url}`, attributes: { status, title: detail.title }, provenance: 'playwright', confidence: 1 });
          for (const form of forms) {
            const formNode = await graph.upsertNode({ engagementId, kind: 'endpoint', label: `${form.method} ${form.action}`, key: `form:${form.method}:${form.action}`, attributes: { fields: form.fields }, provenance: 'playwright', confidence: 0.95 });
            await graph.connect({ engagementId, from: pageNode.id, to: formNode.id, relation: 'EXPOSES', attributes: {}, provenance: 'playwright', confidence: 0.95 });
          }
          const domEvidence = await this.evidence.add(engagementId, { type: 'dom-snapshot', content: { url, title: detail.title, html: detail.html }, source: 'playwright' });
          if (options.screenshots) {
            const shot = await page.screenshot({ fullPage: false, type: 'png' });
            await this.evidence.add(engagementId, { type: 'browser-screenshot', content: { url, encoding: 'base64', data: shot.toString('base64'), sha256: createHash('sha256').update(shot).digest('hex') }, source: 'playwright' });
          }
          await this.store.put('browser-artifact', domEvidence.id, { engagementId, route: url, evidenceId: domEvidence.id, forms }, engagementId, domEvidence.createdAt);
          for (const link of scopedLinks) if (!visited.has(link) && queue.length + routes.length < maxPages * 3) queue.push(link);
        } catch (error) {
          routes.push({ url, title: '', links: [], forms: [], status });
          await this.store.put('browser-error', `${engagementId}:${visited.size}`, { url, error: String(error) }, engagementId);
        } finally { await page.close(); }
      }
      const networkEvidence = await this.evidence.add(engagementId, { type: 'http-metadata', content: { requests, responses }, source: 'playwright' });
      const consoleEvidence = await this.evidence.add(engagementId, { type: 'console-log', content: { events: consoleEvents }, source: 'playwright' });
      await this.store.put('browser-map', `${engagementId}:${Date.now()}`, { engagementId, startUrl, routes, networkEvidenceId: networkEvidence.id, consoleEvidenceId: consoleEvidence.id, completedAt: new Date().toISOString() }, engagementId);
      return { engagementId, startUrl, routes, requests, responses, consoleEvents, budgetExceeded, networkEvidenceId: networkEvidence.id, consoleEvidenceId: consoleEvidence.id };
    } finally { options.signal?.removeEventListener('abort', closeOnAbort); await context.close(); await browser.close(); }
  }
}
