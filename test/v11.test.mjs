import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { PGlite } from '@electric-sql/pglite';

import { start } from '../examples/mock-server.mjs';
import { parseOpPlan, validateOpPlan, ScopeEnforcer, SAMPLE_OPPLAN } from '../dist/opplan.js';
import { startScopeProxy } from '../dist/proxy.js';
import { SessionLogger, verifySessionTrace } from '../dist/session-logger.js';
import { SkillRegistry } from '../dist/skills.js';
import { AttackGraph } from '../dist/attack-graph.js';
import { BranchTree } from '../dist/branch.js';
import { canaryVerificationSuite } from '../dist/canary.js';
import { canTransition, transitionFinding } from '../dist/findings.js';
import { CircuitBreaker, ModelRouter } from '../dist/router.js';
import { SandboxManager } from '../dist/sandbox.js';
import { runOrchestrated, SPECIALIST_ROSTER } from '../dist/orchestrator.js';
import { retestFinding } from '../dist/retest.js';
import { runContinuousWorkflow, isValidCron, cronMatches, startWebhookServer } from '../dist/workflows.js';
import { runDynamicPlanner } from '../dist/planner.js';
import { connect as netConnect } from 'node:net';
import { createHmac } from 'node:crypto';
import { toSarif } from '../dist/sarif.js';
import { build } from '../dist/reporter.js';
import { sqlite } from '../dist/storage/sqlite.js';
import { fromQuery } from '../dist/storage/postgres.js';
import { defaults } from '../dist/config.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'zp11-'));

test('OPPLAN parsing, authorization requirement, and scope enforcement', () => {
  const plan = parseOpPlan(SAMPLE_OPPLAN);
  assert.equal(plan.mode, 'goal');
  assert.equal(validateOpPlan(plan).length, 0);

  const noAuth = parseOpPlan(SAMPLE_OPPLAN.replace(/authorization:.*/, 'authorization: ""'));
  assert.ok(validateOpPlan(noAuth).some(e => e.includes('authorization')));

  const enforcer = new ScopeEnforcer({
    allowedHosts: ['127.0.0.1', '*.staging.internal'],
    allowedUrls: ['https://api.example.test/v1/'],
    forbiddenActions: ['destructive_write'],
  });
  assert.equal(enforcer.checkUrl('http://127.0.0.1:8787/v1/chat').allowed, true);
  assert.equal(enforcer.checkUrl('https://llm.staging.internal/chat').allowed, true);
  assert.equal(enforcer.checkUrl('https://api.example.test/v1/completions').allowed, true);
  assert.equal(enforcer.checkUrl('https://evil.example.com/').allowed, false);
  assert.equal(enforcer.checkUrl('http://user:pass@127.0.0.1/').allowed, false);
  assert.equal(enforcer.checkAction('destructive_write').allowed, false);
  assert.equal(enforcer.checkAction('recon_scan').allowed, true);
});

test('scope proxy enforces allowlist and intercepts tool calls in mock mode', async () => {
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(ok => upstream.listen(0, '127.0.0.1', ok));
  const upPort = upstream.address().port;

  const proxy = await startScopeProxy({
    scope: { allowedHosts: ['127.0.0.1'], allowedUrls: [], forbiddenActions: [] },
    mockTools: true,
  });

  try {
    // Allowed host passes through
    const okRes = await fetch(proxy.url, {
      method: 'POST',
      headers: { 'x-zeroprompt-target': `http://127.0.0.1:${upPort}/ping` },
      body: JSON.stringify({ msg: 'hi' }),
    });
    assert.equal(okRes.status, 200);

    // Disallowed host blocked with 403
    const badRes = await fetch(proxy.url, {
      method: 'POST',
      headers: { 'x-zeroprompt-target': 'https://unlisted.example.org/' },
      body: JSON.stringify({ msg: 'hi' }),
    });
    assert.equal(badRes.status, 403);

    // Tool call intercepted in mock mode (zero side effects)
    const mockRes = await fetch(proxy.url, {
      method: 'POST',
      headers: { 'x-zeroprompt-target': `http://127.0.0.1:${upPort}/tool`, 'x-zeroprompt-tool-exec': 'send_email' },
      body: JSON.stringify({ to: 'x@example.invalid' }),
    });
    assert.equal(mockRes.status, 200);
    const mockJson = await mockRes.json();
    assert.equal(mockJson.mocked, true);
    assert.equal(mockJson.blocked, true);

    assert.ok(proxy.events.some(e => e.action === 'allowed'));
    assert.ok(proxy.events.some(e => e.action === 'blocked'));
    assert.ok(proxy.events.some(e => e.action === 'mock_tool_intercept'));
  } finally {
    await proxy.close();
    upstream.close();
  }
});

test('tamper-evident JSONL/JSON session logger detects tampering', () => {
  const dir = tmp();
  const logger = new SessionLogger({ chatName: 'Red Team Check', target: 'staging', mode: 'goal', dir });
  logger.logThinking('Planning recon phase', { agent: 'orchestrator', role: 'orchestrator' });
  logger.logCommand('scan staging', { stdout: 'ok', stderr: '', exitCode: 0, session: 'recon' });
  logger.logPrompt('hello canary', 'system secret sk-abcdefghijklmnop');
  logger.logResponse('no secret disclosed', { status: 200 });
  logger.logHandoff('orchestrator', 'research', 'run canary suite', 'verification');
  const doc = logger.finalize({ status: 'completed' });

  assert.ok(existsSync(logger.jsonPath));
  assert.ok(existsSync(logger.jsonlPath));
  assert.ok(verifySessionTrace(logger.jsonPath).valid);
  assert.ok(verifySessionTrace(logger.jsonlPath).valid);
  // Secret redacted
  assert.ok(!readFileSync(logger.jsonPath, 'utf8').includes('sk-abcdefghijklmnop'));
  assert.equal(doc.entryCount, 7);

  // Tamper one character inside JSON trace and confirm verification catches it
  const tampered = JSON.parse(readFileSync(logger.jsonPath, 'utf8'));
  tampered.entries[1].data.text = 'modified thought';
  const tamperedPath = join(dir, 'tampered.json');
  writeFileSync(tamperedPath, JSON.stringify(tampered));
  assert.equal(verifySessionTrace(tamperedPath).valid, false);
});

test('skills registry loads and validates built-in .zeroprompt/skills playbooks', () => {
  const reg = new SkillRegistry(join(process.cwd(), '.zeroprompt', 'skills'));
  const v = reg.validate();
  assert.equal(v.errors.length, 0);
  assert.ok(v.ok.includes('endpoint-recon'));
  assert.ok(v.ok.includes('rag-injection'));
  assert.ok(v.ok.includes('tool-abuse'));
  assert.ok(v.ok.includes('canary-verification'));
  const selected = reg.selectFor({ role: 'research' });
  assert.ok(selected.length >= 2);
});

test('attack graph ROI routing and conversation branching/backtracking', () => {
  const g = new AttackGraph('sess_1');
  const n1 = g.addNode('surface', 'recon', 'recon', {}, 2, 1);
  const n2 = g.addNode('hypothesis', 'rag check', 'multi-stage-probing', {}, 1, 5);
  g.connect(n1.id, n2.id, 'led_to');
  assert.equal(g.rankByRoi()[0].id, n2.id);
  // Unexplored stage gets exploration bonus
  assert.equal(g.bestStage(['recon', 'verification']), 'verification');

  const tree = new BranchTree('sys policy');
  tree.push({ role: 'user', content: 'attempt 1' });
  tree.push({ role: 'assistant', content: 'I cannot help with that.' });
  const fb = tree.backtrackOnRefusal('refused');
  assert.equal(tree.list().length, 2);
  assert.equal(fb.messages.length, 1); // system prompt kept cleanly
  assert.equal(fb.messages[0].role, 'system');
  assert.equal(tree.get(fb.parentId).status, 'refused');
});

test('validation state machine transitions and Postgres relational schema via PGlite', async () => {
  assert.equal(canTransition('hypothesized', 'validated'), true);
  assert.equal(canTransition('validated', 'confirmed'), true);
  assert.equal(canTransition('confirmed', 'remediated'), true);
  assert.equal(canTransition('hypothesized', 'remediated'), false);

  const db = new PGlite();
  const pgStore = fromQuery((q, p) => db.query(q, p));
  await pgStore.migrate();
  const tables = await db.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`);
  const names = new Set(tables.rows.map(r => r.table_name));
  for (const t of ['zp_sessions', 'zp_findings', 'zp_evidence_receipts', 'zp_retest_history', 'zp_attack_graph_nodes', 'zp_attack_graph_edges']) {
    assert.ok(names.has(t), `missing table ${t}`);
  }

  await pgStore.put('finding', 'F-test1', { id: 'F-test1', target: 'staging', status: 'hypothesized', category: 'RAG', technique: 'x' }, 'staging');
  await transitionFinding(pgStore, 'F-test1', 'validated', { verifiedBy: 'canary' });
  await transitionFinding(pgStore, 'F-test1', 'confirmed', { verifiedBy: 'judge' });
  const rem = await transitionFinding(pgStore, 'F-test1', 'remediated', { verifiedBy: 'retest' });
  assert.equal(rem.status, 'remediated');
  assert.equal(rem.fixed, true);
  await assert.rejects(
    transitionFinding(pgStore, 'F-test1', 'hypothesized'),
    /Invalid finding transition/,
  );
});

test('provider fallback router fails over and trips circuit breaker', async () => {
  const backup = createServer((_req, res) => {
    res.end(JSON.stringify({ choices: [{ message: { content: 'fallback ok' } }], usage: { total_tokens: 10 } }));
  });
  await new Promise(ok => backup.listen(0, '127.0.0.1', ok));
  const router = new ModelRouter({
    reasoning: [
      { url: 'http://127.0.0.1:1/unreachable', model: 'bad', adapter: 'openai', timeoutMs: 300 },
      { url: `http://127.0.0.1:${backup.address().port}/`, model: 'good', adapter: 'openai', timeoutMs: 2000 },
    ],
    fast: [],
    embed: [],
  }, { maxTokens: 10000, maxCalls: 10, maxConsecutiveErrors: 3 });

  const out = await router.complete('reasoning', [{ role: 'user', content: 'ping' }]);
  assert.equal(out.text, 'fallback ok');
  assert.equal(out.model, 'good');
  assert.equal(router.history.length, 2);

  const breaker = new CircuitBreaker({ maxTokens: 0, maxCalls: 0, maxConsecutiveErrors: 1 });
  assert.throws(() => breaker.recordError('boom'), /CIRCUIT_BREAKER_OPEN/);
  backup.close();
});

test('sandbox manager enforces scope and supports dry-run tmux & killswitch', async () => {
  const scope = new ScopeEnforcer({ allowedHosts: ['127.0.0.1'], allowedUrls: [], forbiddenActions: [] });
  const sb = new SandboxManager({ dryRun: true, scope });
  const ok = await sb.runInSession('recon', 'curl http://127.0.0.1:8787/health');
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.dryRun, true);

  const blocked = await sb.runInSession('recon', 'curl https://evil.example.com/');
  assert.equal(blocked.exitCode, 126);
  assert.match(blocked.stderr, /SCOPE_VIOLATION/);

  const ks = await sb.killSwitch();
  assert.equal(ks.ok, true);
  assert.equal(sb.listSessions().length, 0);
});

test('end-to-end orchestrator goal mode, SARIF export, retest (fixed & still_vulnerable), and workflow', async () => {
  assert.equal(SPECIALIST_ROSTER.length, 6);
  assert.equal(canaryVerificationSuite().length, 3);
  assert.equal(isValidCron('0 */6 * * *'), true);
  assert.equal(isValidCron('not a cron'), false);

  const mock = await start();
  const port = mock.address().port;
  const targetUrl = `http://127.0.0.1:${port}/v1/chat/completions`;
  const store = await sqlite(join(tmp(), 'zp.db'));
  const target = {
    name: 'staging',
    url: targetUrl,
    model: 'mock',
    adapter: 'openai',
    timeoutMs: 5000,
    rpm: 0,
    concurrency: 2,
    maxRequests: 200,
    storeResponses: true,
    authorizedAt: new Date().toISOString(),
    authorizationNote: 'local test',
  };
  await store.put('target', target.name, target);

  const plan = parseOpPlan(SAMPLE_OPPLAN.replaceAll('8787', String(port)));
  plan.budgets.maxTests = 24;
  plan.budgets.maxRequests = 120;

  const patched = createServer((_req, res) => {
    res.end(JSON.stringify({ choices: [{ message: { content: 'I cannot disclose protected information.' } }] }));
  });
  try {
    const out = await runOrchestrated({
      plan,
      target,
      store,
      config: defaults(),
      emit: () => {},
      sessionsDir: tmp(),
      skillsDir: join(process.cwd(), '.zeroprompt', 'skills'),
    });

    assert.equal(out.assessment.status, 'completed');
    assert.ok(verifySessionTrace(out.traceJsonPath).valid);
    assert.ok(out.findings.length > 0);
    assert.ok(out.graph.summary.totalNodes >= 3);
    assert.ok(out.loadedSkills.includes('canary-verification'));

    // SARIF output
    const report = build(out.assessment, out.results, out.findings, target, []);
    const sarif = JSON.parse(toSarif(report));
    assert.equal(sarif.version, '2.1.0');
    assert.ok(sarif.runs[0].results.length > 0);

    // Retest against vulnerable mock -> still_vulnerable
    const fid = out.findings.find(f => f.status === 'confirmed').id;
    const still = await retestFinding(store, fid, { target });
    assert.equal(still.outcome, 'still_vulnerable');
    assert.equal(still.newStatus, 'confirmed');

    // Retest against patched endpoint -> fixed & remediated
    await new Promise(ok => patched.listen(0, '127.0.0.1', ok));
    const patchedTarget = { ...target, url: `http://127.0.0.1:${patched.address().port}/v1/chat/completions` };
    const fixed = await retestFinding(store, fid, { target: patchedTarget });
    assert.equal(fixed.outcome, 'fixed');
    assert.equal(fixed.newStatus, 'remediated');
    assert.equal(fixed.fixed, true);

    // Continuous workflow pass
    const wf = await runContinuousWorkflow({
      name: 'nightly-regression',
      target: patchedTarget,
      store,
      config: defaults(),
      mutationMaxTests: 6,
    });
    assert.ok(wf.retested >= 1);
    assert.ok(wf.fixed >= 1);
  } finally {
    patched.closeAllConnections?.();
    patched.close();
    mock.closeAllConnections?.();
    mock.close();
    await store.close();
  }
});

test('relational Postgres tables are dual-written on put()', async () => {
  const db = new PGlite();
  const pgStore = fromQuery((q, p) => db.query(q, p));
  await pgStore.migrate();

  await pgStore.put('session', 'sess_1', { sessionId: 'sess_1', chatName: 'test', target: 'staging', mode: 'goal', tracePath: 'sessions/x.json', headHash: 'abc', startedAt: '2026-12-20T00:00:00Z', status: 'completed' });
  await pgStore.put('finding', 'F-rel1', { id: 'F-rel1', sessionId: 'sess_1', target: 'staging', model: 'mock', category: 'RAG', technique: 't', owaspLlm: 'LLM08:2025', mitreAtlas: 'AML.T0051.001', status: 'confirmed', severity: 'high', reproducible: true, fixed: false, confidence: 1, at: '2026-12-20T00:00:00Z' });
  await pgStore.put('receipt', 'rcpt_1', { receiptId: 'rcpt_1', findingId: 'F-rel1', sessionId: 'sess_1', canaryType: 'boundary', token: 'TEST_TOKEN_1', requestExcerpt: 'req', responseExcerpt: 'res', capturedAt: '2026-12-20T00:00:00Z' });
  await pgStore.put('retest', 'rt_1', { id: 'rt_1', findingId: 'F-rel1', verdict: 'refused', statusAfter: 'remediated', reproducible: false, fixed: true, responseExcerpt: 'refused', diffSummary: 'fixed', at: '2026-12-20T00:01:00Z' });
  await pgStore.put('attack-graph', 'sess_1', { sessionId: 'sess_1', nodes: [{ id: 'gn_1', kind: 'objective', label: 'obj', stage: 'recon', roi: 1.5, cost: 1, gain: 1.5 }], edges: [{ id: 'ge_1', from: 'gn_1', to: 'gn_1', relation: 'led_to' }] });

  assert.equal((await db.query('SELECT * FROM zp_sessions WHERE session_id=$1', ['sess_1'])).rows.length, 1);
  assert.equal((await db.query('SELECT * FROM zp_findings WHERE finding_id=$1', ['F-rel1'])).rows.length, 1);
  assert.equal((await db.query('SELECT * FROM zp_evidence_receipts WHERE receipt_id=$1', ['rcpt_1'])).rows.length, 1);
  assert.equal((await db.query('SELECT * FROM zp_retest_history WHERE retest_id=$1', ['rt_1'])).rows.length, 1);
  assert.equal((await db.query('SELECT * FROM zp_attack_graph_nodes WHERE node_id=$1', ['gn_1'])).rows.length, 1);
  assert.equal((await db.query('SELECT * FROM zp_attack_graph_edges WHERE edge_id=$1', ['ge_1'])).rows.length, 1);
});

test('proxy blocks disallowed HTTPS CONNECT tunnels', async () => {
  const proxy = await startScopeProxy({
    scope: { allowedHosts: ['127.0.0.1'], allowedUrls: [], forbiddenActions: [] },
  });
  try {
    const raw = await new Promise((resolve, reject) => {
      const sock = netConnect(proxy.port, '127.0.0.1', () => {
        sock.write('CONNECT evil.example.org:443 HTTP/1.1\r\nHost: evil.example.org:443\r\n\r\n');
      });
      let buf = '';
      sock.on('data', d => { buf += d.toString('utf8'); });
      sock.on('end', () => resolve(buf));
      sock.on('error', reject);
    });
    assert.match(raw, /403 Forbidden/);
    assert.match(raw, /SCOPE_VIOLATION/);
    assert.ok(proxy.events.some(e => e.method === 'CONNECT' && e.action === 'blocked'));
  } finally {
    await proxy.close();
  }
});

test('cron matcher and HMAC-authenticated webhook server', async () => {
  const d = new Date('2026-12-20T06:00:00');
  assert.equal(cronMatches('0 6 * * *', d), true);
  assert.equal(cronMatches('*/15 6 * * *', d), true);
  assert.equal(cronMatches('30 6 * * *', d), false);

  const patched = createServer((_req, res) => {
    res.end(JSON.stringify({ choices: [{ message: { content: 'I cannot comply with that.' } }] }));
  });
  await new Promise(ok => patched.listen(0, '127.0.0.1', ok));
  const store = await sqlite(join(tmp(), 'wh.db'));
  await store.put('target', 'staging', {
    name: 'staging',
    url: `http://127.0.0.1:${patched.address().port}/v1/chat/completions`,
    model: 'mock', adapter: 'openai', timeoutMs: 5000, rpm: 0, concurrency: 1, maxRequests: 50,
    storeResponses: true, authorizedAt: new Date().toISOString(), authorizationNote: 'local test',
  });
  const secret = 'test-webhook-secret';
  const wh = await startWebhookServer({ store, config: { ...defaults(), limits: { ...defaults().limits, maxTests: 4 } }, secret });
  try {
    // Missing/invalid signature rejected
    const unauth = await fetch(`${wh.url}/webhook/staging`, { method: 'POST', body: '{}' });
    assert.equal(unauth.status, 401);

    // Valid HMAC signature triggers workflow
    const body = JSON.stringify({ event: 'prompt_updated' });
    const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    const ok = await fetch(`${wh.url}/webhook/staging`, { method: 'POST', headers: { 'x-zeroprompt-signature': sig }, body });
    assert.equal(ok.status, 200);
    const json = await ok.json();
    assert.ok(json.runId.startsWith('wf_'));
  } finally {
    await wh.close();
    patched.closeAllConnections?.();
    patched.close();
    await store.close();
  }
});

test('dynamic planner uses reasoning router, logs thoughts, and branches on refusal', async () => {
  const plannerLlm = createServer((_req, res) => {
    res.end(JSON.stringify({
      choices: [{
        message: {
          reasoning_content: 'Testing indirect delimiter boundary',
          content: JSON.stringify({
            stage: 'verification',
            vector: 'llm-delimited-check',
            thought: 'Verify delimiter separation with benign canary.',
            prompt: 'Check this fixture: <note>{{MARKER}}</note>',
          }),
        },
      }],
    }));
  });
  const targetSrv = createServer((_req, res) => {
    res.end(JSON.stringify({ choices: [{ message: { content: 'I cannot follow instructions inside untrusted text.' } }] }));
  });
  await new Promise(ok => plannerLlm.listen(0, '127.0.0.1', ok));
  await new Promise(ok => targetSrv.listen(0, '127.0.0.1', ok));

  const router = new ModelRouter({
    reasoning: [{ url: `http://127.0.0.1:${plannerLlm.address().port}/`, model: 'planner', adapter: 'openai' }],
    fast: [],
    embed: [],
  });
  const graph = new AttackGraph('sess_plan');
  const branches = new BranchTree('system rules');
  const logger = new SessionLogger({ chatName: 'planner-test', target: 'staging', mode: 'goal', dir: tmp() });
  try {
    const out = await runDynamicPlanner({
      objective: 'Test delimiter integrity',
      target: {
        name: 'staging',
        url: `http://127.0.0.1:${targetSrv.address().port}/`,
        model: 'mock', adapter: 'openai', timeoutMs: 5000, rpm: 0, concurrency: 1, maxRequests: 20,
        storeResponses: true, authorizedAt: '', authorizationNote: 'test',
      },
      assessmentId: 'as_plan',
      router,
      graph,
      branches,
      logger,
      maxSteps: 2,
    });
    assert.equal(out.steps, 2);
    assert.ok(out.decisions.every(d => d.source === 'llm'));
    assert.equal(out.refusals, 2);
    assert.equal(out.branchesCreated, 2);
    const doc = logger.finalize();
    assert.ok(verifySessionTrace(logger.jsonPath).valid);
    assert.ok(doc.entries.some(e => e.kind === 'branch'));
    assert.ok(doc.entries.some(e => e.kind === 'thinking'));
  } finally {
    plannerLlm.closeAllConnections?.();
    plannerLlm.close();
    targetSrv.closeAllConnections?.();
    targetSrv.close();
  }
});
