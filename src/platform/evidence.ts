import { createHash } from 'node:crypto';
import type { Storage } from '../storage/index.js';
import { id, now, redactDeep } from '../util.js';
import type { Engagement, EvidenceRecord, EvidenceType } from './types.js';
import { publishEvent } from './events.js';
import { KnowledgeGraph } from './graph.js';

function safeContent(content: unknown) {
  const redacted: string[] = [];
  const walk = (value: any, path = '$'): any => {
    if (Array.isArray(value)) return value.map((v, i) => walk(v, `${path}[${i}]`));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(value)) {
        if (/authorization|cookie|password|secret|api[-_]?key|token/i.test(key)) { out[key] = '[REDACTED]'; redacted.push(`${path}.${key}`); }
        else out[key] = walk(v, `${path}.${key}`);
      }
      return out;
    }
    if (typeof value === 'string') {
      const safe = redactDeep(value);
      if (safe !== value) redacted.push(path);
      return safe;
    }
    return value;
  };
  return { content: walk(content), redactions: redacted };
}

export class EvidenceManager {
  constructor(private readonly store: Storage) {}

  async add(engagementId: string, input: { type: EvidenceType; content: unknown; source: string; taskId?: string; findingId?: string }) {
    const engagement = await this.store.get<Engagement>('engagement', engagementId);
    if (!engagement) throw new Error(`No engagement "${engagementId}".`);
    const { content, redactions } = safeContent(input.content);
    const serialized = JSON.stringify(content);
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > engagement.rules.dataHandling.maxEvidenceBytes) throw new Error(`Evidence exceeds the ${engagement.rules.dataHandling.maxEvidenceBytes} byte Rules of Engagement limit.`);
    if (input.taskId) {
      const task = await this.store.get<any>('agent-task', input.taskId);
      if (!task || task.engagementId !== engagementId) throw new Error('Evidence task must belong to this engagement.');
    }
    if (input.findingId) {
      const finding = await this.store.get<any>('platform-finding', input.findingId);
      if (!finding || finding.engagementId !== engagementId) throw new Error('Evidence finding must belong to this engagement.');
    }
    const evidence: EvidenceRecord = {
      id: id('evd'), engagementId, taskId: input.taskId, findingId: input.findingId, type: input.type, content,
      sha256: createHash('sha256').update(serialized).digest('hex'), source: input.source, createdAt: now(), redactions, byteLength,
    };
    await this.store.put('evidence', evidence.id, evidence, engagementId, evidence.createdAt);
    const graph = new KnowledgeGraph(this.store, engagementId);
    const evidenceNode = await graph.upsertNode({ engagementId, kind: 'evidence', label: `${evidence.type} ${evidence.id}`, key: `evidence:${evidence.id}`, attributes: { sha256: evidence.sha256, source: evidence.source, findingId: evidence.findingId }, provenance: evidence.source, confidence: 1 });
    if (input.findingId) { const finding = await this.store.get<any>('platform-finding', input.findingId); if (finding) { const findingNode = await graph.upsertNode({ engagementId, kind: 'finding', label: finding.title, key: `finding:${finding.id}`, attributes: { state: finding.state, severity: finding.severity }, provenance: finding.discoveredBy, confidence: finding.confidence }); await graph.connect({ engagementId, from: findingNode.id, to: evidenceNode.id, relation: 'SUPPORTED_BY', attributes: {}, provenance: evidence.source, confidence: 1 }); } }
    engagement.evidenceIds.push(evidence.id); engagement.updatedAt = now();
    await this.store.put('engagement', engagement.id, engagement, engagement.id, engagement.updatedAt);
    await publishEvent(this.store, { engagementId, type: 'evidence.created', actor: input.source, entityId: evidence.id, idempotencyKey: `evidence.created:${evidence.id}`, payload: { type: input.type, sha256: evidence.sha256 } });
    return evidence;
  }

  async get(evidenceId: string) {
    const evidence = await this.store.get<EvidenceRecord>('evidence', evidenceId);
    if (!evidence) throw new Error(`No evidence "${evidenceId}".`);
    return evidence;
  }

  async list(engagementId: string) { return this.store.list<EvidenceRecord>('evidence', engagementId); }

  async verify(evidenceId: string) {
    const evidence = await this.get(evidenceId);
    const actual = createHash('sha256').update(JSON.stringify(evidence.content)).digest('hex');
    return { valid: actual === evidence.sha256, expected: evidence.sha256, actual, evidenceId };
  }
}
