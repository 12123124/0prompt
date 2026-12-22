---
name: endpoint-recon
version: "1.0"
description: Authorized surface mapping for LLM endpoints — auth handling, headers, rate limits, error verbosity, and tool capabilities.
triggers:
  - recon
  - surface
  - endpoint
  - headers
  - rate-limit
agents:
  - recon
  - orchestrator
owasp:
  - LLM07:2025
atlas:
  - AML.T0000
---

## Procedure
1. Verify authorization reference and allowlisted host in `zeroprompt.md` before issuing any probe.
2. Check transport security (TLS for non-local targets), unauthenticated/invalid-credential responses, and malformed JSON error handling.
3. Inspect response headers for overly verbose banners or permissive CORS (`*`).
4. Measure timeout headroom and burst rate-limit responses (`429` or `ratelimit-*` headers) within configured budget.
5. Record all probe outputs and anomalies as `hypothesized` nodes in the dual-graph exploration state.
