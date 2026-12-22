# Engagement engine

Engagements are persistent records with ID, name, owner, timestamps, status, target scope, Rules of Engagement, objectives, asset/task/finding/evidence references, progress and risk summaries.

## Lifecycle

`draft -> ready -> running -> paused -> running -> stopped -> archived` is the normal path. Cancellation is allowed from draft, ready, running or paused. Only a ready or paused engagement can start/resume. A start requires valid RoE and at least one explicit target. Changing RoE while running is rejected.

```bash
0prompt engagement create "Staging review" --target https://staging.example.com
0prompt roe init <engagement-id> --target https://staging.example.com
0prompt engagement start <engagement-id>
0prompt engagement show <engagement-id>
0prompt engagement pause <engagement-id>
0prompt engagement resume <engagement-id>
0prompt engagement stop <engagement-id>
0prompt engagement archive <engagement-id>
0prompt engagement export <engagement-id> --out engagement.json
0prompt engagement import engagement.json
```

`engagement list`, `show` and export read persisted state. Export bundles include objectives, tasks, approvals, assets, platform findings, evidence, graph and events. Import checks the bundle format and engagement identity before writing rows.

## Objectives

Objectives carry priority, category, target asset references, required capabilities, success/failure criteria, dependencies, status, progress and evidence IDs. Dependencies must belong to the same engagement. Completing an objective requires non-empty success criteria, completed dependencies and integrity-verified evidence references.

```bash
0prompt objective create <engagement-id> --name "Map authentication" --category discovery --success "Login routes enumerated"
0prompt objective list <engagement-id>
0prompt objective status <objective-id> completed --evidence <evidence-id>
```

## Tasks and agent coordination

Tasks are durable queue records. Agent capabilities and permissions must be registered before task creation. Claims use atomic storage leases and an engagement-level lock; the Rules of Engagement concurrency budget and each agent's concurrency limit are applied. Expired leases are reclaimable. Task dependencies must be completed before a task can be claimed.

```bash
0prompt agent register recon-1 --capability discovery --permission discovery
0prompt task create <engagement-id> --title "Map known URL" --agent recon-1 --capability discovery --target https://staging.example.com
0prompt task list <engagement-id>
0prompt task run <engagement-id> --worker recon-1 --max-tasks 5
```

The `--worker` identity must match the assigned registered agent ID; a different process identity cannot claim that agent's work. Task execution is bounded by the task's `timeoutSeconds` (default 300, configurable with `--task-timeout`) and retry count (default 2, configurable with `--max-attempts`). Built-in worker capabilities currently include scoped `discovery`/`asset-discovery`, `playwright`/`browser-map`, and the fixed external adapter names. Unknown capabilities fail as task errors rather than silently returning success.

## Approvals and shutdown

Approval requests have an action, requester, optional task, details, expiry, decision actor and required reason. Requesters cannot approve their own requests. The global emergency stop pauses running engagements and cancels queued/running tasks; clearing the global stop does not auto-resume engagements.

```bash
0prompt approval request <engagement-id> --action active-scan --actor scanner --task <task-id>
0prompt approval approve <approval-id> --actor operator --reason "Approved within the signed test window"
0prompt task authorize <task-id> --approval <approval-id>
0prompt emergency-stop --reason "Operator requested stop"
0prompt emergency-resume --actor operator
```

The task worker must still pass centralized policy checks after an approval is attached.
