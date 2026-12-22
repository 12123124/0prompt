import { readFileSync, writeFileSync } from 'node:fs';
import type { Storage } from '../storage/index.js';
import { now } from '../util.js';
import { AdapterRegistry, type AdapterName } from './adapters.js';
import { AgentRegistry } from './agents.js';
import { BrowserAssessment } from './browser.js';
import { EngagementService } from './engagements.js';
import { EvidenceManager } from './evidence.js';
import { KnowledgeGraph } from './graph.js';
import { isUrlInScope, validateRules } from './policy.js';
import { VerificationService } from './verification.js';
import { importLegacyAttackGraph, importLegacyFindings } from './legacy.js';
import type { Engagement, FindingState, Objective, RulesOfEngagement } from './types.js';
import { publishEvent } from './events.js';
import type { AgentTask } from './types.js';

const asArray = (v: unknown): string[] => v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)];
const required = (v: string | undefined, label: string): string => { if (!v?.trim()) throw new Error(`Missing ${label}.`); return v.trim(); };
const positive = (v: unknown, fallback: number, label: string) => { const n = v === undefined ? fallback : Number(v); if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} must be a positive number.`); return n; };
const json = (value: unknown) => JSON.stringify(value, null, 2);

export async function handlePlatformCommand(
  store: Storage,
  command: string,
  args: string[],
  flags: Record<string, any>,
  say: (message: string) => void,
  signal?: AbortSignal,
): Promise<boolean> {
  const engagements = new EngagementService(store), evidence = new EvidenceManager(store), verification = new VerificationService(store), adapters = new AdapterRegistry(store);

  if (command === 'agent') {
    const sub = args[0], registry = new AgentRegistry(store);
    if (sub === 'register') {
      const agent = await registry.register({ id: required(args[1], 'agent id'), name: flags.name, capabilities: asArray(flags.capability), permissions: asArray(flags.permission).length ? asArray(flags.permission) : ['discovery'], maxConcurrency: flags['max-concurrency'] ? Number(flags['max-concurrency']) : 1 });
      say(`Registered agent ${agent.id}: capabilities=${agent.capabilities.join(', ')} permissions=${agent.permissions.join(', ')}`); return true;
    }
    if (sub === 'list') { const rows = await registry.list(); say(rows.length ? rows.map(a => `${a.id} ${a.status} caps=${a.capabilities.join(',')} concurrency=${a.maxConcurrency}`).join('\n') : 'No registered agents.'); return true; }
    if (sub === 'heartbeat') { const agent = await registry.heartbeat(required(args[1], 'agent id'), flags.status ?? 'healthy'); say(`Agent ${agent.id}: ${agent.status}`); return true; }
    if (sub === 'show') { say(json(await registry.get(required(args[1], 'agent id')))); return true; }
    // Preserve the existing autonomous assessment command: `agent run <target>`.
    if (sub !== 'run') throw new Error('Usage: 0prompt agent register|list|show|heartbeat|run');
    return false;
  }

  if (command === 'engagement') {
    const sub = args[0];
    if (sub === 'create') {
      const e = await engagements.create({ name: required(args[1], 'engagement name'), description: flags.description, owner: flags.owner, targets: asArray(flags.target) });
      say(`Created engagement ${e.id}\nStatus: ${e.status}\nTargets: ${e.targets.join(', ') || '(none yet)'}\nNext: 0prompt roe init ${e.id} --target https://your-authorized-host.example`); return true;
    }
    if (sub === 'list') {
      const all = await engagements.list(); say(all.length ? all.map(e => `${e.id}  ${e.status.padEnd(9)} ${e.name}  targets=${e.targets.length}  objectives=${e.progress.objectivesCompleted}/${e.progress.objectivesTotal}`).join('\n') : 'No engagements.'); return true;
    }
    if (sub === 'show') { say(json(await engagements.get(required(args[1], 'engagement id')))); return true; }
    if (['start', 'pause', 'resume', 'stop', 'cancel', 'archive'].includes(sub ?? '')) {
      const eId = required(args[1], 'engagement id');
      const next = sub === 'start' || sub === 'resume' ? 'running' : sub === 'cancel' ? 'cancelled' : sub as any;
      const updated = await engagements.transition(eId, next, flags.actor ?? 'operator'); say(`Engagement ${updated.id}: ${updated.status}`); return true;
    }
    if (sub === 'export') {
      const e = await engagements.get(required(args[1], 'engagement id'));
      const graph = await new KnowledgeGraph(store, e.id).export();
      const bundle = { format: '0prompt-engagement', version: 1, engagement: e, objectives: await store.list('objective', e.id), tasks: await store.list('agent-task', e.id), approvals: await store.list('approval', e.id), assets: await store.list('asset', e.id), findings: await verification.list(e.id), evidence: await evidence.list(e.id), graph, events: await store.list('security-event', e.id) };
      const out = json(bundle); if (flags.out) { writeFileSync(flags.out, out, { mode: 0o600 }); say(`Exported ${e.id} to ${flags.out}`); } else say(out); return true;
    }
    if (sub === 'import') {
      const bundle = JSON.parse(readFileSync(required(args[1], 'bundle file'), 'utf8'));
      if (bundle.format !== '0prompt-engagement' || bundle.version !== 1) throw new Error('Unsupported engagement export format.');
      const e = bundle.engagement as Engagement;
      if (!e?.id || !e.rules) throw new Error('Engagement bundle is missing required fields.');
      for (const [kind, rows] of Object.entries({ engagement: [e], objective: bundle.objectives ?? [], 'agent-task': bundle.tasks ?? [], approval: bundle.approvals ?? [], asset: bundle.assets ?? [], 'platform-finding': bundle.findings ?? [], evidence: bundle.evidence ?? [], 'security-event': bundle.events ?? [] })) {
        for (const row of rows as any[]) await store.put(kind, row.id, row, e.id, row.createdAt ?? row.createdAt ?? now());
      }
      if (bundle.graph) await new KnowledgeGraph(store, e.id).import(bundle.graph);
      say(`Imported engagement ${e.id}.`); return true;
    }
    throw new Error('Usage: 0prompt engagement create|list|show|start|pause|resume|stop|cancel|archive|export|import');
  }

  if (command === 'roe') {
    const sub = args[0], e = await engagements.get(required(args[1], 'engagement id'));
    if (sub === 'show') { say(json(e.rules)); return true; }
    if (sub === 'validate') { const errors = validateRules(e.rules); if (errors.length) throw new Error(errors.join('\n')); say(`Rules of Engagement valid (${e.rules.mode}, ${e.targets.length} target rule(s)).`); return true; }
    if (sub === 'init' || sub === 'update') {
      const rules: RulesOfEngagement = { ...e.rules,
        authorizedTargets: asArray(flags.target).length ? asArray(flags.target) : e.rules.authorizedTargets,
        allowedDomains: asArray(flags.domain).length ? asArray(flags.domain) : e.rules.allowedDomains,
        allowedUrls: asArray(flags['allowed-url']).length ? asArray(flags['allowed-url']) : e.rules.allowedUrls,
        allowedIpRanges: asArray(flags['ip-range']).length ? asArray(flags['ip-range']) : e.rules.allowedIpRanges,
        excludedAssets: asArray(flags.exclude).length ? asArray(flags.exclude) : e.rules.excludedAssets,
        allowedCategories: asArray(flags['allow-category']).length ? asArray(flags['allow-category']) : e.rules.allowedCategories,
        mode: flags.active ? 'active' : flags.mode ?? e.rules.mode,
      };
      if (rules.mode === 'active') {
        rules.approvedBy = required(flags['approved-by'], '--approved-by for active mode'); rules.approvedAt = now();
        if (!rules.allowedCategories.includes('active')) rules.allowedCategories.push('active');
      }
      if (flags['allow-authenticated']) rules.authentication = { ...rules.authentication, allowAuthenticated: true };
      if (flags['store-response-bodies']) rules.dataHandling = { ...rules.dataHandling, storeResponseBodies: true };
      if (flags['max-requests']) rules.budget.maxRequests = positive(flags['max-requests'], rules.budget.maxRequests, '--max-requests');
      if (flags['max-concurrency']) rules.budget.maxConcurrency = positive(flags['max-concurrency'], rules.budget.maxConcurrency, '--max-concurrency');
      if (flags['max-duration']) rules.budget.maxDurationSeconds = positive(flags['max-duration'], rules.budget.maxDurationSeconds, '--max-duration');
      const updated = await engagements.updateRules(e.id, rules);
      say(`Updated Rules of Engagement for ${e.id}\nMode: ${updated.rules.mode}\nScope: ${updated.targets.join(', ')}`); return true;
    }
    throw new Error('Usage: 0prompt roe init|update|show|validate <engagement-id>');
  }

  if (command === 'objective') {
    const sub = args[0];
    if (sub === 'create') {
      const eId = required(args[1], 'engagement id');
      const o = await engagements.createObjective(eId, { name: required(flags.name, '--name'), description: flags.description, category: flags.category, priority: flags.priority ? Number(flags.priority) : undefined, targetAssets: asArray(flags.asset), requiredCapabilities: asArray(flags.capability), successCriteria: asArray(flags.success), failureCriteria: asArray(flags.failure), dependencies: asArray(flags.depends) });
      say(`Created objective ${o.id}: ${o.name} (${o.status})`); return true;
    }
    if (sub === 'list') { const items = await engagements.objectives(required(args[1], 'engagement id')); say(items.length ? items.map(o => `${o.id}  ${o.status.padEnd(10)} p${o.priority}  ${o.name}  progress=${o.progress}%`).join('\n') : 'No objectives.'); return true; }
    if (sub === 'show') { const o = await store.get<Objective>('objective', required(args[1], 'objective id')); if (!o) throw new Error('Objective not found.'); say(json(o)); return true; }
    if (sub === 'status') {
      const objective = await store.get<Objective>('objective', required(args[1], 'objective id')); if (!objective) throw new Error('Objective not found.');
      const previousStatus = objective.status;
      const next = required(args[2], 'status') as Objective['status'];
      const allowed: Record<Objective['status'], Objective['status'][]> = {
        pending: ['ready', 'blocked', 'cancelled'], ready: ['running', 'blocked', 'completed', 'failed', 'cancelled'],
        running: ['completed', 'blocked', 'failed', 'cancelled'], blocked: ['ready', 'running', 'failed', 'cancelled'],
        completed: [], failed: ['ready', 'cancelled'], cancelled: [],
      };
      if (!Object.hasOwn(allowed, next)) throw new Error('Invalid objective status.');
      if (objective.status !== next && !allowed[objective.status].includes(next)) throw new Error(`Invalid objective transition ${objective.status} -> ${next}.`);
      if (next === 'completed' && objective.status !== 'completed') {
        const evidenceIds = asArray(flags.evidence);
        if (!objective.successCriteria.length) throw new Error('Cannot complete an objective without measurable success criteria.');
        for (const dependency of objective.dependencies) if ((await store.get<Objective>('objective', dependency))?.status !== 'completed') throw new Error(`Cannot complete objective before dependency ${dependency} is completed.`);
        if (!evidenceIds.length) throw new Error('Objective completion requires evidence references (--evidence).');
        for (const evId of evidenceIds) { const ev = await evidence.get(evId); if (ev.engagementId !== objective.engagementId || !(await evidence.verify(evId)).valid) throw new Error(`Invalid objective evidence ${evId}.`); }
        objective.evidenceIds = [...new Set([...objective.evidenceIds, ...evidenceIds])]; objective.progress = 100;
      }
      objective.status = next as any; objective.updatedAt = now(); await store.put('objective', objective.id, objective, objective.engagementId, objective.updatedAt);
      const e = await engagements.get(objective.engagementId); if (next === 'completed' && previousStatus !== 'completed') e.progress.objectivesCompleted++; e.updatedAt = now(); await store.put('engagement', e.id, e, e.id, e.updatedAt);
      await publishEvent(store, { engagementId: objective.engagementId, type: next === 'completed' ? 'objective.completed' : 'objective.updated', actor: flags.actor ?? 'operator', entityId: objective.id, idempotencyKey: `objective.status:${objective.id}:${objective.updatedAt}`, payload: { status: next } });
      say(`Objective ${objective.id}: ${objective.status}`); return true;
    }
    if (sub === 'assign') {
      const objective = await store.get<Objective>('objective', required(args[1], 'objective id')); if (!objective) throw new Error('Objective not found.');
      objective.assignedAgents = [...new Set([...objective.assignedAgents, ...asArray(flags.agent)])]; objective.updatedAt = now(); await store.put('objective', objective.id, objective, objective.engagementId, objective.updatedAt); say(`Assigned: ${objective.assignedAgents.join(', ')}`); return true;
    }
    throw new Error('Usage: 0prompt objective create|list|show|status|assign');
  }

  if (command === 'task') {
    const sub = args[0];
    if (sub === 'create') {
      const t = await engagements.createTask(required(args[1], 'engagement id'), { title: required(flags.title, '--title'), description: flags.description, objectiveId: flags.objective, agentId: required(asArray(flags.agent)[0], '--agent'), capability: required(asArray(flags.capability)[0], '--capability'), target: asArray(flags.target)[0], input: { path: flags.path }, approvalId: flags.approval, actionClass: flags.action ?? 'discovery', priority: flags.priority ? Number(flags.priority) : undefined, timeoutSeconds: flags['task-timeout'] ? Number(flags['task-timeout']) : undefined, maxAttempts: flags['max-attempts'] ? Number(flags['max-attempts']) : undefined, dependencies: asArray(flags.depends) });
      say(`Queued task ${t.id}: ${t.title}`); return true;
    }
    if (sub === 'list') { const rows = await store.list<any>('agent-task', required(args[1], 'engagement id')); say(rows.length ? rows.map(t => `${t.id} ${t.status.padEnd(9)} p${t.priority} ${t.agentId}: ${t.title}`).join('\n') : 'No tasks.'); return true; }
    if (sub === 'claim') { const t = await engagements.claimNextTask(required(args[1], 'engagement id'), required(flags.worker, '--worker'), positive(flags.lease, 60, '--lease')); say(t ? json(t) : 'No eligible queued task.'); return true; }
    if (sub === 'finish') { const t = await engagements.finishTask(required(args[1], 'task id'), required(flags.worker, '--worker'), flags.result ? JSON.parse(flags.result) : {}, flags.error); say(`Task ${t.id}: ${t.status}`); return true; }
    if (sub === 'run') {
      const engagementId = required(args[1], 'engagement id'), worker = required(flags.worker, '--worker');
      const maxTasks = Math.max(1, Math.min(positive(flags['max-tasks'], 1, '--max-tasks'), 100));
      let processed = 0;
      while (processed < maxTasks && !signal?.aborted) {
        const task = await engagements.claimNextTask(engagementId, worker);
        if (!task) break;
        const taskController = new AbortController();
        const abortFromParent = () => taskController.abort();
        if (signal?.aborted) taskController.abort();
        else signal?.addEventListener('abort', abortFromParent, { once: true });
        const taskTimer = setTimeout(() => taskController.abort(), task.timeoutSeconds * 1000);
        try {
          let result: unknown;
          if (task.capability === 'playwright' || task.capability === 'browser-map') {
            if (!task.target) throw new Error('Browser-map tasks need a URL target.');
            result = await new BrowserAssessment(store).map(engagementId, task.target, { actor: worker, signal: taskController.signal });
          } else if (['nuclei','nmap','semgrep','gitleaks','trivy','zap','git'].includes(task.capability)) {
            result = await adapters.run(task.capability as AdapterName, { engagementId, target: task.target, path: String(task.input?.path ?? ''), approvalId: task.approvalId, actor: worker, timeoutMs: Math.min(task.timeoutSeconds * 1000, 300_000), signal: taskController.signal });
            if ((result as any).status !== 'completed') throw new Error(`Adapter ${task.capability} failed: ${(result as any).stderr}`);
          } else if (task.capability === 'discovery' || task.capability === 'asset-discovery') {
            if (!task.target || !isUrlInScope(task.target, (await engagements.get(engagementId)).rules)) throw new Error('Asset discovery task needs an explicitly in-scope URL target.');
            const asset = { id: `ast_${Buffer.from(task.target).toString('hex').slice(0, 20)}`, engagementId, kind: 'endpoint', value: task.target, inScope: true, discoveredBy: worker, createdAt: now() };
            await store.put('asset', asset.id, asset, engagementId, asset.createdAt);
            const e = await engagements.get(engagementId); if (!e.assetIds.includes(asset.id)) e.assetIds.push(asset.id); e.updatedAt = now(); await store.put('engagement', e.id, e, e.id, e.updatedAt);
            const graph = new KnowledgeGraph(store, engagementId); const node = await graph.upsertNode({ engagementId, kind: 'endpoint', label: task.target, key: `asset:${task.target}`, attributes: { sourceTask: task.id }, provenance: worker, confidence: 1 });
            const engagementNode = await graph.upsertNode({ engagementId, kind: 'engagement', label: e.name, key: `engagement:${e.id}`, attributes: { status: e.status }, provenance: '0prompt', confidence: 1 });
            await graph.connect({ engagementId, from: engagementNode.id, to: node.id, relation: 'CONTAINS', attributes: { assetId: asset.id }, provenance: worker, confidence: 1 });
            await publishEvent(store, { engagementId, type: 'asset.discovered', actor: worker, entityId: asset.id, idempotencyKey: `asset.discovered:${asset.id}`, payload: { target: task.target, taskId: task.id } });
            result = { asset, graphNodeId: node.id };
          } else throw new Error(`No worker implementation is registered for capability "${task.capability}".`);
          if (taskController.signal.aborted) throw new Error(signal?.aborted ? 'Worker cancelled.' : `Task timed out after ${task.timeoutSeconds} second(s).`);
          const done = await engagements.finishTask(task.id, worker, result);
          say(`● ${done.id} ${done.status}: ${done.title}`);
        } catch (error) {
          const message = taskController.signal.aborted && !signal?.aborted ? `Task timed out after ${task.timeoutSeconds} second(s).` : (error as Error).message;
          const current = await store.get<AgentTask>('agent-task', task.id);
          if (current?.status === 'running' && current.leaseOwner === worker) {
            const done = signal?.aborted ? await engagements.cancelTask(task.id, worker, message) : await engagements.finishTask(task.id, worker, {}, message);
            say(`! ${done.id} ${done.status}: ${message}`);
          } else say(`! ${task.id} cancelled or lease released by another operator: ${message}`);
        } finally {
          clearTimeout(taskTimer); signal?.removeEventListener('abort', abortFromParent);
        }
        processed++;
      }
      say(`Worker ${worker}: processed ${processed} task(s).`); return true;
    }
    if (sub === 'authorize') {
      const task = await store.get<any>('agent-task', required(args[1], 'task id')); if (!task) throw new Error('Task not found.');
      const approval = await store.get<any>('approval', required(flags.approval, '--approval')); if (!approval || approval.engagementId !== task.engagementId || approval.taskId !== task.id || approval.status !== 'approved') throw new Error('An approved matching task approval is required.');
      task.approvalId = approval.id; task.status = 'queued'; task.error = undefined; task.updatedAt = now(); await store.put('agent-task', task.id, task, task.engagementId, task.updatedAt); say(`Approval ${approval.id} attached to task ${task.id}.`); return true;
    }
    throw new Error('Usage: 0prompt task create|list|claim|finish|authorize');
  }

  if (command === 'asset') {
    const sub = args[0], e = await engagements.get(required(args[1], 'engagement id'));
    if (sub === 'list') { const rows = await store.list<any>('asset', e.id); say(rows.length ? rows.map(a => `${a.id} ${a.kind} ${a.value} scope=${a.inScope ? 'yes' : 'no'}`).join('\n') : 'No assets.'); return true; }
    if (sub === 'add') {
      const value = required(args[2], 'asset URL or identifier');
      const inScope = /^https?:\/\//i.test(value) ? isUrlInScope(value, e.rules) : e.targets.includes(value);
      if (!inScope) throw new Error(`Asset is out of scope: ${value}`);
      const asset = { id: `ast_${Buffer.from(value).toString('hex').slice(0, 20)}`, engagementId: e.id, kind: flags.kind ?? 'asset', value, inScope: true, discoveredBy: flags.actor ?? 'operator', createdAt: now() };
      await store.put('asset', asset.id, asset, e.id, asset.createdAt); if (!e.assetIds.includes(asset.id)) e.assetIds.push(asset.id); e.updatedAt = now(); await store.put('engagement', e.id, e, e.id, e.updatedAt);
      await publishEvent(store, { engagementId: e.id, type: 'asset.discovered', actor: asset.discoveredBy, entityId: asset.id, idempotencyKey: `asset.discovered:${asset.id}`, payload: { value, kind: asset.kind } });
      const graph = new KnowledgeGraph(store, e.id); const node = await graph.upsertNode({ engagementId: e.id, kind: 'asset', label: value, key: `asset:${value}`, attributes: { kind: asset.kind }, provenance: asset.discoveredBy, confidence: 1 });
      await graph.connect({ engagementId: e.id, from: (await graph.upsertNode({ engagementId: e.id, kind: 'engagement', label: e.name, key: `engagement:${e.id}`, attributes: {}, provenance: '0prompt', confidence: 1 })).id, to: node.id, relation: 'CONTAINS', attributes: {}, provenance: '0prompt', confidence: 1 });
      say(`Added in-scope asset ${asset.id}: ${value}`); return true;
    }
    if (sub === 'show') { const row = await store.get<any>('asset', required(args[2], 'asset id')); if (!row || row.engagementId !== e.id) throw new Error('Asset not found in this engagement.'); say(json(row)); return true; }
    throw new Error('Usage: 0prompt asset add|list|show <engagement-id>');
  }

  if (command === 'graph') {
    const sub = args[0], eId = required(args[1], 'engagement id'), graph = new KnowledgeGraph(store, eId);
    if (sub === 'show' || sub === 'query') { const nodes = await graph.nodes(), edges = await graph.edges(); say(json({ engagementId: eId, summary: { nodes: nodes.length, edges: edges.length }, nodes, edges })); return true; }
    if (sub === 'import-legacy') { const result = await importLegacyAttackGraph(store, eId, required(flags.session, '--session')); say(`Imported legacy attack graph: ${result.nodes} node(s), ${result.edges} edge(s).`); return true; }
    if (sub === 'export') { const out = json(await graph.export()); if (flags.out) { writeFileSync(flags.out, out, { mode: 0o600 }); say(`Wrote ${flags.out}`); } else say(out); return true; }
    if (sub === 'add') { const n = await graph.upsertNode({ engagementId: eId, kind: flags.kind ?? 'asset', label: required(flags.label, '--label'), key: required(flags.key ?? flags.label, '--key'), attributes: flags.attributes ? JSON.parse(flags.attributes) : {}, provenance: flags.actor ?? 'operator', confidence: flags.confidence === undefined ? 1 : Math.max(0, Math.min(1, Number(flags.confidence))) }); say(`Graph node ${n.id}`); return true; }
    if (sub === 'link') { const edge = await graph.connect({ engagementId: eId, from: required(args[2], 'from node'), to: required(args[3], 'to node'), relation: required(flags.relation, '--relation') as any, attributes: {}, provenance: flags.actor ?? 'operator', confidence: 1 }); say(`Graph edge ${edge.id}`); return true; }
    if (sub === 'neighbors') { say(json(await graph.neighbors(required(args[2], 'node id'), positive(flags.depth, 1, '--depth')))); return true; }
    throw new Error('Usage: 0prompt graph show|query|export|add|link|neighbors|import-legacy <engagement-id> --session ID');
  }

  if (command === 'evidence') {
    const sub = args[0];
    if (sub === 'list') { const rows = await evidence.list(required(args[1], 'engagement id')); say(rows.length ? rows.map(x => `${x.id} ${x.type} ${x.sha256.slice(0, 12)} ${x.byteLength} bytes`).join('\n') : 'No evidence.'); return true; }
    if (sub === 'show') { say(json(await evidence.get(required(args[1], 'evidence id')))); return true; }
    if (sub === 'verify') { const v = await evidence.verify(required(args[1], 'evidence id')); say(`${v.valid ? 'VALID' : 'INVALID'} ${v.evidenceId}\nexpected=${v.expected}\nactual=${v.actual}`); if (!v.valid) throw new Error('Evidence integrity verification failed.'); return true; }
    if (sub === 'add') {
      const content = flags.file ? JSON.parse(readFileSync(flags.file, 'utf8')) : flags.content ?? '';
      const ev = await evidence.add(required(args[1], 'engagement id'), { type: flags.type ?? 'note', content, source: flags.source ?? 'operator', taskId: flags.task, findingId: flags.finding }); say(`Saved evidence ${ev.id} (${ev.sha256})`); return true;
    }
    if (sub === 'export') { const ev = await evidence.get(required(args[1], 'evidence id')); const out = json(ev); if (flags.out) { writeFileSync(flags.out, out, { mode: 0o600 }); say(`Wrote ${flags.out}`); } else say(out); return true; }
    throw new Error('Usage: 0prompt evidence list|show|verify|add|export');
  }

  if (command === 'verify') {
    const sub = args[0];
    if (sub === 'import-legacy') { const result = await importLegacyFindings(store, required(args[1], 'engagement id')); say(`Legacy findings imported: ${result.imported}; skipped out of scope: ${result.skippedOutOfScope}; already imported: ${result.skippedDuplicate}. Imported records remain unverified until fresh evidence is collected.`); return true; }
    if (sub === 'create') {
      const f = await verification.create(required(args[1], 'engagement id'), { title: required(flags.title, '--title'), description: flags.description ?? '', category: flags.category ?? 'web', discoveredBy: flags.actor ?? 'operator', severity: flags.severity, confidence: flags.confidence ? Number(flags.confidence) : undefined, cwe: flags.cwe, cvss: flags.cvss ? Number(flags.cvss) : undefined, assetId: flags.asset, endpoint: flags.endpoint, expected: flags.expected, observed: flags.observed, impact: flags.impact, remediation: flags.remediation, evidenceIds: asArray(flags.evidence) }); say(`Created finding ${f.id}: ${f.state}`); return true;
    }
    if (sub === 'list') { const rows = await verification.list(required(args[1], 'engagement id')); say(rows.length ? rows.map(f => `${f.id} ${f.state.padEnd(25)} ${f.severity.padEnd(10)} ${f.title}`).join('\n') : 'No platform findings.'); return true; }
    if (sub === 'show') { say(json(await verification.get(required(args[1], 'finding id')))); return true; }
    if (sub === 'history') { say(json(await verification.history(required(args[1], 'finding id')))); return true; }
    if (sub === 'transition') { const state = required(args[2], 'finding state') as FindingState; const updated = await verification.transition(required(args[1], 'finding id'), state, flags.actor ?? 'operator', flags.reason ?? '', asArray(flags.evidence)); say(`Finding ${updated.id}: ${updated.state}`); return true; }
    throw new Error('Usage: 0prompt verify create|list|show|history|transition|import-legacy <engagement-id>');
  }

  if (command === 'approval') {
    const sub = args[0];
    if (sub === 'request') { const a = await engagements.requestApproval(required(args[1], 'engagement id'), { action: required(flags.action, '--action'), requestedBy: flags.actor ?? 'operator', taskId: flags.task, details: flags.details ? JSON.parse(flags.details) : {}, ttlMinutes: flags.ttl ? Number(flags.ttl) : 60 }); say(`Approval ${a.id}: pending (${a.action})`); return true; }
    if (sub === 'list') { const rows = await store.list<any>('approval', args[1]); say(rows.length ? rows.map(a => `${a.id} ${a.status.padEnd(9)} ${a.action} requestedBy=${a.requestedBy}`).join('\n') : 'No approval requests.'); return true; }
    if (sub === 'show') { const a = await store.get<any>('approval', required(args[1], 'approval id')); if (!a) throw new Error('Approval not found.'); say(json(a)); return true; }
    if (sub === 'approve' || sub === 'reject') { const a = await engagements.decideApproval(required(args[1], 'approval id'), sub === 'approve' ? 'approved' : 'rejected', required(flags.actor, '--actor'), required(flags.reason, '--reason')); say(`Approval ${a.id}: ${a.status} by ${a.decidedBy}`); return true; }
    throw new Error('Usage: 0prompt approval request|list|show|approve|reject');
  }

  if (command === 'adapter') {
    const sub = args[0];
    if (sub === 'list') { say(adapters.list().map(x => `${x.name.padEnd(12)} ${x.active ? 'active-scan' : 'read-only'}  ${x.description}`).join('\n')); return true; }
    if (sub === 'show') { say(json(adapters.show(required(args[1], 'adapter name')))); return true; }
    if (sub === 'health' || sub === 'test') { say(json(await adapters.health(args[1]))); return true; }
    if (sub === 'run') {
      const name = required(args[1], 'adapter name') as AdapterName;
      const result = await adapters.run(name, { engagementId: required(args[2], 'engagement id'), target: flags.target, path: flags.path, approvalId: flags.approval, actor: flags.actor ?? 'operator', timeoutMs: flags['timeout-ms'] ? Number(flags['timeout-ms']) : undefined, signal });
      say(json(result)); if (result.status !== 'completed') throw new Error(`Adapter ${name} failed (${result.exitCode}).`); return true;
    }
    throw new Error('Usage: 0prompt adapter list|show|health|test|run');
  }

  if (command === 'browser') {
    const sub = args[0];
    if (sub === 'map') {
      const result = await new BrowserAssessment(store).map(required(args[1], 'engagement id'), required(args[2], 'URL'), { maxPages: flags['max-pages'] ? Number(flags['max-pages']) : 20, timeoutMs: flags['timeout-ms'] ? Number(flags['timeout-ms']) : 10_000, screenshots: Boolean(flags.screenshots), actor: flags.actor ?? 'operator', signal });
      say(`Mapped ${result.routes.length} route(s); captured ${result.requests.length} request(s).${result.budgetExceeded ? ' Request budget reached; further browser requests were blocked.' : ''}\nEvidence: ${result.networkEvidenceId}`); return true;
    }
    if (sub === 'sessions') { const rows = await store.list<any>('browser-map'); say(rows.map(x => `${x.engagementId} ${x.startUrl} pages=${x.routes.length} at=${x.completedAt}`).join('\n') || 'No browser maps.'); return true; }
    if (sub === 'routes') { const rows = await store.list<any>('browser-map', required(args[1], 'engagement id')); say(json(rows.flatMap(x => x.routes))); return true; }
    throw new Error('Usage: 0prompt browser map|routes|sessions');
  }

  if (command === 'emergency-stop') {
    const state = await engagements.emergencyStop(flags.actor ?? 'operator', flags.reason ?? 'Operator requested emergency stop.'); say(`Emergency stop active at ${state.stoppedAt}: ${state.reason}`); return true;
  }
  if (command === 'emergency-resume') {
    const ok = await engagements.clearEmergencyStop(required(flags.actor, '--actor')); say(ok ? 'Global emergency stop cleared. Engagements remain paused and must be resumed individually.' : 'Emergency stop was not active.'); return true;
  }
  if (command === 'reassess') {
    const rows = await store.list<any>('reassessment-job', args[0]); say(rows.length ? rows.map(j => `${j.id} ${j.status} ${j.reason}`).join('\n') : 'No reassessment jobs.'); return true;
  }
  return false;
}
