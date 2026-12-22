# Persistent knowledge graph

The graph is a shared engagement-scoped layer stored through the existing `Storage` contract.

## Nodes

Engagements, assets, domains, applications, endpoints, services, repositories, identities, tasks, objectives, findings, evidence, vulnerabilities, assessments, verifications, tools and technologies.

## Edges

`CONTAINS`, `HOSTS`, `EXPOSES`, `DEPENDS_ON`, `AUTHENTICATES_WITH`, `CONNECTS_TO`, `DISCOVERED_BY`, `ASSESSED_BY`, `ASSOCIATED_WITH`, `SUPPORTED_BY`, `VERIFIED_BY`, `AFFECTS`, `REMEDIATED_BY`, `REGRESSED_IN`, and `DERIVED_FROM`.

Each node has a deduplication key, attributes, provenance, confidence and timestamps. Edges include relationship metadata, provenance and confidence. Repeated node keys and identical edges are deduplicated.

```bash
0prompt graph show <engagement-id>
0prompt graph neighbors <engagement-id> <node-id> --depth 2
0prompt graph export <engagement-id> --out graph.json
```

Traversal depth is bounded from 1 to 5. Graph links are context and provenance, not proof that a vulnerability is exploitable. The current implementation uses generic persisted records rather than a separate graph database.
