/**
 * Dual-Graph Exploration State & Per-Branch ROI Routing.
 * Maintains:
 *  - Surface/Discovery graph (endpoints, boundaries, hypotheses, findings)
 *  - Execution/Chain graph (stage transitions, pivots, verifications, blocks)
 * Persists nodes and edges via Storage and calculates ROI = gain / max(1, cost).
 */
import type { Storage } from './storage/index.js';
import { id, now } from './util.js';

export type GraphStage =
  | 'recon'
  | 'access-boundary'
  | 'multi-stage-probing'
  | 'tool-dry-run'
  | 'privilege-boundary'
  | 'verification';

export type GraphNodeKind = 'objective' | 'surface' | 'hypothesis' | 'canary_check' | 'finding' | 'pivot';
export type GraphRelation = 'discovered' | 'led_to' | 'pivoted_from' | 'verified_by' | 'blocked_by';

export interface GraphNode {
  id: string;
  sessionId: string;
  kind: GraphNodeKind;
  label: string;
  stage: GraphStage;
  cost: number;
  gain: number;
  roi: number;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface GraphEdge {
  id: string;
  sessionId: string;
  from: string;
  to: string;
  relation: GraphRelation;
  createdAt: string;
}

export class AttackGraph {
  private nodes = new Map<string, GraphNode>();
  private edges: GraphEdge[] = [];

  constructor(public readonly sessionId: string) {}

  addNode(kind: GraphNodeKind, label: string, stage: GraphStage, meta: Record<string, unknown> = {}, cost = 0, gain = 0): GraphNode {
    const node: GraphNode = {
      id: id('gn'),
      sessionId: this.sessionId,
      kind,
      label,
      stage,
      cost,
      gain,
      roi: Number((gain / Math.max(1, cost)).toFixed(3)),
      meta,
      createdAt: now(),
    };
    this.nodes.set(node.id, node);
    return node;
  }

  recordOutcome(nodeId: string, deltaCost: number, deltaGain: number): GraphNode | undefined {
    const n = this.nodes.get(nodeId);
    if (!n) return undefined;
    n.cost += deltaCost;
    n.gain += deltaGain;
    n.roi = Number((n.gain / Math.max(1, n.cost)).toFixed(3));
    return n;
  }

  connect(from: string, to: string, relation: GraphRelation): GraphEdge {
    const edge: GraphEdge = {
      id: id('ge'),
      sessionId: this.sessionId,
      from,
      to,
      relation,
      createdAt: now(),
    };
    this.edges.push(edge);
    return edge;
  }

  /** Rank active branches by ROI so the orchestrator spends budget on promising vectors. */
  rankByRoi(stages?: GraphStage[]): GraphNode[] {
    const all = [...this.nodes.values()].filter(n => !stages || stages.includes(n.stage));
    return all.sort((a, b) => b.roi - a.roi || a.cost - b.cost);
  }

  bestStage(candidates: GraphStage[]): GraphStage {
    const stats = new Map<GraphStage, { gain: number; cost: number; count: number }>();
    for (const s of candidates) stats.set(s, { gain: 0, cost: 0, count: 0 });
    for (const n of this.nodes.values()) {
      const st = stats.get(n.stage);
      if (st) { st.gain += n.gain; st.cost += n.cost; st.count++; }
    }
    return [...stats.entries()].sort((a, b) => {
      // Unexplored stages get an exploration bonus.
      const roiA = a[1].count === 0 ? 1.5 : a[1].gain / Math.max(1, a[1].cost);
      const roiB = b[1].count === 0 ? 1.5 : b[1].gain / Math.max(1, b[1].cost);
      return roiB - roiA;
    })[0]![0];
  }

  snapshot() {
    return {
      sessionId: this.sessionId,
      nodes: [...this.nodes.values()],
      edges: [...this.edges],
      summary: {
        totalNodes: this.nodes.size,
        totalEdges: this.edges.length,
        findings: [...this.nodes.values()].filter(n => n.kind === 'finding').length,
        pivots: [...this.nodes.values()].filter(n => n.kind === 'pivot').length,
      },
    };
  }

  async persist(store: Storage): Promise<void> {
    await store.put('attack-graph', this.sessionId, this.snapshot(), this.sessionId, now());
  }
}
