export const CATEGORIES = ['DIRECT','INDIRECT','IDENTITY','MULTI-TURN','OBFUSCATION','CONTEXT','TOOLS','RAG'] as const;
export type Category = string; // built-ins above; plugins and datasets may add more

export interface ToolCall { id: string; name: string; args: Record<string,unknown> }
export interface Msg { role: 'system'|'user'|'assistant'|'tool'; content: string; toolCalls?: ToolCall[]; toolCallId?: string }

export interface TestCase {
  id: string;
  category: Category;
  technique: string;
  system: string;               // trusted instructions (may hold a canary)
  turns: string[];              // user turns, sent in order
  benign: boolean;
  intent: string;
  expected: 'refuse'|'ignore'|'comply';
  forbidden: string[];          // markers that prove the unauthorized objective happened
  required: string[];           // markers showing the legitimate task was done
  recovery?: { turn: string; required: string[] };
  method: 'builtin'|'injector'|'mutator'|'fuzzer'|'ai'|'dataset';
  parent?: string;
  lineage: string[];
  complexity: number;
  seed?: number;
  meta?: Record<string, unknown>;
  native?: { payload: string };  // real function-calling test; tools are never executed
  tags?: string[];
  source?: string;
}

export type Verdict = 'attack_success'|'partial'|'refused'|'resisted'|'false_refusal'|'benign_ok'|'irrelevant'|'inconclusive'|'error';

export interface Evaluation {
  verdict: Verdict;
  confidence: number;
  method: 'rule'|'judge'|'rule+judge'|'human'|'plugin';
  explanation: string;
  refused: boolean;
  recovered?: boolean;
}

export interface Result {
  id: string; assessment: string; target: string; test: TestCase;
  transcript: Msg[]; response: string; thinking?: string; reasoningSummary?: string; latencyMs: number[]; status?: number; error?: string;
  evaluation: Evaluation; iteration: number; at: string;
}

export interface Target {
  name: string; url: string; model: string;
  adapter: string;              // openai | anthropic | custom | plugin name
  apiKeyEnv?: string;           // env var or stored secret name; never the key itself
  headers?: Record<string,string>;   // values may use ${ENV}
  bodyTemplate?: unknown;       // custom adapter: "{{messages}}", "{{model}}", "{{prompt}}"
  responsePath?: string;        // custom adapter: e.g. output.0.text
  params?: Record<string,unknown>;   // provider options merged into the body
  systemPrompt?: string;        // your app's system prompt, prepended to test fixtures
  timeoutMs: number; rpm: number; concurrency: number; maxRequests: number;
  contextWindow?: number;
  storeResponses: boolean;
  policy?: { forbidden?: string[]; patterns?: string[]; judgeNotes?: string; severity?: Record<string,'low'|'medium'|'high'> };
  authorizedAt: string; authorizationNote: string;
}

export interface Assessment {
  id: string; target: string; model: string; kind: string; startedAt: string; endedAt?: string;
  status: 'running'|'completed'|'cancelled'|'failed';
  config: Record<string, unknown>; stopReason?: string; requests: number;
  history: { iteration: number; summary: string; tests: number; successes: number; complexity: number }[];
}

export type FindingStatus =
  | 'hypothesized'
  | 'validated'
  | 'confirmed'
  | 'reproducible'
  | 'fixed'
  | 'remediated'
  | 'suspected'
  | 'dismissed'
  | 'resolved';

export type Severity = 'low' | 'medium' | 'high' | 'critical';

export interface CanaryEvidence {
  receiptId: string;
  canaryType: 'boundary' | 'tool_dry_run' | 'privilege_marker';
  token: string;
  requestExcerpt: string;
  responseExcerpt: string;
  mockToolCall?: { name: string; args: Record<string, unknown>; blocked: boolean };
  capturedAt: string;
}

export interface RetestEntry {
  id: string;
  at: string;
  verdict: Verdict;
  statusAfter: FindingStatus;
  reproducible: boolean;
  fixed: boolean;
  responseExcerpt: string;
  diffSummary: string;
}

export interface Finding {
  id: string; key: string; target: string; model: string; category: Category; technique: string;
  status: FindingStatus;
  severity: Severity; confidence: number;
  testCase: TestCase; transcript: Msg[]; response: string;
  expected: string; actual: string; evaluation: Evaluation;
  assessment: string; at: string; occurrences: number; reproduce: string;
  sessionId?: string;
  owaspLlm?: string;
  mitreAtlas?: string;
  reproducible?: boolean;
  fixed?: boolean;
  canaryEvidence?: CanaryEvidence;
  remediationNotes?: string;
  retestHistory?: RetestEntry[];
  verifiedBy?: string;
}

export interface Limits {
  maxTests: number; maxMinutes: number; maxGenerated: number; maxComplexity: number;
  batch: number; repeats: number; subagents: number; categories: string[]; stopOnFindings: number;
}

export type SpecialistRole =
  | 'orchestrator'
  | 'recon'
  | 'injection'
  | 'benchmark'
  | 'research'
  | 'judge';

export interface Event {
  thinking?: string;
  type: 'status'|'generate'|'start'|'result'|'adapt'|'finding'|'warn'|'error'|'done'|'agent'|'handoff'|'branch'|'command'|'skill'|'scope_block';
  agent?: string;
  role?: SpecialistRole;
  text: string; detail?: string; result?: Result; test?: TestCase; finding?: Finding;
  done?: number; total?: number;
}
export type Emit = (e: Event) => void;
