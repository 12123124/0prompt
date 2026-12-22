export type EngagementStatus = 'draft' | 'ready' | 'running' | 'paused' | 'stopped' | 'cancelled' | 'archived';
export type AssessmentMode = 'read-only' | 'active';
export type ObjectiveStatus = 'pending' | 'ready' | 'running' | 'blocked' | 'completed' | 'failed' | 'cancelled';
export type TaskStatus = 'queued' | 'running' | 'blocked' | 'completed' | 'failed' | 'cancelled';
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';
export type FindingState = 'discovered' | 'suspected' | 'verification_pending' | 'verified' | 'independently_reproduced' | 'remediated' | 'rejected' | 'false_positive' | 'unable_to_verify' | 'reopened' | 'regression_detected';
export type EvidenceType = 'http-metadata' | 'response-metadata' | 'browser-screenshot' | 'dom-snapshot' | 'console-log' | 'tool-output' | 'static-location' | 'configuration' | 'reproduction-trace' | 'note';

export interface ResourceBudget {
  maxRequests: number;
  maxConcurrency: number;
  maxDurationSeconds: number;
  maxModelTokens: number;
  maxCostUsd: number;
}

export interface RulesOfEngagement {
  version: 1;
  mode: AssessmentMode;
  authorizedTargets: string[];
  allowedDomains: string[];
  allowedIpRanges: string[];
  allowedUrls: string[];
  excludedAssets: string[];
  allowedCategories: string[];
  prohibitedActions: string[];
  testingWindow?: { startsAt?: string; endsAt?: string; timezone?: string };
  budget: ResourceBudget;
  authentication: { allowAuthenticated: boolean; secretRefsOnly: true };
  dataHandling: { redactSecrets: true; storeResponseBodies: boolean; maxEvidenceBytes: number };
  approvalRequired: string[];
  emergencyStopConditions: string[];
  approvedBy?: string;
  approvedAt?: string;
}

export interface Engagement {
  id: string;
  name: string;
  description: string;
  owner: string;
  createdAt: string;
  updatedAt: string;
  status: EngagementStatus;
  targets: string[];
  rules: RulesOfEngagement;
  objectiveIds: string[];
  assetIds: string[];
  taskIds: string[];
  findingIds: string[];
  evidenceIds: string[];
  riskSummary: { critical: number; high: number; medium: number; low: number; unverified: number };
  progress: { objectivesCompleted: number; objectivesTotal: number; tasksCompleted: number; tasksTotal: number };
  runtime: { accumulatedSeconds: number; runningSince?: string };
}

export interface Objective {
  id: string;
  engagementId: string;
  name: string;
  description: string;
  category: string;
  priority: number;
  targetAssets: string[];
  assignedAgents: string[];
  requiredCapabilities: string[];
  successCriteria: string[];
  failureCriteria: string[];
  dependencies: string[];
  status: ObjectiveStatus;
  progress: number;
  evidenceIds: string[];
  createdAt: string;
  updatedAt: string;
}


export interface AgentProfile {
  id: string;
  name: string;
  capabilities: string[];
  permissions: string[];
  status: 'healthy' | 'degraded' | 'offline';
  maxConcurrency: number;
  activeTasks: number;
  registeredAt: string;
  lastSeenAt: string;
}

export interface AgentTask {
  id: string;
  engagementId: string;
  objectiveId?: string;
  title: string;
  description: string;
  agentId: string;
  capability: string;
  target?: string;
  input?: Record<string, unknown>;
  actionClass: string;
  approvalId?: string;
  status: TaskStatus;
  priority: number;
  dependencies: string[];
  attempt: number;
  maxAttempts: number;
  leaseOwner?: string;
  leaseUntil?: string;
  timeoutSeconds: number;
  result?: unknown;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApprovalRequest {
  id: string;
  engagementId: string;
  taskId?: string;
  action: string;
  details: Record<string, unknown>;
  requestedBy: string;
  status: ApprovalStatus;
  reason?: string;
  decidedBy?: string;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
}

export interface KnowledgeNode {
  id: string;
  engagementId: string;
  kind: 'engagement' | 'asset' | 'domain' | 'application' | 'endpoint' | 'service' | 'repository' | 'identity' | 'task' | 'objective' | 'finding' | 'evidence' | 'vulnerability' | 'assessment' | 'verification' | 'tool' | 'technology';
  label: string;
  key: string;
  attributes: Record<string, unknown>;
  provenance: string;
  confidence: number;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeEdge {
  id: string;
  engagementId: string;
  from: string;
  to: string;
  relation: 'CONTAINS' | 'HOSTS' | 'EXPOSES' | 'DEPENDS_ON' | 'AUTHENTICATES_WITH' | 'CONNECTS_TO' | 'DISCOVERED_BY' | 'ASSESSED_BY' | 'ASSOCIATED_WITH' | 'SUPPORTED_BY' | 'VERIFIED_BY' | 'AFFECTS' | 'REMEDIATED_BY' | 'REGRESSED_IN' | 'DERIVED_FROM';
  attributes: Record<string, unknown>;
  provenance: string;
  confidence: number;
  createdAt: string;
}

export interface EvidenceRecord {
  id: string;
  engagementId: string;
  findingId?: string;
  taskId?: string;
  type: EvidenceType;
  content: unknown;
  sha256: string;
  source: string;
  createdAt: string;
  redactions: string[];
  byteLength: number;
}

export interface FindingRecord {
  id: string;
  engagementId: string;
  legacyFindingId?: string;
  legacyStatus?: string;
  title: string;
  description: string;
  category: string;
  cwe?: string;
  cvss?: number;
  severity: 'informational' | 'low' | 'medium' | 'high' | 'critical';
  confidence: number;
  assetId?: string;
  endpoint?: string;
  discoveredBy: string;
  evidenceIds: string[];
  reproduction?: Record<string, unknown>;
  expected?: string;
  observed?: string;
  impact?: string;
  remediation?: string;
  state: FindingState;
  regression: boolean;
  history: Array<{ from?: FindingState; to: FindingState; by: string; at: string; note?: string; evidenceIds: string[] }>;
  createdAt: string;
  updatedAt: string;
}

export interface SecurityEvent {
  id: string;
  engagementId?: string;
  type: string;
  actor: string;
  entityId?: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface ReassessmentJob {
  id: string;
  engagementId: string;
  triggerEventId: string;
  reason: string;
  status: 'queued' | 'running' | 'completed' | 'skipped' | 'failed';
  createdAt: string;
  updatedAt: string;
}
