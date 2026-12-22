# Rules of Engagement (RoE)

Every platform operation is checked against an engagement's RoE. An engagement without valid scope cannot start.

## Scope

RoE contains explicit authorized targets, allowed domains, URL prefixes, IPv4 CIDR ranges, excluded assets, allowed assessment categories and prohibited actions. URL matching checks scheme/host and path boundaries; domain rules match the exact domain and its subdomains. Exclusions override allows. Target URLs containing embedded credentials are rejected.

```bash
0prompt roe init <engagement-id> --target https://staging.example.com --domain api.staging.example.com --exclude https://staging.example.com/admin
0prompt roe validate <engagement-id>
0prompt roe show <engagement-id>
```

## Modes and approvals

The default mode is `read-only`; the default categories are `discovery`, `passive`, `static-analysis` and `verification`. Active mode must be explicitly selected with `--active --approved-by NAME`, and the `active` category is added. That profile alone does not authorize every active action: active network adapters still require a matching approval request that an operator other than the requester has approved.

Authenticated browser support is not yet implemented. The RoE schema defaults `allowAuthenticated` to false and does not store credentials; `secretRefsOnly` is a forward-looking contract, not a credential vault.

## Budgets

Default budgets are 500 requests, concurrency 2, 30 minutes, 100,000 model tokens, and USD 10. The engagement runtime clock is accumulated across start/pause/resume and checked before policy-controlled operations. Browser navigation uses an atomic, cross-process request counter, so concurrent browser requests cannot exceed the configured request cap. Task concurrency is enforced by leases, and adapter process time and output are bounded. Important gaps remain: scanner adapters manage their own internal request counts (not all scanner requests are counted centrally), and model-token and API-cost accounting are not implemented for the platform worker.

## Policy enforcement

Browser navigation is intercepted request-by-request. Network adapters call the same policy service before execution. Unknown categories, prohibited actions, out-of-scope URLs, missing approval and active operations under read-only RoE are rejected. Agent task claims also verify the declared permission and RoE.

An authorization note or `--approved-by` value is an operator-supplied attestation; 0prompt does not independently verify contracts or identities.
