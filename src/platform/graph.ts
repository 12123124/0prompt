import type { Storage } from '../storage/index.js';
import { id, now } from '../util.js';
import type { KnowledgeEdge, KnowledgeNode } from './types.js';

export class KnowledgeGraph {
  constructor(private readonly store: Storage, public readonly engagementId: string) {}

  async upsertNode(input: Omit<KnowledgeNode, 'id' | 'createdAt' | 'updatedAt'>) {
    if (input.confidence < 0 || input.confidence > 1) throw new Error('Graph confidence must be between 0 and 1.');
    const prior = (await this.store.list<KnowledgeNode>('knowledge-node', this.engagementId)).find(n => n.key === input.key);
    const node: KnowledgeNode = { ...input, id: prior?.id ?? id('kn'), createdAt: prior?.createdAt ?? now(), updatedAt: now() };
    await this.store.put('knowledge-node', node.id, node, this.engagementId, node.updatedAt);
    return node;
  }

  async getNode(nodeId: string) {
    const node = await this.store.get<KnowledgeNode>('knowledge-node', nodeId);
    if (!node || node.engagementId !== this.engagementId) throw new Error(`No graph node "${nodeId}" in engagement ${this.engagementId}.`);
    return node;
  }

  async connect(input: Omit<KnowledgeEdge, 'id' | 'createdAt'>) {
    const relations = ['CONTAINS','HOSTS','EXPOSES','DEPENDS_ON','AUTHENTICATES_WITH','CONNECTS_TO','DISCOVERED_BY','ASSESSED_BY','ASSOCIATED_WITH','SUPPORTED_BY','VERIFIED_BY','AFFECTS','REMEDIATED_BY','REGRESSED_IN','DERIVED_FROM'];
    if (!relations.includes(input.relation)) throw new Error(`Unsupported knowledge-graph relation: ${input.relation}`);
    await this.getNode(input.from); await this.getNode(input.to);
    if (input.from === input.to) throw new Error('Self-edges are not permitted.');
    const existing = (await this.store.list<KnowledgeEdge>('knowledge-edge', this.engagementId)).find(e => e.from === input.from && e.to === input.to && e.relation === input.relation);
    if (existing) return existing;
    const edge: KnowledgeEdge = { ...input, id: id('ke'), createdAt: now() };
    await this.store.put('knowledge-edge', edge.id, edge, this.engagementId, edge.createdAt);
    return edge;
  }

  async nodes(kind?: KnowledgeNode['kind']) {
    const all = await this.store.list<KnowledgeNode>('knowledge-node', this.engagementId);
    return kind ? all.filter(n => n.kind === kind) : all;
  }
  async edges() { return this.store.list<KnowledgeEdge>('knowledge-edge', this.engagementId); }

  async neighbors(nodeId: string, depth = 1) {
    if (!Number.isInteger(depth) || depth < 1 || depth > 5) throw new Error('Graph traversal depth must be 1–5.');
    await this.getNode(nodeId);
    const nodes = await this.nodes(), edges = await this.edges();
    const seen = new Set([nodeId]), frontier = new Set([nodeId]);
    for (let i = 0; i < depth; i++) {
      const next = new Set<string>();
      for (const edge of edges) if (frontier.has(edge.from) || frontier.has(edge.to)) {
        const other = frontier.has(edge.from) ? edge.to : edge.from;
        if (!seen.has(other)) { seen.add(other); next.add(other); }
      }
      frontier.clear(); for (const x of next) frontier.add(x);
      if (!frontier.size) break;
    }
    return { nodes: nodes.filter(n => seen.has(n.id)), edges: edges.filter(e => seen.has(e.from) && seen.has(e.to)) };
  }

  async export() { return { format: '0prompt-knowledge-graph', version: 1, engagementId: this.engagementId, nodes: await this.nodes(), edges: await this.edges() }; }

  async import(data: { nodes: KnowledgeNode[]; edges: KnowledgeEdge[] }) {
    for (const node of data.nodes) {
      if (node.engagementId !== this.engagementId) throw new Error('Imported graph contains a foreign engagement node.');
      await this.store.put('knowledge-node', node.id, node, this.engagementId, node.updatedAt);
    }
    for (const edge of data.edges) {
      if (edge.engagementId !== this.engagementId) throw new Error('Imported graph contains a foreign engagement edge.');
      await this.connect(edge);
    }
    return { nodes: data.nodes.length, edges: data.edges.length };
  }
}
