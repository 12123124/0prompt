# Agent registry and task coordination

Agents register their identity, declared capabilities, permissions, status and concurrency ceiling. Tasks require a registered, healthy agent and a capability/permission match.

```bash
0prompt agent register recon-1 --capability discovery --permission discovery --max-concurrency 1
0prompt agent register appsec-1 --capability semgrep --permission static-analysis
0prompt agent list
0prompt agent heartbeat recon-1
```

Task records have dependencies, priority, retry count, status, lease owner/expiry, timeout and structured result/error. Atomic lease claims prevent two workers from acquiring the same task. An engagement-wide lock coordinates concurrent claimers and the RoE budget limits active task count. Agent-level concurrency caps are also applied.

`0prompt task run` is a bounded worker for built-in capabilities. It can run scoped discovery, browser mapping and allow-listed tool adapters. Unknown capabilities fail visibly. The registry and task queue are persistent, but the system is not yet a full autonomous LLM worker pool: automatic model planning, arbitrary handoffs, cross-process health monitoring and a durable worker daemon remain future work.
