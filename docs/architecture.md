# 0prompt architecture

0prompt now has two connected layers:

1. The original LLM endpoint assessment product (`agent`, `benchmark`, `scan`, canary findings, reports, workflows, OPPLAN and session traces).
2. A persistent engagement platform for scoped application assessments (`engagement`, RoE, objective/task coordination, agents, approvals, adapters, browser mapping, graph, evidence and verification).

## Runtime path

`src/commands.ts` retains the original CLI and dispatches the platform commands to `src/platform/cli.ts`. Both layers use the same `Storage` interface and configured local SQLite or PostgreSQL backend.

## Platform modules

| Module | Responsibility |
|---|---|
| `platform/types.ts` | Engagement, RoE, objective, task, agent, graph, evidence and finding contracts |
| `platform/engagements.ts` | Lifecycle, objectives, task queue, lease acquisition, approvals and emergency stop |
| `platform/agents.ts` | Capability and permission registry, health and heartbeat |
| `platform/policy.ts` | RoE validation, URL/IP scope matching and centralized operation checks |
| `platform/events.ts` | Idempotent persisted events and deduplicated reassessment job scheduling |
| `platform/graph.ts` | Persistent knowledge nodes, edges, deduplication and bounded traversal |
| `platform/evidence.ts` | Redaction, bounded evidence storage and SHA-256 integrity checks |
| `platform/verification.ts` | Finding state machine, fresh evidence requirements and separate verifier identity |
| `platform/adapters.ts` | Fixed allow-list of external tools, safe argument arrays, timeouts and output caps |
| `platform/browser.ts` | Playwright Chromium mapping, in-scope request interception, form/API discovery and evidence |

## Persistence

The generic `zp_records` store is canonical for platform entities. Records are separated by entity kind and indexed by kind, reference and timestamp. SQLite and PostgreSQL both apply schema migration version 2. The atomic `consumeRequestBudget` storage operation reserves browser request budget under a transaction/conditional update, preventing concurrent browser workers from exceeding a single engagement's configured request cap. The existing PostgreSQL projection tables for sessions, legacy findings, receipts, retests and the original attack graph remain in place.

## Security boundaries

The LLM does not select arbitrary executables or shell strings. The adapter registry maps fixed capability names to fixed executables and argument builders; `spawn` is always called with `shell: false`. Network-capable adapters and browser requests are checked against RoE. Active scanning requires an active RoE profile and a separately approved action. Findings are not marked verified based only on model output.

## Deliberate limits

The platform layer is an integrated first implementation, not a claim of production readiness. It does not yet provide OS-level CPU/memory/network sandboxing for child processes, a distributed event-consumer service, saved authenticated browser profiles, a custom adapter SDK, or automatic delegation of independent verification to a second model/agent. See `IMPLEMENTATION_STATUS.md` for the implementation boundary.


## Legacy data bridge

The platform keeps the original `finding` and `attack-graph` stores intact. `verify import-legacy` imports only findings whose target URL passes the destination engagement's Rules of Engagement. It stores the old status as provenance and never promotes it to verified; verification requires fresh evidence in the platform. Raw prompt transcripts and response bodies are excluded. `graph import-legacy` requires an explicit legacy session ID, applies bounded metadata sanitization, and connects that session into the selected engagement graph. This is a one-way, operator-controlled bridge; it does not merge unrelated target sessions automatically.
