import type { Storage } from '../storage/index.js';
import { id, now } from '../util.js';
import { publishEvent, scheduleReassessment } from './events.js';
import { EvidenceManager } from './evidence.js';
import type { Engagement, FindingRecord, FindingState } from './types.js';
import { KnowledgeGraph } from './graph.js';

const transitions: Record<FindingState, FindingState[]> = {
  discovered: ['suspected', 'rejected'], suspected: ['verification_pending', 'false_positive', 'unable_to_verify', 'rejected'],
  verification_pending: ['verified', 'unable_to_verify', 'false_positive', 'rejected'], verified: ['independently_reproduced', 'remediated', 'reopened'],
  independently_reproduced: ['remediated', 'reopened'], remediated: ['regression_detected', 'reopened'],
  rejected: ['reopened'], false_positive: ['reopened'], unable_to_verify: ['verification_pending', 'reopened'],
  reopened: ['suspected', 'verification_pending', 'rejected'], regression_detected: ['verification_pending', 'verified', 'remediated'],
};

export class VerificationService {
  private evidence: EvidenceManager;
  constructor(private readonly store: Storage) { this.evidence = new EvidenceManager(store); }

  async create(engagementId: string, input: { title: string; description: string; category: string; discoveredBy: string; severity?: FindingRecord['severity']; cwe?: string; cvss?: number; confidence?: number; assetId?: string; endpoint?: string; expected?: string; observed?: string; impact?: string; remediation?: string; evidenceIds?: string[]; legacyFindingId?: string; legacyStatus?: string }) {
    const engagement = await this.store.get<Engagement>('engagement', engagementId);
    if (!engagement) throw new Error(`No engagement "${engagementId}".`);
    for (const evidenceId of input.evidenceIds ?? []) {
      const ev = await this.evidence.get(evidenceId);
      if (ev.engagementId !== engagementId) throw new Error('Finding evidence must belong to the same engagement.');
      const valid = await this.evidence.verify(evidenceId);
      if (!valid.valid) throw new Error(`Evidence integrity failed for ${evidenceId}.`);
    }
    if (input.cvss !== undefined && (!Number.isFinite(input.cvss) || input.cvss < 0 || input.cvss > 10)) throw new Error('CVSS score must be between 0 and 10.');
    const finding: FindingRecord = {
      id: id('fnd'), engagementId, legacyFindingId: input.legacyFindingId, legacyStatus: input.legacyStatus, title: input.title, description: input.description, category: input.category, cwe: input.cwe, cvss: input.cvss,
      severity: input.severity ?? 'medium', confidence: Math.max(0, Math.min(1, input.confidence ?? 0.5)),
      assetId: input.assetId, endpoint: input.endpoint, discoveredBy: input.discoveredBy, evidenceIds: input.evidenceIds ?? [],
      expected: input.expected, observed: input.observed, impact: input.impact, remediation: input.remediation,
      state: input.evidenceIds?.length ? 'suspected' : 'discovered', regression: false,
      history: [{ to: input.evidenceIds?.length ? 'suspected' : 'discovered', by: input.discoveredBy, at: now(), evidenceIds: input.evidenceIds ?? [] }],
      createdAt: now(), updatedAt: now(),
    };
    if (!finding.title.trim()) throw new Error('Finding title is required.');
    await this.store.put('platform-finding', finding.id, finding, engagementId, finding.createdAt);
    const graph = new KnowledgeGraph(this.store, engagementId);
    const findingNode = await graph.upsertNode({ engagementId, kind: 'finding', label: finding.title, key: `finding:${finding.id}`, attributes: { state: finding.state, severity: finding.severity, category: finding.category }, provenance: finding.discoveredBy, confidence: finding.confidence });
    if (finding.assetId) { const asset = await graph.nodes('asset'); const assetNode = asset.find(n => n.id === finding.assetId || n.key === `asset:${finding.assetId}`); if (assetNode) await graph.connect({ engagementId, from: assetNode.id, to: findingNode.id, relation: 'AFFECTS', attributes: {}, provenance: finding.discoveredBy, confidence: finding.confidence }); }
    engagement.findingIds.push(finding.id); engagement.riskSummary.unverified++;
    engagement.updatedAt = now(); await this.store.put('engagement', engagement.id, engagement, engagement.id, engagement.updatedAt);
    await publishEvent(this.store, { engagementId, type: 'finding.discovered', actor: input.discoveredBy, entityId: finding.id, idempotencyKey: `finding.discovered:${finding.id}`, payload: { severity: finding.severity, state: finding.state } });
    return finding;
  }

  async get(findingId: string) {
    const finding = await this.store.get<FindingRecord>('platform-finding', findingId);
    if (!finding) throw new Error(`No platform finding "${findingId}".`);
    return finding;
  }

  async transition(findingId: string, next: FindingState, actor: string, note = '', evidenceIds: string[] = []) {
    const finding = await this.get(findingId);
    if (!transitions[finding.state].includes(next)) throw new Error(`Invalid finding transition ${finding.state} -> ${next}.`);
    if (next === 'verified' || next === 'independently_reproduced' || next === 'regression_detected') {
      if (!evidenceIds.length) throw new Error(`${next} requires fresh, hash-verified evidence.`);
      const lastVerification = [...finding.history].reverse().find(h => ['verified', 'independently_reproduced', 'verification_pending'].includes(h.to));
      for (const evidenceId of evidenceIds) {
        const ev = await this.evidence.get(evidenceId);
        if (lastVerification && Date.parse(ev.createdAt) <= Date.parse(lastVerification.at)) throw new Error('Verification requires fresh evidence created after the latest verification checkpoint.');
        if (finding.evidenceIds.includes(evidenceId)) throw new Error('Verification requires new evidence, not evidence already attached to the finding.');
        if (ev.engagementId !== finding.engagementId || ev.findingId && ev.findingId !== finding.id) throw new Error('Verification evidence is not associated with this finding.');
        if (!(await this.evidence.verify(evidenceId)).valid) throw new Error(`Evidence integrity failed for ${evidenceId}.`);
      }
    }
    if (next === 'independently_reproduced' && actor === finding.discoveredBy) throw new Error('Independent verification must be performed by a different operator or agent.');
    if (next === 'remediated' && !note.trim()) throw new Error('Remediation requires a fix reference or operator note.');
    const previous = finding.state;
    finding.state = next; finding.updatedAt = now(); finding.evidenceIds = [...new Set([...finding.evidenceIds, ...evidenceIds])];
    finding.regression = next === 'regression_detected';
    finding.history.push({ from: previous, to: next, by: actor, at: finding.updatedAt, note, evidenceIds });
    await this.store.put('platform-finding', finding.id, finding, finding.engagementId, finding.updatedAt);
    const graph = new KnowledgeGraph(this.store, finding.engagementId);
    const findingNode = await graph.upsertNode({ engagementId: finding.engagementId, kind: 'finding', label: finding.title, key: `finding:${finding.id}`, attributes: { state: finding.state, severity: finding.severity, category: finding.category, regression: finding.regression }, provenance: actor, confidence: finding.confidence });
    for (const evidenceId of evidenceIds) { const evidenceNode = await graph.upsertNode({ engagementId: finding.engagementId, kind: 'evidence', label: evidenceId, key: `evidence:${evidenceId}`, attributes: {}, provenance: actor, confidence: 1 }); await graph.connect({ engagementId: finding.engagementId, from: findingNode.id, to: evidenceNode.id, relation: 'VERIFIED_BY', attributes: { state: next }, provenance: actor, confidence: 1 }); }
    const e = await this.store.get<Engagement>('engagement', finding.engagementId);
    if (e) {
      const counts = { critical: 0, high: 0, medium: 0, low: 0, unverified: 0 };
      const allFindings = await this.store.list<FindingRecord>('platform-finding', finding.engagementId);
      for (const item of allFindings) {
        if (item.state === 'verified' || item.state === 'independently_reproduced') {
          const key = item.severity === 'informational' ? 'low' : item.severity;
          counts[key]++;
        } else if (['discovered', 'suspected', 'verification_pending', 'unable_to_verify', 'reopened', 'regression_detected'].includes(item.state)) {
          counts.unverified++;
        }
      }
      e.riskSummary = counts;
      e.updatedAt = now(); await this.store.put('engagement', e.id, e, e.id, e.updatedAt);
    }
    const type = next === 'verified' || next === 'independently_reproduced' ? 'finding.verified'
      : next === 'rejected' || next === 'false_positive' ? 'finding.rejected'
      : next === 'remediated' ? 'finding.remediated'
      : next === 'regression_detected' ? 'finding.regression_detected' : 'finding.discovered';
    const event = await publishEvent(this.store, { engagementId: finding.engagementId, type, actor, entityId: finding.id, idempotencyKey: `finding.transition:${finding.id}:${finding.history.length}`, payload: { from: previous, to: next, evidenceIds } });
    if (next === 'regression_detected' || next === 'verified') await scheduleReassessment(this.store, event, `Finding ${finding.id} changed to ${next}.`);
    return finding;
  }

  async list(engagementId: string) { return this.store.list<FindingRecord>('platform-finding', engagementId); }
  async history(findingId: string) { return (await this.get(findingId)).history; }
}
