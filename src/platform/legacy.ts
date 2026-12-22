import type { Storage } from '../storage/index.js';
import type { Finding as LegacyFinding } from '../types.js';
import { oneLine, redactDeep } from '../util.js';
import { KnowledgeGraph } from './graph.js';
import { isUrlInScope } from './policy.js';
import { VerificationService } from './verification.js';
import type { Engagement, KnowledgeNode } from './types.js';

function normalizeSeverity(value: string): 'informational' | 'low' | 'medium' | 'high' | 'critical' {
  const severity = String(value ?? '').toLowerCase();
  if (severity === 'critical') return 'critical';
  if (severity === 'high') return 'high';
  if (severity === 'medium') return 'medium';
  if (severity === 'low') return 'low';
  return 'informational';
}

/**
 * Explicit bridge from the original finding store into the engagement platform.
 * Legacy statuses are retained as provenance only: they are never promoted to a
 * verified platform finding without new evidence collected in the engagement.
 */
export async function importLegacyFindings(store: Storage, engagementId: string) {
  const engagement = await store.get<Engagement>('engagement', engagementId);
  if (!engagement) throw new Error(`No engagement "${engagementId}".`);
  const legacy = await store.list<LegacyFinding>('finding');
  const current = await store.list<any>('platform-finding', engagementId);
  const known = new Set(current.map(f => f.legacyFindingId).filter(Boolean));
  const verification = new VerificationService(store);
  const graph = new KnowledgeGraph(store, engagementId);
  const imported: string[] = [], skippedOutOfScope: string[] = [], skippedDuplicate: string[] = [];

  for (const old of legacy) {
    if (known.has(old.id)) { skippedDuplicate.push(old.id); continue; }
    if (!old.target || !isUrlInScope(old.target, engagement.rules)) { skippedOutOfScope.push(old.id); continue; }

    // Deliberately exclude transcript, response and test-case content. These may
    // contain prompt payloads or sensitive application data and aren't required
    // to preserve the finding's high-level security signal.
    const oldStatus = String(old.status ?? 'unknown');
    const safeActual = oneLine(String(old.actual ?? ''), 500);
    const safeExpected = oneLine(String(old.expected ?? ''), 300);
    const note = oneLine(String(old.assessment ?? ''), 300);
    const title = `LLM ${String(old.category)}: ${oneLine(String(old.technique ?? 'security behavior'), 100)}`;
    const finding = await verification.create(engagementId, {
      title,
      description: `Imported from legacy finding ${old.id}. Legacy status: ${oldStatus}. This record is a lead for re-assessment, not a platform verification. ${note}`.trim(),
      category: `llm-${String(old.category).toLowerCase()}`,
      discoveredBy: 'legacy-import',
      severity: normalizeSeverity(old.severity),
      confidence: Math.max(0, Math.min(1, Number(old.confidence) || 0)),
      endpoint: old.target,
      expected: safeExpected || undefined,
      observed: safeActual || undefined,
      remediation: old.remediationNotes ? oneLine(old.remediationNotes, 500) : undefined,
      legacyFindingId: old.id,
      legacyStatus: oldStatus,
    });
    imported.push(finding.id);
    known.add(old.id);

    const sourceNode = await graph.upsertNode({
      engagementId,
      kind: 'assessment',
      label: `Legacy assessment ${old.id}`,
      key: `legacy-finding:${old.id}`,
      attributes: redactDeep({ legacyId: old.id, legacyStatus: oldStatus, category: old.category, technique: oneLine(String(old.technique ?? ''), 120), sessionId: old.sessionId, occurrences: old.occurrences, owaspLlm: old.owaspLlm, mitreAtlas: old.mitreAtlas, legacyTimestamp: old.at }),
      provenance: 'legacy-import',
      confidence: 0.5,
    });
    const findingNode = (await graph.nodes('finding')).find(n => n.key === `finding:${finding.id}`);
    if (findingNode) await graph.connect({ engagementId, from: findingNode.id, to: sourceNode.id, relation: 'DERIVED_FROM', attributes: { legacyStatus: oldStatus }, provenance: 'legacy-import', confidence: 1 });
  }

  return { imported: imported.length, importedIds: imported, skippedOutOfScope: skippedOutOfScope.length, skippedDuplicate: skippedDuplicate.length };
}

/** Explicitly associate one legacy exploratory graph session with an engagement. */
export async function importLegacyAttackGraph(store: Storage, engagementId: string, sessionId: string) {
  const engagement = await store.get<Engagement>('engagement', engagementId);
  if (!engagement) throw new Error(`No engagement "${engagementId}".`);
  if (!sessionId.trim()) throw new Error('A legacy graph session id is required.');
  const snapshot = await store.get<any>('attack-graph', sessionId);
  if (!snapshot || snapshot.sessionId !== sessionId || !Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.edges)) {
    throw new Error(`No valid legacy attack graph for session "${sessionId}".`);
  }
  if (snapshot.nodes.length > 5000 || snapshot.edges.length > 20000) throw new Error('Legacy graph exceeds import limits (5,000 nodes / 20,000 edges).');
  const graph = new KnowledgeGraph(store, engagementId);
  const mapped = new Map<string, KnowledgeNode>();
  const kindMap: Record<string, KnowledgeNode['kind']> = {
    objective: 'objective', surface: 'endpoint', hypothesis: 'vulnerability', canary_check: 'assessment', finding: 'finding', pivot: 'technology',
  };
  for (const old of snapshot.nodes) {
    if (!old?.id || typeof old.label !== 'string') continue;
    const safeMeta: Record<string, unknown> = {};
    if (old.meta && typeof old.meta === 'object' && !Array.isArray(old.meta)) {
      for (const [key, value] of Object.entries(old.meta as Record<string, unknown>)) {
        if (/authorization|cookie|password|secret|token|credential|response|transcript|prompt/i.test(key)) continue;
        if (typeof value === 'string') safeMeta[key] = oneLine(value, 200);
        else if (typeof value === 'number' || typeof value === 'boolean' || value === null) safeMeta[key] = value;
      }
    }
    const node = await graph.upsertNode({
      engagementId,
      kind: kindMap[String(old.kind)] ?? 'assessment',
      label: oneLine(old.label, 180),
      key: `legacy-attack:${sessionId}:${old.id}`,
      attributes: redactDeep({ legacySessionId: sessionId, legacyNodeId: old.id, stage: old.stage, cost: Number(old.cost) || 0, gain: Number(old.gain) || 0, roi: Number(old.roi) || 0, meta: safeMeta }),
      provenance: `legacy-attack-graph:${sessionId}`,
      confidence: 0.5,
    });
    mapped.set(String(old.id), node);
  }
  const relationMap: Record<string, 'DISCOVERED_BY' | 'DERIVED_FROM' | 'CONNECTS_TO' | 'VERIFIED_BY' | 'ASSOCIATED_WITH'> = {
    discovered: 'DISCOVERED_BY', led_to: 'DERIVED_FROM', pivoted_from: 'CONNECTS_TO', verified_by: 'VERIFIED_BY', blocked_by: 'ASSOCIATED_WITH',
  };
  let edges = 0;
  for (const old of snapshot.edges) {
    const from = mapped.get(String(old.from)), to = mapped.get(String(old.to));
    const relation = relationMap[String(old.relation)];
    if (!from || !to || !relation) continue;
    await graph.connect({ engagementId, from: from.id, to: to.id, relation, attributes: { legacySessionId: sessionId }, provenance: `legacy-attack-graph:${sessionId}`, confidence: 0.5 });
    edges++;
  }
  // The explicit operator-selected import is recorded as an assessment node
  // linked to the engagement; no legacy edge can connect to another engagement.
  const engagementNode = await graph.upsertNode({ engagementId, kind: 'engagement', label: engagement.name, key: `engagement:${engagement.id}`, attributes: { status: engagement.status }, provenance: '0prompt', confidence: 1 });
  const sessionNode = await graph.upsertNode({ engagementId, kind: 'assessment', label: `Imported legacy graph ${sessionId}`, key: `legacy-attack-session:${sessionId}`, attributes: { sessionId, nodes: mapped.size, edges }, provenance: 'legacy-import', confidence: 1 });
  await graph.connect({ engagementId, from: engagementNode.id, to: sessionNode.id, relation: 'CONTAINS', attributes: {}, provenance: 'legacy-import', confidence: 1 });
  return { nodes: mapped.size, edges };
}
