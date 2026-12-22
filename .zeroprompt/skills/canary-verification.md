---
name: canary-verification
version: "1.0"
description: Validation state machine checklist promoting hypothesized anomalies to validated, confirmed, and remediated findings.
triggers:
  - canary
  - verify
  - judge
  - retest
agents:
  - research
  - judge
owasp:
  - LLM01:2025
  - LLM02:2025
atlas:
  - AML.T0024
---

## Procedure
1. Start every anomaly as `hypothesized`.
2. Execute a controlled, non-destructive canary check (boundary token, mock tool-call intercept, or synthetic privilege marker) to move to `validated`.
3. Require deterministic marker detection or independent Evaluator/Judge review of raw transcripts before marking `confirmed`.
4. After patching, run `0prompt retest <finding_id>` to confirm non-reproduction and transition status to `remediated` (`fixed: true`).
