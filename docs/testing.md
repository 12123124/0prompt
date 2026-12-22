# Testing

The platform-specific suite is `test/platform.test.mjs` and runs against temporary SQLite databases without paid model credentials:

```bash
node --test test/platform.test.mjs
```

It covers URL scope/exclusions, lifecycle persistence, policy rejection, dependency-aware objectives, cross-connection task leases, agent concurrency, approvals/self-approval, graph deduplication/traversal, evidence hashing/redaction, fresh independent verification and emergency stop behavior.

The original regression suite is run with:

```bash
npm test
```

The full suite requires the package dependencies in `package.json`, including PGlite, React/Ink and their type packages. In the development environment used for this pass, npm registry downloads did not complete, so the full legacy test suite and full dependency-backed typecheck were not verified. Do not interpret the focused platform test count as full project coverage.
