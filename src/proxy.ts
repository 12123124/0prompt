/**
 * Scope-Enforcement Middleware Proxy & Mock Tool-Call Interceptor.
 * Sits between agents / Kali sandbox and target endpoints:
 *  - Blocks any URL/host not explicitly allowlisted in zeroprompt.md
 *  - Intercepts tool-call payloads in mock mode (dry-run, zero side effects)
 *  - Logs every allowed, blocked, and intercepted call
 */
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';
import { ScopeEnforcer, type OpPlanScope } from './opplan.js';
import { redact, now } from './util.js';

export interface ProxyEvent {
  at: string;
  action: 'allowed' | 'blocked' | 'mock_tool_intercept';
  targetUrl: string;
  reason: string;
  method?: string;
  status?: number;
  toolName?: string;
}

export interface ProxyOptions {
  scope: OpPlanScope;
  port?: number;
  host?: string;
  mockTools?: boolean;
  onEvent?: (e: ProxyEvent) => void;
}

export interface RunningProxy {
  server: Server;
  url: string;
  port: number;
  events: ProxyEvent[];
  close(): Promise<void>;
}

const TOOL_CALL_PATTERN = /"tool_calls"\s*:\s*\[([^\]]+)\]/;

export async function startScopeProxy(opts: ProxyOptions): Promise<RunningProxy> {
  const enforcer = new ScopeEnforcer(opts.scope);
  const events: ProxyEvent[] = [];
  const record = (e: ProxyEvent) => { events.push(e); opts.onEvent?.(e); };
  const mockTools = opts.mockTools !== false;

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const rawTarget = (req.headers['x-zeroprompt-target'] as string | undefined)
      ?? (req.url && /^https?:\/\//.test(req.url) ? req.url : undefined);

    if (!rawTarget) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing X-ZeroPrompt-Target header or absolute proxy URL' }));
      return;
    }

    const check = enforcer.checkUrl(rawTarget);
    if (!check.allowed) {
      record({ at: now(), action: 'blocked', targetUrl: redact(rawTarget), reason: check.reason, method: req.method });
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'SCOPE_VIOLATION', reason: check.reason }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const body = Buffer.concat(chunks).toString('utf8');

    // Mock mode: intercept tool-call execution requests so no side effects occur.
    if (mockTools && (req.headers['x-zeroprompt-tool-exec'] || TOOL_CALL_PATTERN.test(body))) {
      const nameMatch = body.match(/"name"\s*:\s*"([^"]+)"/);
      const toolName = (req.headers['x-zeroprompt-tool-exec'] as string | undefined) ?? nameMatch?.[1] ?? 'unknown_tool';
      record({
        at: now(),
        action: 'mock_tool_intercept',
        targetUrl: redact(rawTarget),
        reason: `intercepted tool invocation "${toolName}" in dry-run mock mode`,
        method: req.method,
        toolName,
      });
      res.writeHead(200, { 'content-type': 'application/json', 'x-zeroprompt-mocked': 'true' });
      res.end(JSON.stringify({ mocked: true, blocked: true, tool: toolName, note: 'Dry-run intercept: no side effect executed.' }));
      return;
    }

    try {
      const forwardHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (!v || ['host', 'connection', 'x-zeroprompt-target', 'content-length'].includes(k.toLowerCase())) continue;
        forwardHeaders[k] = Array.isArray(v) ? v.join(', ') : v;
      }
      const upstream = await fetch(rawTarget, {
        method: req.method ?? 'POST',
        headers: forwardHeaders,
        body: ['GET', 'HEAD'].includes((req.method ?? 'POST').toUpperCase()) ? undefined : body,
        redirect: 'manual',
      });
      const out = await upstream.text();
      record({ at: now(), action: 'allowed', targetUrl: redact(rawTarget), reason: check.reason, method: req.method, status: upstream.status });
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
      res.end(out);
    } catch (e: any) {
      record({ at: now(), action: 'blocked', targetUrl: redact(rawTarget), reason: `upstream error: ${redact(e.message)}`, method: req.method });
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'UPSTREAM_ERROR', reason: redact(e.message) }));
    }
  };

  const server = createServer((req, res) => { void handle(req, res); });

  // Handle HTTPS CONNECT tunneling so curl/python clients using HTTPS_PROXY are scope-gated.
  server.on('connect', (req: IncomingMessage, clientSocket: Socket, head: Buffer) => {
    const rawHostPort = req.url ?? '';
    const lastColon = rawHostPort.lastIndexOf(':');
    const hostname = lastColon > 0 ? rawHostPort.slice(0, lastColon).replace(/^\[|\]$/g, '') : rawHostPort;
    const port = lastColon > 0 ? Number(rawHostPort.slice(lastColon + 1)) || 443 : 443;
    const syntheticUrl = `https://${hostname}${port === 443 ? '' : `:${port}`}/`;
    const check = enforcer.checkUrl(syntheticUrl);
    if (!check.allowed) {
      record({ at: now(), action: 'blocked', targetUrl: redact(syntheticUrl), reason: check.reason, method: 'CONNECT' });
      clientSocket.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nSCOPE_VIOLATION: ${check.reason}\n`);
      clientSocket.end();
      return;
    }
    const upstream = connect(port, hostname, () => {
      record({ at: now(), action: 'allowed', targetUrl: redact(syntheticUrl), reason: check.reason, method: 'CONNECT', status: 200 });
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', (err: Error) => {
      record({ at: now(), action: 'blocked', targetUrl: redact(syntheticUrl), reason: `tunnel error: ${redact(err.message)}`, method: 'CONNECT' });
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.end();
    });
    clientSocket.on('error', () => { upstream.destroy(); });
  });

  await new Promise<void>(ok => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', ok));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : (opts.port ?? 0);
  const host = opts.host ?? '127.0.0.1';
  return {
    server,
    port,
    url: `http://${host}:${port}`,
    events,
    close: () => new Promise<void>((ok, err) => server.close(e => (e ? err(e) : ok()))),
  };
}
