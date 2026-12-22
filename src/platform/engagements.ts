import type { Storage } from '../storage/index.js';
import { id, now } from '../util.js';
import { defaultRules, enforcePolicy, validateRules } from './policy.js';
import { publishEvent } from './events.js';
import type { AgentProfile, AgentTask, ApprovalRequest, Engagement, EngagementStatus, Objective, RulesOfEngagement } from './types.js';
import { KnowledgeGraph } from './graph.js';

const transitions: Record<EngagementStatus, EngagementStatus[]> = {
  draft: ['ready', 'cancelled'], ready: ['running', 'cancelled'], running: ['paused', 'stopped', 'cancelled'],
  paused: ['running', 'stopped', 'cancelled'], stopped: ['archived'], cancelled: ['archived'], archived: [],
};

export class EngagementService {
  constructor(private readonly store: Storage) {}

  async create(input: { name: string; description?: string; owner?: string; targets?: string[] }) {
    const name = input.name.trim();
    if (!name) throw new Error('Engagement name is required.');
    const targets = [...new Set((input.targets ?? []).map(x => x.trim()).filter(Boolean))];
    const engagement: Engagement = {
      id: id('eng'), name, description: input.description ?? '', owner: input.owner ?? 'local-operator',
      createdAt: now(), updatedAt: now(), status: 'draft', targets, rules: defaultRules(targets),
      objectiveIds: [], assetIds: [], taskIds: [], findingIds: [], evidenceIds: [],
      riskSummary: { critical: 0, high: 0, medium: 0, low: 0, unverified: 0 },
      progress: { objectivesCompleted: 0, objectivesTotal: 0, tasksCompleted: 0, tasksTotal: 0 },
      runtime: { accumulatedSeconds: 0 },
    };
    const errors = validateRules(engagement.rules);
    // An engagement may be created without a target, but it cannot be started until scope exists.
    if (targets.length && errors.length) throw new Error(errors.join('; '));
    await this.store.put('engagement', engagement.id, engagement, engagement.id, engagement.createdAt);
    await new KnowledgeGraph(this.store, engagement.id).upsertNode({ engagementId: engagement.id, kind: 'engagement', label: engagement.name, key: `engagement:${engagement.id}`, attributes: { status: engagement.status, owner: engagement.owner }, provenance: 'operator', confidence: 1 });
    await publishEvent(this.store, { engagementId: engagement.id, type: 'engagement.created', actor: engagement.owner, entityId: engagement.id, idempotencyKey: `engagement.created:${engagement.id}`, payload: { name, targetCount: targets.length } });
    return engagement;
  }

  async get(id_: string) {
    const e = await this.store.get<Engagement>('engagement', id_);
    if (!e) throw new Error(`No engagement "${id_}".`);
    return e;
  }

  async list() { return this.store.list<Engagement>('engagement'); }

  async updateRules(id_: string, rules: RulesOfEngagement) {
    const e = await this.get(id_);
    if (!['draft', 'ready', 'paused'].includes(e.status)) throw new Error(`Rules of Engagement cannot be changed while an engagement is ${e.status}.`);
    const errors = validateRules(rules);
    if (errors.length) throw new Error(`Invalid Rules of Engagement: ${errors.join('; ')}`);
    e.rules = rules; e.targets = [...new Set([...rules.authorizedTargets, ...rules.allowedDomains, ...rules.allowedUrls, ...rules.allowedIpRanges])]; e.updatedAt = now();
    e.status = 'ready';
    await this.store.put('engagement', e.id, e, e.id, e.updatedAt);
    await publishEvent(this.store, { engagementId: e.id, type: 'objective.updated', actor: 'operator', entityId: e.id, idempotencyKey: `roe.updated:${e.id}:${e.updatedAt}`, payload: { kind: 'rules-of-engagement' } });
    return e;
  }

  async transition(id_: string, next: EngagementStatus, actor = 'operator') {
    const e = await this.get(id_);
    const previousStatus = e.status;
    if (!transitions[e.status].includes(next)) throw new Error(`Invalid engagement transition: ${e.status} -> ${next}.`);
    if (next === 'running') {
      const errors = validateRules(e.rules);
      if (errors.length) throw new Error(`Engagement cannot start: ${errors.join('; ')}`);
      if (!e.targets.length) throw new Error('At least one explicitly authorized target is required before starting.');
      if (await this.store.get<any>('platform-state', 'global') && (await this.store.get<any>('platform-state', 'global'))?.emergencyStop) throw new Error('Global emergency stop is active.');
    }
    const transitionAt = now();
    e.runtime ??= { accumulatedSeconds: 0 };
    if (next === 'running') e.runtime = { ...e.runtime, runningSince: transitionAt };
    else if (e.runtime.runningSince && ['paused', 'stopped', 'cancelled', 'archived'].includes(next)) {
      e.runtime.accumulatedSeconds += Math.max(0, (Date.parse(transitionAt) - Date.parse(e.runtime.runningSince)) / 1000);
      e.runtime.runningSince = undefined;
    }
    e.status = next; e.updatedAt = transitionAt;
    await this.store.put('engagement', e.id, e, e.id, e.updatedAt);
    const eventType = next === 'running' ? (previousStatus === 'paused' ? 'engagement.resumed' : 'engagement.started')
      : next === 'paused' ? 'engagement.paused' : next === 'stopped' || next === 'cancelled' ? 'engagement.stopped'
      : next === 'archived' ? 'engagement.archived' : 'engagement.created';
    await publishEvent(this.store, { engagementId: e.id, type: eventType, actor, entityId: e.id, idempotencyKey: `engagement.${next}:${e.id}:${e.updatedAt}`, payload: { status: next } });
    if (next === 'running') {
      for (const t of await this.store.list<AgentTask>('agent-task', e.id)) if (t.status === 'queued' || t.status === 'blocked') { t.status = 'queued'; t.updatedAt = now(); await this.store.put('agent-task', t.id, t, e.id, t.updatedAt); }
    }
    return e;
  }

  async createObjective(engagementId: string, input: Partial<Objective> & { name: string }) {
    const e = await this.get(engagementId);
    if (e.status === 'archived' || e.status === 'cancelled') throw new Error(`Cannot add objectives to a ${e.status} engagement.`);
    const dependencies = input.dependencies ?? [];
    for (const dep of dependencies) {
      const o = await this.store.get<Objective>('objective', dep);
      if (!o || o.engagementId !== engagementId) throw new Error(`Objective dependency "${dep}" is missing or belongs to another engagement.`);
    }
    const objective: Objective = {
      id: id('obj'), engagementId, name: input.name.trim(), description: input.description ?? '', category: input.category ?? 'discovery',
      priority: input.priority ?? 50, targetAssets: input.targetAssets ?? [], assignedAgents: input.assignedAgents ?? [],
      requiredCapabilities: input.requiredCapabilities ?? [], successCriteria: input.successCriteria ?? [], failureCriteria: input.failureCriteria ?? [],
      dependencies, status: dependencies.length ? 'pending' : 'ready', progress: 0, evidenceIds: [], createdAt: now(), updatedAt: now(),
    };
    if (!objective.name) throw new Error('Objective name is required.');
    await this.store.put('objective', objective.id, objective, engagementId, objective.createdAt);
    const graph = new KnowledgeGraph(this.store, engagementId);
    const objectiveNode = await graph.upsertNode({ engagementId, kind: 'objective', label: objective.name, key: `objective:${objective.id}`, attributes: { status: objective.status, priority: objective.priority, successCriteria: objective.successCriteria }, provenance: 'operator', confidence: 1 });
    const engagementNode = await graph.upsertNode({ engagementId, kind: 'engagement', label: e.name, key: `engagement:${e.id}`, attributes: { status: e.status }, provenance: '0prompt', confidence: 1 });
    await graph.connect({ engagementId, from: engagementNode.id, to: objectiveNode.id, relation: 'CONTAINS', attributes: {}, provenance: '0prompt', confidence: 1 });
    for (const dep of objective.dependencies) { const depNode = await graph.upsertNode({ engagementId, kind: 'objective', label: dep, key: `objective:${dep}`, attributes: {}, provenance: 'objective-dependency', confidence: 1 }); await graph.connect({ engagementId, from: objectiveNode.id, to: depNode.id, relation: 'DEPENDS_ON', attributes: {}, provenance: 'operator', confidence: 1 }); }
    e.objectiveIds.push(objective.id); e.progress.objectivesTotal++; e.updatedAt = now();
    await this.store.put('engagement', e.id, e, e.id, e.updatedAt);
    await publishEvent(this.store, { engagementId, type: 'objective.created', actor: 'operator', entityId: objective.id, idempotencyKey: `objective.created:${objective.id}`, payload: { name: objective.name, dependencies } });
    return objective;
  }

  async objectives(engagementId: string) { return this.store.list<Objective>('objective', engagementId); }

  async createTask(engagementId: string, input: Partial<AgentTask> & { title: string; agentId: string; capability: string }) {
    const e = await this.get(engagementId);
    if (e.status === 'archived' || e.status === 'cancelled' || e.status === 'stopped') throw new Error(`Cannot queue tasks for a ${e.status} engagement.`);
    if (input.objectiveId) {
      const objective = await this.store.get<Objective>('objective', input.objectiveId);
      if (!objective || objective.engagementId !== engagementId) throw new Error('Task objective must belong to this engagement.');
    }
    const profile = await this.store.get<AgentProfile>('agent-profile', input.agentId);
    if (!profile || profile.status === 'offline') throw new Error(`Agent "${input.agentId}" is not registered and healthy. Register it with ` + '`0prompt agent register`' + ` first.`);
    if (!profile.capabilities.includes(input.capability)) throw new Error(`Agent "${input.agentId}" does not declare capability "${input.capability}".`);
    const actionClass = input.actionClass ?? 'discovery';
    const timeoutSeconds = input.timeoutSeconds ?? 300, maxAttempts = input.maxAttempts ?? 2;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3600) throw new Error('Task timeout must be an integer from 1 to 3600 seconds.');
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) throw new Error('Task maxAttempts must be an integer from 1 to 5.');
    if (!profile.permissions.includes('*') && !profile.permissions.includes(actionClass)) throw new Error(`Agent "${input.agentId}" does not have permission "${actionClass}".`);
    const task: AgentTask = {
      id: id('task'), engagementId, objectiveId: input.objectiveId, title: input.title.trim(), description: input.description ?? '',
      agentId: input.agentId, capability: input.capability, target: input.target, input: input.input ?? {}, actionClass: input.actionClass ?? 'discovery',
      approvalId: input.approvalId, status: 'queued', priority: input.priority ?? 50, dependencies: input.dependencies ?? [], attempt: 0, maxAttempts,
      timeoutSeconds, createdAt: now(), updatedAt: now(),
    };
    if (!task.title) throw new Error('Task title is required.');
    for (const dep of task.dependencies) {
      const d = await this.store.get<AgentTask>('agent-task', dep);
      if (!d || d.engagementId !== engagementId) throw new Error(`Task dependency "${dep}" is missing or belongs to another engagement.`);
    }
    await this.store.put('agent-task', task.id, task, engagementId, task.createdAt);
    const graph = new KnowledgeGraph(this.store, engagementId);
    const taskNode = await graph.upsertNode({ engagementId, kind: 'task', label: task.title, key: `task:${task.id}`, attributes: { agentId: task.agentId, capability: task.capability, status: task.status }, provenance: '0prompt', confidence: 1 });
    if (task.objectiveId) { const objNode = await graph.upsertNode({ engagementId, kind: 'objective', label: task.objectiveId, key: `objective:${task.objectiveId}`, attributes: {}, provenance: '0prompt', confidence: 1 }); await graph.connect({ engagementId, from: objNode.id, to: taskNode.id, relation: 'ASSESSED_BY', attributes: {}, provenance: '0prompt', confidence: 1 }); }
    e.taskIds.push(task.id); e.progress.tasksTotal++; e.updatedAt = now();
    await this.store.put('engagement', e.id, e, e.id, e.updatedAt);
    await publishEvent(this.store, { engagementId, type: 'agent.task.created', actor: 'operator', entityId: task.id, idempotencyKey: `agent.task.created:${task.id}`, payload: { title: task.title, capability: task.capability } });
    return task;
  }

  async claimNextTask(engagementId: string, workerId: string, leaseSeconds = 60) {
    const e = await this.get(engagementId);
    if (e.status !== 'running') return undefined;
    // The per-engagement lease serializes claims across processes, so maxConcurrency is enforced globally.
    if (!await this.store.get('task-lock', engagementId)) await this.store.put('task-lock', engagementId, { status: 'queued' }, engagementId);
    const lockAt = now();
    const lock = await this.store.claim('task-lock', engagementId, { workerId, leaseUntil: new Date(Date.now() + 10_000).toISOString(), at: lockAt });
    if (!lock) return undefined;
    try {
      const current = (await this.store.list<AgentTask>('agent-task', engagementId));
      const running = current.filter(t => t.status === 'running' && t.leaseUntil && Date.parse(t.leaseUntil) > Date.now()).length;
      if (running >= e.rules.budget.maxConcurrency) return undefined;
      const tasks = current.sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
      for (const task of tasks) {
        const profile = await this.store.get<AgentProfile>('agent-profile', task.agentId);
        if (!profile || profile.status !== 'healthy' || workerId !== task.agentId) continue;
        if (!profile.capabilities.includes(task.capability) || (!profile.permissions.includes('*') && !profile.permissions.includes(task.actionClass))) continue;
        const activeForAgent = current.filter(t => t.agentId === task.agentId && t.status === 'running' && t.leaseUntil && Date.parse(t.leaseUntil) > Date.now()).length;
        if (activeForAgent >= profile.maxConcurrency) continue;
        const expired = task.status === 'running' && (!task.leaseUntil || Date.parse(task.leaseUntil) < Date.now());
        if (!['queued', 'blocked'].includes(task.status) && !expired) continue;
        let dependenciesReady = true;
        for (const dep of task.dependencies) if ((await this.store.get<AgentTask>('agent-task', dep))?.status !== 'completed') dependenciesReady = false;
        if (!dependenciesReady) { task.status = 'blocked'; await this.store.put('agent-task', task.id, task, engagementId, now()); continue; }
        if (task.status === 'blocked') { task.status = 'queued'; await this.store.put('agent-task', task.id, task, engagementId, now()); }
        const approval = task.approvalId ? await this.store.get<any>('approval', task.approvalId) : undefined;
        try {
          const active = task.actionClass === 'active-scan';
          await enforcePolicy(e, { url: task.target, category: active ? 'active' : task.actionClass, action: task.actionClass, active, approvalId: task.approvalId, actor: workerId }, approval);
        } catch (error) {
          task.status = 'blocked'; task.error = (error as Error).message; task.updatedAt = now();
          await this.store.put('agent-task', task.id, task, engagementId, task.updatedAt);
          continue;
        }
        const at = now();
        const claimed = await this.store.claim('agent-task', task.id, { workerId, leaseUntil: new Date(Date.now() + Math.max(5, leaseSeconds) * 1000).toISOString(), at });
        if (!claimed) continue;
        await publishEvent(this.store, { engagementId, type: 'agent.task.started', actor: workerId, entityId: task.id, idempotencyKey: `agent.task.started:${task.id}:${claimed.attempt}`, payload: { workerId, attempt: claimed.attempt } });
        return claimed as AgentTask;
      }
      return undefined;
    } finally {
      await this.store.put('task-lock', engagementId, { status: 'queued', releasedAt: now() }, engagementId, now());
    }
  }

  async finishTask(taskId: string, workerId: string, result: unknown, error?: string) {
    const task = await this.store.get<AgentTask>('agent-task', taskId);
    if (!task) throw new Error(`No task "${taskId}".`);
    if (task.status !== 'running' || task.leaseOwner !== workerId) throw new Error('Task lease mismatch; only the current worker can complete this task.');
    task.result = result; task.error = error; task.status = error ? (task.attempt < task.maxAttempts ? 'queued' : 'failed') : 'completed';
    task.leaseOwner = undefined; task.leaseUntil = undefined; task.updatedAt = now();
    await this.store.put('agent-task', task.id, task, task.engagementId, task.updatedAt);
    const graph = new KnowledgeGraph(this.store, task.engagementId);
    const taskNode = await graph.upsertNode({ engagementId: task.engagementId, kind: 'task', label: task.title, key: `task:${task.id}`, attributes: { agentId: task.agentId, capability: task.capability, status: task.status, error: task.error }, provenance: workerId, confidence: 1 });
    if (task.objectiveId) { const obj = await graph.upsertNode({ engagementId: task.engagementId, kind: 'objective', label: task.objectiveId, key: `objective:${task.objectiveId}`, attributes: {}, provenance: '0prompt', confidence: 1 }); await graph.connect({ engagementId: task.engagementId, from: obj.id, to: taskNode.id, relation: 'ASSESSED_BY', attributes: {}, provenance: workerId, confidence: 1 }); }
    const e = await this.get(task.engagementId);
    if (!error || task.status === 'failed') {
      if (!error && e.progress.tasksCompleted < e.progress.tasksTotal) e.progress.tasksCompleted++;
      e.updatedAt = now(); await this.store.put('engagement', e.id, e, e.id, e.updatedAt);
    }
    await publishEvent(this.store, { engagementId: task.engagementId, type: error ? 'agent.task.failed' : 'agent.task.completed', actor: workerId, entityId: task.id, idempotencyKey: `agent.task.result:${task.id}:${task.attempt}`, payload: { status: task.status, error } });
    return task;
  }

  async cancelTask(taskId: string, workerId: string, reason: string) {
    const task = await this.store.get<AgentTask>('agent-task', taskId);
    if (!task) throw new Error(`No task "${taskId}".`);
    if (task.status !== 'running' || task.leaseOwner !== workerId) throw new Error('Task lease mismatch; only the current worker can cancel this task.');
    task.status = 'cancelled'; task.error = reason; task.leaseOwner = undefined; task.leaseUntil = undefined; task.updatedAt = now();
    await this.store.put('agent-task', task.id, task, task.engagementId, task.updatedAt);
    await publishEvent(this.store, { engagementId: task.engagementId, type: 'agent.task.cancelled', actor: workerId, entityId: task.id, idempotencyKey: `agent.task.cancelled:${task.id}:${task.attempt}`, payload: { status: task.status, reason } });
    return task;
  }

  async requestApproval(engagementId: string, input: { action: string; requestedBy: string; taskId?: string; details?: Record<string, unknown>; ttlMinutes?: number }) {
    const e = await this.get(engagementId);
    if (input.taskId) {
      const t = await this.store.get<AgentTask>('agent-task', input.taskId);
      if (!t || t.engagementId !== engagementId) throw new Error('Approval task must belong to this engagement.');
    }
    const approval: ApprovalRequest = {
      id: id('apr'), engagementId, taskId: input.taskId, action: input.action, details: input.details ?? {}, requestedBy: input.requestedBy,
      status: 'pending', createdAt: now(), expiresAt: new Date(Date.now() + (input.ttlMinutes ?? 60) * 60_000).toISOString(),
    };
    await this.store.put('approval', approval.id, approval, engagementId, approval.createdAt);
    await publishEvent(this.store, { engagementId, type: 'approval.requested', actor: input.requestedBy, entityId: approval.id, idempotencyKey: `approval.requested:${approval.id}`, payload: { action: input.action, taskId: input.taskId } });
    return approval;
  }

  async decideApproval(approvalId: string, decision: 'approved' | 'rejected', actor: string, reason: string) {
    const approval = await this.store.get<ApprovalRequest>('approval', approvalId);
    if (!approval) throw new Error(`No approval "${approvalId}".`);
    if (approval.status !== 'pending') throw new Error(`Approval is already ${approval.status}.`);
    if (Date.parse(approval.expiresAt) < Date.now()) { approval.status = 'expired'; await this.store.put('approval', approval.id, approval, approval.engagementId); throw new Error('Approval request expired.'); }
    if (approval.requestedBy === actor) throw new Error('The requester cannot approve their own request.');
    if (!reason.trim()) throw new Error('A decision reason is required.');
    approval.status = decision; approval.decidedBy = actor; approval.reason = reason; approval.decidedAt = now();
    await this.store.put('approval', approval.id, approval, approval.engagementId, approval.decidedAt);
    await publishEvent(this.store, { engagementId: approval.engagementId, type: decision === 'approved' ? 'approval.granted' : 'approval.rejected', actor, entityId: approval.id, idempotencyKey: `approval.decision:${approval.id}`, payload: { decision, reason } });
    return approval;
  }

  async emergencyStop(actor: string, reason: string) {
    const state = { emergencyStop: true, actor, reason, stoppedAt: now() };
    await this.store.put('platform-state', 'global', state, 'global', state.stoppedAt);
    for (const e of await this.list()) {
      if (e.status === 'running') await this.transition(e.id, 'paused', actor);
      for (const task of await this.store.list<AgentTask>('agent-task', e.id)) {
        if (task.status === 'queued' || task.status === 'running') { task.status = 'cancelled'; task.leaseOwner = undefined; task.leaseUntil = undefined; task.updatedAt = now(); await this.store.put('agent-task', task.id, task, e.id, task.updatedAt); }
      }
    }
    await publishEvent(this.store, { type: 'emergency.stop', actor, idempotencyKey: `emergency.stop:${state.stoppedAt}`, payload: state });
    return state;
  }

  async clearEmergencyStop(actor: string) {
    const state = await this.store.get<any>('platform-state', 'global');
    if (!state?.emergencyStop) return false;
    await this.store.put('platform-state', 'global', { emergencyStop: false, clearedBy: actor, clearedAt: now(), previous: state }, 'global');
    return true;
  }
}
