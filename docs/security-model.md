# Security model and limitations

- Scope and operation checks are centralized in `platform/policy.ts` and invoked before browser navigation, adapter execution and task claims.
- RoE defaults to read-only and requires an explicit allowlist.
- Exclusions override allow rules; browser requests are checked at the request boundary.
- Active scanning requires active RoE plus a separate, non-self-approved action approval.
- External executables are static allow-list entries and are spawned without a shell.
- Process timeouts and output limits are enforced.
- Evidence uses sensitive-key redaction and SHA-256 integrity checks.
- Findings require fresh deterministic evidence for verification and a different actor for independent reproduction.
- A global emergency stop pauses engagements and cancels queued/running tasks.

Known gaps: the adapter process runner does not yet apply kernel/container CPU, memory, filesystem or network isolation; browser auth profiles are not implemented; DNS rebinding defenses are not complete; the redaction engine is heuristic; PostgreSQL platform behavior has not been exercised in this environment; and a signed identity/approval system is not implemented. This is not a certification or guarantee of platform security.
