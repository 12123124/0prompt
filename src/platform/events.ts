import { createHash } from 'node:crypto';
import type { Storage } from '../storage/index.js';
import { id, now } from '../util.js';
import type { SecurityEvent } from './types.js';

export type PlatformEventType =
  | 'engagement.created' | 'engagement.started' | 'engagement.paused' | 'engagement.resumed' | 'engagement.stopped' | 'engagement.archived'
  | 'objective.created' | 'objective.updated' | 'objective.completed'
  | 'asset.discovered' | 'asset.scope_checked' | 'asset.updated'
  | 'agent.task.created' | 'agent.task.started' | 'agent.task.completed' | 'agent.task.failed' | 'agent.task.cancelled'
  | 'adapter.execution.started' | 'adapter.execution.completed' | 'adapter.execution.failed'
  | 'evidence.created' | 'evidence.verified'
  | 'finding.discovered' | 'finding.verified' | 'finding.rejected' | 'finding.remediated' | 'finding.regression_detected'
  | 'approval.requested' | 'approval.granted' | 'approval.rejected'
  | 'reassessment.scheduled' | 'reassessment.completed' | 'emergency.stop';

export async function publishEvent(
  store: Storage,
  event: Omit<SecurityEvent, 'id' | 'createdAt'> & { id?: string; createdAt?: string },
): Promise<SecurityEvent> {
  const key = event.idempotencyKey.trim();
  if (!key) throw new Error('Security events require an idempotency key.');
  const existing = (await store.list<SecurityEvent>('security-event', event.engagementId)).find(x => x.idempotencyKey === key);
  const stableId = `evt_${createHash('sha256').update(`${event.engagementId ?? 'global'}:${key}`).digest('hex').slice(0, 24)}`;
  const saved: SecurityEvent = existing ?? { ...event, id: event.id ?? stableId, createdAt: event.createdAt ?? now() };
  if (!existing) await store.put('security-event', saved.id, saved, saved.engagementId ?? 'global', saved.createdAt);
  if (['asset.discovered', 'finding.verified', 'finding.remediated', 'finding.regression_detected', 'evidence.created', 'objective.updated'].includes(saved.type)) {
    await scheduleReassessment(store, saved, `Event ${saved.type} requires relevant reassessment.`);
  }
  return saved;
}

export async function scheduleReassessment(store: Storage, event: SecurityEvent, reason: string) {
  if (!event.engagementId) return undefined;
  const existing = (await store.list<any>('reassessment-job', event.engagementId))
    .find(x => x.triggerEventId === event.id && x.status !== 'failed');
  if (existing) return existing;
  const job = { id: id('ras'), engagementId: event.engagementId, triggerEventId: event.id, reason, status: 'queued' as const, createdAt: now(), updatedAt: now() };
  await store.put('reassessment-job', job.id, job, job.engagementId, job.createdAt);
  await publishEvent(store, {
    engagementId: job.engagementId, type: 'reassessment.scheduled', actor: 'system', entityId: job.id,
    idempotencyKey: `reassessment:${event.id}`, payload: { reason, triggerEventId: event.id },
  });
  return job;
}

export async function listEvents(store: Storage, engagementId?: string) {
  return store.list<SecurityEvent>('security-event', engagementId ?? 'global');
}
