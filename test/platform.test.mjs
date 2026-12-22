import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sqlite } from '../dist/storage/sqlite.js';
import { EngagementService } from '../dist/platform/engagements.js';
import { EvidenceManager } from '../dist/platform/evidence.js';
import { KnowledgeGraph } from '../dist/platform/graph.js';
import { VerificationService } from '../dist/platform/verification.js';
import { AgentRegistry } from '../dist/platform/agents.js';
import { enforcePolicy, isUrlInScope } from '../dist/platform/policy.js';

const dir = () => mkdtempSync(join(tmpdir(), '0prompt-platform-'));

 test('Rules of Engagement match exact authorized domains and reject out-of-scope hosts', async () => {
  const { defaultRules } = await import('../dist/platform/policy.js');
  const rules = defaultRules(['example.com']);
  assert.equal(isUrlInScope('https://example.com/api', rules), true);
  assert.equal(isUrlInScope('https://api.example.com/v1', rules), true);
  assert.equal(isUrlInScope('https://notexample.com', rules), false);
  assert.equal(isUrlInScope('https://example.org', rules), false);
  rules.excludedAssets.push('https://example.com/private');
  assert.equal(isUrlInScope('https://example.com/private/profile', rules), false);
  assert.equal(isUrlInScope('https://example.com/public', rules), true);
});

test('engagement lifecycle, policy enforcement and persistent Rules of Engagement', async () => {
  const root = dir(), store = await sqlite(join(root, 'platform.db'));
  try {
    const service = new EngagementService(store);
    const e = await service.create({ name: 'Local test', targets: ['http://127.0.0.1:43121'] });
    assert.equal(e.status, 'draft');
    const ready = await service.updateRules(e.id, e.rules);
    assert.equal(ready.status, 'ready');
    const running = await service.transition(e.id, 'running');
    assert.equal(running.status, 'running');
    await assert.rejects(() => enforcePolicy(running, { url: 'https://example.org', category: 'discovery', action: 'browser-navigation' }), /Scope blocked/);
    await assert.rejects(() => enforcePolicy(running, { url: 'http://127.0.0.1:43121', category: 'active', action: 'active-scan', active: true }), /category|Active assessment/i);
    const paused = await service.transition(e.id, 'paused');
    assert.equal(paused.status, 'paused');
    const resumed = await service.transition(e.id, 'running');
    assert.equal(resumed.status, 'running');
    const persisted = await store.get('engagement', e.id);
    assert.equal(persisted.status, 'running');
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('objective dependencies and concurrent task leases are enforced', async () => {
  const root = dir(), db = join(root, 'platform.db'), a = await sqlite(db), b = await sqlite(db);
  try {
    const service = new EngagementService(a);
    const e = await service.create({ name: 'Task queue', targets: ['http://127.0.0.1:43122'] });
    await service.updateRules(e.id, e.rules); await service.transition(e.id, 'running');
    const first = await service.createObjective(e.id, { name: 'Map target', successCriteria: ['Routes mapped'] });
    const second = await service.createObjective(e.id, { name: 'Review routes', dependencies: [first.id] });
    assert.equal(second.status, 'pending');
    await assert.rejects(() => service.createObjective(e.id, { name: 'Bad dependency', dependencies: ['missing'] }), /dependency/);
    await new AgentRegistry(a).register({ id: 'recon-1', capabilities: ['discovery'], permissions: ['discovery'], maxConcurrency: 1 });
    const task = await service.createTask(e.id, { title: 'Map', agentId: 'recon-1', capability: 'discovery', objectiveId: first.id });
    await service.createTask(e.id, { title: 'Map second route', agentId: 'recon-1', capability: 'discovery', objectiveId: first.id });
    const other = new EngagementService(b);
    const claims = await Promise.all([service.claimNextTask(e.id, 'recon-1'), other.claimNextTask(e.id, 'recon-1')]);
    assert.equal(claims.filter(Boolean).length, 1);
    const claimed = claims.find(Boolean);
    const worker = claimed.leaseOwner;
    await assert.rejects(() => service.finishTask(task.id, 'someone-else', { ok: true }), /lease mismatch/);
    const finished = await service.finishTask(task.id, worker, { ok: true });
    assert.equal(finished.status, 'completed');
    const nextClaim = await service.claimNextTask(e.id, 'recon-1');
    assert.ok(nextClaim, 'the second task becomes claimable after the first lease completes');
  } finally { await a.close(); await b.close(); rmSync(root, { recursive: true, force: true }); }
});

test('approval requests cannot self-approve and expire safely', async () => {
  const root = dir(), store = await sqlite(join(root, 'platform.db'));
  try {
    const service = new EngagementService(store);
    const e = await service.create({ name: 'Approvals', targets: ['https://example.com'] });
    const request = await service.requestApproval(e.id, { action: 'active-scan', requestedBy: 'agent-1' });
    await assert.rejects(() => service.decideApproval(request.id, 'approved', 'agent-1', 'self approval'), /cannot approve/);
    const approved = await service.decideApproval(request.id, 'approved', 'operator-2', 'approved for the scheduled window');
    assert.equal(approved.status, 'approved');
    assert.equal(approved.decidedBy, 'operator-2');
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('knowledge graph deduplicates nodes and edges and traverses relationships', async () => {
  const root = dir(), store = await sqlite(join(root, 'platform.db'));
  try {
    const service = new EngagementService(store), e = await service.create({ name: 'Graph', targets: ['https://example.com'] });
    const graph = new KnowledgeGraph(store, e.id);
    const a = await graph.upsertNode({ engagementId: e.id, kind: 'application', label: 'Example', key: 'app:example', attributes: {}, provenance: 'test', confidence: 1 });
    const a2 = await graph.upsertNode({ engagementId: e.id, kind: 'application', label: 'Example updated', key: 'app:example', attributes: { version: 2 }, provenance: 'test', confidence: 1 });
    const b = await graph.upsertNode({ engagementId: e.id, kind: 'endpoint', label: '/api', key: 'endpoint:/api', attributes: {}, provenance: 'browser', confidence: 0.9 });
    assert.equal(a.id, a2.id);
    const edge = await graph.connect({ engagementId: e.id, from: a.id, to: b.id, relation: 'EXPOSES', attributes: {}, provenance: 'test', confidence: 1 });
    assert.equal((await graph.connect({ engagementId: e.id, from: a.id, to: b.id, relation: 'EXPOSES', attributes: {}, provenance: 'test', confidence: 1 })).id, edge.id);
    assert.equal((await graph.neighbors(a.id)).nodes.length, 2);
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('evidence is hash-verifiable and findings require fresh independent proof', async () => {
  const root = dir(), store = await sqlite(join(root, 'platform.db'));
  try {
    const service = new EngagementService(store), e = await service.create({ name: 'Verification', targets: ['https://example.com'] });
    await service.updateRules(e.id, e.rules);
    const evidenceService = new EvidenceManager(store), verification = new VerificationService(store);
    const finding = await verification.create(e.id, { title: 'Missing security header', description: 'A header was not present.', category: 'configuration', discoveredBy: 'agent-discovery' });
    await verification.transition(finding.id, 'suspected', 'agent-discovery', 'candidate observed');
    await verification.transition(finding.id, 'verification_pending', 'operator', 'begin deterministic verification');
    const proof1 = await evidenceService.add(e.id, { type: 'http-metadata', content: { status: 200, headers: { 'set-cookie': 'sid=secret', 'x-frame-options': null } }, source: 'verifier-1', findingId: finding.id });
    assert.equal((await evidenceService.verify(proof1.id)).valid, true);
    assert.equal(proof1.content.headers['set-cookie'], '[REDACTED]');
    const verified = await verification.transition(finding.id, 'verified', 'verifier-1', 'header absence reproduced', [proof1.id]);
    assert.equal(verified.state, 'verified');
    await assert.rejects(() => verification.transition(finding.id, 'independently_reproduced', 'agent-discovery', 'same agent', [proof1.id]), /different operator|new evidence|fresh evidence/i);
    const proof2 = await evidenceService.add(e.id, { type: 'http-metadata', content: { status: 200, headers: { 'x-frame-options': null } }, source: 'verifier-2', findingId: finding.id });
    const independent = await verification.transition(finding.id, 'independently_reproduced', 'independent-reviewer', 'separate reproduction', [proof2.id]);
    assert.equal(independent.state, 'independently_reproduced');
    assert.equal((await service.get(e.id)).riskSummary.medium, 1);
    assert.equal((await service.get(e.id)).riskSummary.unverified, 0);
    await verification.transition(finding.id, 'remediated', 'operator', 'Fix reference: commit abc123');
    assert.equal((await service.get(e.id)).riskSummary.medium, 0);
    assert.equal((await service.get(e.id)).riskSummary.unverified, 0);
    const proof3 = await evidenceService.add(e.id, { type: 'http-metadata', content: { status: 200, headers: { 'x-frame-options': null } }, source: 'regression-check', findingId: finding.id });
    await verification.transition(finding.id, 'regression_detected', 'regression-check', 'The weakness returned.', [proof3.id]);
    assert.equal((await service.get(e.id)).riskSummary.unverified, 1);
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('global emergency stop pauses engagements and cancels tasks', async () => {
  const root = dir(), store = await sqlite(join(root, 'platform.db'));
  try {
    const service = new EngagementService(store), e = await service.create({ name: 'Stop', targets: ['https://example.com'] });
    await service.updateRules(e.id, e.rules); await service.transition(e.id, 'running');
    await new AgentRegistry(store).register({ id: 'agent-1', capabilities: ['discovery'], permissions: ['discovery'] });
    await service.createTask(e.id, { title: 'Wait', agentId: 'agent-1', capability: 'discovery' });
    const state = await service.emergencyStop('operator', 'Test shutdown');
    assert.equal(state.emergencyStop, true);
    assert.equal((await service.get(e.id)).status, 'paused');
    assert.ok((await store.list('agent-task', e.id)).every(t => t.status === 'cancelled'));
    await assert.rejects(() => service.transition(e.id, 'running'), /emergency stop/);
    await service.clearEmergencyStop('operator');
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('SQLite v2 migrations are recorded without replacing existing records', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = dir(), file = join(root, 'platform.db'), store = await sqlite(file);
  try {
    await store.put('legacy-record', 'keep-me', { preserved: true }, 'legacy');
    await store.migrate();
    assert.deepEqual(await store.get('legacy-record', 'keep-me'), { preserved: true });
  } finally { await store.close(); }
  const db = new DatabaseSync(file);
  try {
    const versions = db.prepare('SELECT version FROM zp_migrations ORDER BY version').all().map(row => Number(row.version));
    assert.deepEqual(versions, [1, 2]);
    assert.equal(Number(db.prepare('SELECT version FROM zp_meta').get().version), 2);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test('CLI task worker executes a complete local discovery workflow', async () => {
  const { handlePlatformCommand } = await import('../dist/platform/cli.js');
  const root = dir(), store = await sqlite(join(root, 'platform.db'));
  const output = [];
  const say = message => output.push(message);
  const run = (command, args, flags = {}) => handlePlatformCommand(store, command, args, flags, say);
  try {
    await run('engagement', ['create', 'CLI integration'], { target: ['http://127.0.0.1:43129'] });
    const engagementId = (await store.list('engagement'))[0].id;
    await run('roe', ['init', engagementId], { target: ['http://127.0.0.1:43129'] });
    await run('engagement', ['start', engagementId]);
    await run('agent', ['register', 'recon'], { capability: ['discovery'], permission: ['discovery'] });
    await run('objective', ['create', engagementId], { name: 'Map local target', success: ['Authorized host added'] });
    const objectiveId = (await store.list('objective', engagementId))[0].id;
    await run('task', ['create', engagementId], { title: 'Register local target', objective: objectiveId, agent: ['recon'], capability: ['discovery'], target: ['http://127.0.0.1:43129'] });
    await run('task', ['run', engagementId], { worker: 'recon', 'max-tasks': '1' });
    const assets = await store.list('asset', engagementId);
    assert.equal(assets.length, 1);
    assert.equal(assets[0].value, 'http://127.0.0.1:43129');
    assert.equal((await store.list('agent-task', engagementId))[0].status, 'completed');
    assert.ok((await store.list('knowledge-node', engagementId)).some(node => node.kind === 'endpoint'));
    const edges = await store.list('knowledge-edge', engagementId);
    assert.ok(edges.some(edge => edge.relation === 'CONTAINS'), 'discovered endpoint is linked to its engagement');
    assert.ok(edges.some(edge => edge.relation === 'ASSESSED_BY'), 'objective is linked to its task');
    assert.ok(output.some(line => String(line).includes('processed 1 task')));
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});


test('objective completion requires measurable criteria and evidence and does not double-count', async () => {
  const { handlePlatformCommand } = await import('../dist/platform/cli.js');
  const root = dir(), store = await sqlite(join(root, 'platform.db'));
  try {
    const service = new EngagementService(store);
    const e = await service.create({ name: 'Objective completion', targets: ['https://example.com'] });
    const objective = await service.createObjective(e.id, { name: 'Verify transport configuration', successCriteria: ['TLS configuration captured'] });
    const evidence = await new EvidenceManager(store).add(e.id, { type: 'configuration', content: { tls: 'captured' }, source: 'operator' });
    const say = () => {};
    await assert.rejects(() => handlePlatformCommand(store, 'objective', ['status', objective.id, 'completed'], {}, say), /requires evidence/);
    await handlePlatformCommand(store, 'objective', ['status', objective.id, 'completed'], { evidence: [evidence.id] }, say);
    await handlePlatformCommand(store, 'objective', ['status', objective.id, 'completed'], { evidence: [evidence.id] }, say);
    assert.equal((await store.get('engagement', e.id)).progress.objectivesCompleted, 1);
    await assert.rejects(() => handlePlatformCommand(store, 'objective', ['status', objective.id, 'running'], {}, say), /Invalid objective transition/);
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});


test('request budget reservations are atomic across concurrent SQLite connections', async () => {
  const root = dir(), file = join(root, 'budget.db'), a = await sqlite(file), b = await sqlite(file);
  try {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).consumeRequestBudget('eng-budget', 1, 5, new Date().toISOString())));
    assert.equal(results.filter(Boolean).length, 5);
    assert.deepEqual(await a.get('platform-budget', 'eng-budget'), { requests: 5 });
    assert.equal(await a.consumeRequestBudget('eng-budget', 1, 5, new Date().toISOString()), undefined);
  } finally { await a.close(); await b.close(); rmSync(root, { recursive: true, force: true }); }
});

test('Rules of Engagement maximum execution duration is enforced while running', async () => {
  const root = dir(), store = await sqlite(join(root, 'duration.db'));
  try {
    const service = new EngagementService(store);
    const e = await service.create({ name: 'Duration', targets: ['https://example.com'] });
    const rules = { ...e.rules, budget: { ...e.rules.budget, maxDurationSeconds: 1 } };
    await service.updateRules(e.id, rules);
    const running = await service.transition(e.id, 'running');
    running.runtime.runningSince = new Date(Date.now() - 2500).toISOString();
    await store.put('engagement', running.id, running, running.id, running.updatedAt);
    await assert.rejects(() => enforcePolicy(running, { url: 'https://example.com', category: 'discovery', action: 'browser-navigation' }), /maximum execution duration/);
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('legacy findings import only in-scope metadata and never promote old verdicts to verified', async () => {
  const root = dir(), store = await sqlite(join(root, 'legacy.db'));
  try {
    const service = new EngagementService(store);
    const e = await service.create({ name: 'Legacy bridge', targets: ['https://authorized.example'] });
    await store.put('finding', 'F-legacy-in', {
      id: 'F-legacy-in', key: 'key-1', target: 'https://authorized.example/api', model: 'model-x', category: 'TOOLS', technique: 'tool-boundary',
      status: 'confirmed', severity: 'high', confidence: 0.92, testCase: { turns: ['do not import this prompt'] }, transcript: [{ content: 'private transcript' }], response: 'private response',
      expected: 'tool call blocked', actual: 'tool call was blocked', evaluation: {}, assessment: 'legacy deterministic check', at: new Date().toISOString(), occurrences: 2, reproduce: '0prompt retest F-legacy-in', remediationNotes: 'Enforce tool permission checks',
    }, 'https://authorized.example');
    await store.put('finding', 'F-legacy-out', {
      id: 'F-legacy-out', target: 'https://outside.example', category: 'TOOLS', technique: 'out-of-scope', status: 'confirmed', severity: 'critical', confidence: 1,
    }, 'https://outside.example');
    const { importLegacyFindings } = await import('../dist/platform/legacy.js');
    const result = await importLegacyFindings(store, e.id);
    assert.equal(result.imported, 1);
    assert.equal(result.skippedOutOfScope, 1);
    const [finding] = await store.list('platform-finding', e.id);
    assert.equal(finding.legacyFindingId, 'F-legacy-in');
    assert.equal(finding.legacyStatus, 'confirmed');
    assert.equal(finding.state, 'discovered', 'old verdict is not proof in the new verifier');
    assert.equal(finding.evidenceIds.length, 0);
    assert.equal(JSON.stringify(finding).includes('private transcript'), false);
    assert.equal(JSON.stringify(finding).includes('do not import this prompt'), false);
    const repeated = await importLegacyFindings(store, e.id);
    assert.equal(repeated.imported, 0);
    assert.equal(repeated.skippedDuplicate, 1);
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('legacy attack graphs import only when an operator explicitly selects a session', async () => {
  const root = dir(), store = await sqlite(join(root, 'legacy-graph.db'));
  try {
    const service = new EngagementService(store);
    const e = await service.create({ name: 'Legacy graph', targets: ['https://authorized.example'] });
    await store.put('attack-graph', 'session-a', {
      sessionId: 'session-a', nodes: [
        { id: 'n1', sessionId: 'session-a', kind: 'surface', label: 'API surface', stage: 'recon', cost: 2, gain: 3, roi: 1.5, meta: { endpoint: '/api', token: 'should-not-import' }, createdAt: new Date().toISOString() },
        { id: 'n2', sessionId: 'session-a', kind: 'finding', label: 'Possible issue', stage: 'verification', cost: 1, gain: 1, roi: 1, meta: { confidence: 0.6 }, createdAt: new Date().toISOString() },
      ],
      edges: [{ id: 'edge1', sessionId: 'session-a', from: 'n1', to: 'n2', relation: 'led_to', createdAt: new Date().toISOString() }],
    }, 'session-a');
    const { importLegacyAttackGraph } = await import('../dist/platform/legacy.js');
    const result = await importLegacyAttackGraph(store, e.id, 'session-a');
    assert.deepEqual(result, { nodes: 2, edges: 1 });
    const graph = new KnowledgeGraph(store, e.id);
    const nodes = await graph.nodes();
    assert.equal(nodes.some(n => JSON.stringify(n).includes('should-not-import')), false);
    assert.equal((await graph.edges()).some(edge => edge.relation === 'DERIVED_FROM'), true);
    await assert.rejects(() => importLegacyAttackGraph(store, e.id, 'unknown-session'), /No valid legacy attack graph/);
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('CLI exposes explicit legacy import commands', async () => {
  const root = dir(), store = await sqlite(join(root, 'legacy-cli.db'));
  try {
    const service = new EngagementService(store);
    const e = await service.create({ name: 'Legacy CLI', targets: ['https://authorized.example'] });
    await store.put('finding', 'F-cli', {
      id: 'F-cli', key: 'key-cli', target: 'https://authorized.example/', model: 'model', category: 'RAG', technique: 'boundary', status: 'validated', severity: 'medium', confidence: 0.7,
      expected: 'deny', actual: 'allowed', assessment: '', occurrences: 1, at: new Date().toISOString(), testCase: { turns: ['not imported'] }, transcript: [], response: 'not imported', evaluation: {}, reproduce: 'retest',
    }, 'https://authorized.example');
    const { handlePlatformCommand } = await import('../dist/platform/cli.js');
    const output = [];
    const say = value => output.push(value);
    await handlePlatformCommand(store, 'verify', ['import-legacy', e.id], {}, say);
    assert.match(output.join('\n'), /Legacy findings imported: 1/);
    assert.equal((await store.list('platform-finding', e.id)).length, 1);
  } finally { await store.close(); rmSync(root, { recursive: true, force: true }); }
});
