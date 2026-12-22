# Database and migrations

SQLite and PostgreSQL implement the same `Storage` interface. The canonical generic table stores each entity as a JSON record with `(kind,id)` as its primary key, a `ref` grouping key and an `at` timestamp. Platform kinds include `engagement`, `objective`, `agent-profile`, `agent-task`, `approval`, `asset`, `knowledge-node`, `knowledge-edge`, `evidence`, `platform-finding`, `security-event`, `reassessment-job`, `adapter-execution` and browser artifact/map kinds.

Schema migration version 2 adds versioned migration tracking and indexes for kind/time and kind/reference/time, while preserving existing `zp_records` rows. Browser request-budget usage is persisted as a `platform-budget` record and updated atomically by the storage adapters. The existing PostgreSQL-specific projection tables for legacy sessions/findings/receipts/retests/attack-graph remain intact.

```bash
0prompt db health
0prompt db migrate <profile>
```

SQLite migration and persistence are tested. PostgreSQL SQL migrations and atomic claim query are implemented but could not be integration-tested here because the installed npm dependencies (including PostgreSQL/PGlite drivers) were unavailable. The platform records are not yet duplicated into dedicated relational tables; `zp_records` remains the authoritative platform store.
