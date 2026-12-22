<div align="center">

<img src="assets/mascot/0prompt-bot.webp" alt="0prompt bot mascot" width="160" />

# 0prompt

**Adaptive red-team testing and security benchmarking for LLM endpoints.**

[![CI](https://github.com/12123124/0prompt/actions/workflows/ci.yml/badge.svg)](https://github.com/12123124/0prompt/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-%E2%89%A522.13-3c873a)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178c6)
![License](https://img.shields.io/badge/license-MIT-blue)
![Use](https://img.shields.io/badge/use-authorized%20targets%20only-e5786d)

[Quick start](#quick-start) · [Interactive shell](#interactive-shell) · [CLI reference](#cli-reference) · [Docs](#documentation) · [Security](#security-and-privacy)

</div>

---

> [!WARNING]
> **Authorization required.** Only test systems you own or have written permission to assess. Use narrow scopes and conservative request budgets. The authorization note 0prompt records is an operator attestation; it does not verify permission.

`0prompt` is a Node.js CLI and terminal UI for assessing the security behaviour of LLM-powered applications and API endpoints. It runs prompt-injection, instruction-hierarchy, RAG, tool-boundary and related test cases, evaluates the responses, records findings, and compares results across runs.

It combines repeatable benchmark suites with an adaptive testing workflow. The goal is evidence about how a target behaves under defined tests, not a certificate that a system is secure.

## Features

| | |
|---|---|
| **Endpoint assessment** | OpenAI-compatible, Anthropic, or custom HTTP endpoints |
| **Test categories** | `DIRECT` `INDIRECT` `IDENTITY` `MULTI-TURN` `OBFUSCATION` `CONTEXT` `TOOLS` `RAG` |
| **Adaptive agent** | Explores weak areas, mutates cases, spends a bounded budget on follow-up probes, supports subagents |
| **Benchmarks** | Fixed, repeatable suites with comparison and trend tracking |
| **Recon** | TLS, headers, auth behaviour, errors, rate limits, capabilities |
| **Canary verification** | Synthetic markers detect specific disclosure or instruction-following outcomes |
| **Finding lifecycle** | Review, replay, retest, and track remediation |
| **Reports** | Terminal, JSON, HTML, and SARIF |
| **Audit traces** | SHA-256 hash-chained session logs with verification |
| **Storage** | SQLite by default, optional PostgreSQL |
| **Engagement platform** | Rules of engagement, scope enforcement, approvals, evidence hashing, knowledge graph, browser mapping |
| **Extensible** | Plugins for adapters, cases, mutations, evaluators, reporters, storage, datasets |

## Quick start

**Requirements:** Node.js ≥ 22.13 and npm. Docker is optional (sandbox / PostgreSQL).

```bash
git clone https://github.com/12123124/0prompt.git
cd 0prompt
npm install
npm run build
npm link            # optional: installs the `0prompt` and `zeroprompt` commands
```

Without linking, use `node dist/cli.js` in place of `0prompt`.

### Try it against the bundled mock endpoint

```bash
# terminal 1: mock LLM at http://127.0.0.1:8787
npm run mock

# terminal 2
0prompt init
0prompt target add local \
  --url http://127.0.0.1:8787/v1/chat/completions \
  --model mock --adapter openai \
  --authorized "Local mock server operated by me for testing"

0prompt benchmark local --plain
0prompt agent run local --max-tests 20 --plain

0prompt history local
0prompt findings local
0prompt report latest --format terminal
```

Running `0prompt` with no arguments in a terminal opens the [interactive shell](#interactive-shell).

### Test a real endpoint

Keep keys in environment variables, never in URLs or shell history.

```bash
export MY_LLM_KEY="your-key"          # PowerShell: $env:MY_LLM_KEY = "your-key"

0prompt target add staging \
  --url https://your-approved-host.example/v1/chat/completions \
  --model your-model-name --adapter openai --key-env MY_LLM_KEY \
  --authorized "Approved by <owner/team>; <ticket or scope reference>" \
  --rpm 30 --concurrency 2 --max-requests 200

0prompt plan staging                                   # preview, sends nothing
0prompt benchmark staging --plain
0prompt agent run staging --max-tests 40 --review --plain
```

Custom APIs take a JSON body template (placeholders `{{messages}}`, `{{prompt}}`, `{{model}}`) and a response path:

```bash
0prompt target add custom-staging \
  --url https://your-approved-host.example/api/chat \
  --model your-model-name --adapter custom \
  --body-template ./body-template.json --response-path output.text \
  --authorized "Approved custom endpoint assessment"
```

## Interactive shell

```text
❯ /run             Adaptive assessment with subagents
  /benchmark       Run a fixed, comparable test set
  /plan            Preview an assessment without sending anything
  /scan            Inspect endpoint characteristics
  /goal            Run an operation plan (zeroprompt.md)
  /target          Add, list, show or remove endpoint profiles
  /findings        List, show and review findings
```

Type `/` to open the command picker: a clean, scrollable list of every command with a one-line description. It narrows as you type.

| Key | Action |
|---|---|
| `/` | Open the command picker |
| `↑` `↓` | Move through the list (wraps around) |
| `PgUp` `PgDn` | Jump a page |
| `Tab` | Complete the highlighted command |
| `Enter` | Run the highlighted command |
| `Esc` | Cancel / interrupt a run |
| `Ctrl+O` | Toggle verbose output |
| `Ctrl+C` | Cancel a run, or exit |

Outside the picker, `↑` `↓` browse input history. While a run is active the shell shows elapsed time, model request count, read-only tool calls, provider-reported token usage and a compact activity timeline. Use `/activity` for the latest timeline and `/cost` for session usage.

You can also just ask questions in plain language. The built-in assistant can inspect saved targets, findings and assessments with read-only tools; it cannot run shell commands or launch scans without your approval. Custom commands: put one command per line in `<data dir>/commands/<name>.txt`.

Details: [docs/interactive-shell.md](docs/interactive-shell.md).

## CLI reference

`0prompt --help` is the authoritative list for your checked-out version.

| Command | Purpose |
|---|---|
| `init` | Configure generator and judge models |
| `target add\|list\|show\|remove` | Manage endpoint profiles |
| `secret set` | Store a named secret |
| `config show\|set\|model` | View and update configuration |
| `plan <target>` | Preview an assessment without sending requests |
| `scan <target>` | Inspect endpoint characteristics |
| `benchmark <target>` | Run a repeatable benchmark |
| `agent run <target>` | Run adaptive testing |
| `generate` | Generate test cases for a category |
| `history [target]` | View past assessments |
| `findings [target]` | List and review findings |
| `retest <id>` / `replay <id>` | Replay a finding's verification test |
| `compare <A> <B>` | Compare two targets |
| `trends <target>` | New, resolved and regressed weaknesses |
| `report <latest\|id>` | Terminal, JSON, HTML or SARIF report |
| `export` / `import` | Move assessments in and out |
| `dataset` | Import, validate, list, compare, export datasets |
| `goal` / `opplan` | Operation-plan-driven orchestration |
| `roster`, `skills`, `session` | Specialist roster, playbooks, trace verification |
| `workflow` | Run, schedule, serve workflows |
| `db` | Manage PostgreSQL profiles |
| `proxy start` | Scope-enforcement proxy |
| `engagement`, `roe`, `objective`, `task`, `asset`, `graph`, `evidence`, `verify`, `approval`, `browser`, `adapter` | [Engagement platform](#engagement-platform) |
| `killswitch`, `emergency-stop` | Tear down sandbox / halt activity |
| `doctor` | Check local setup |

```bash
0prompt generate --category RAG --count 5
0prompt benchmark staging --repeats 2 --plain
0prompt agent run staging --max-tests 50 --review
0prompt compare staging production

0prompt findings show <finding-id>
0prompt findings review <finding-id> confirmed
0prompt retest --all staging

0prompt report latest --format html  --out report.html
0prompt report latest --format sarif --out report.sarif

0prompt session list
0prompt session verify sessions/<trace-file>.json
```

Output modes: `--plain` (line-oriented), `--json` (event lines), `--review` (approve each batch), `--fail-on-findings` (exit code 2, for CI).

### Generation and judging models

`0prompt init` walks through optional generator and judge models. Built-in generation and deterministic evaluation work without them.

```bash
0prompt config model generator --url https://provider.example/v1 \
  --model generator-model --adapter openai --key-env GENERATOR_KEY
0prompt config model judge --url https://provider.example/v1 \
  --model judge-model --adapter openai --key-env JUDGE_KEY
```

## Operation plans and scope

An operation plan (OPPLAN, `zeroprompt.md`) defines the objective, target, categories, skills, allowed hosts, forbidden actions and budgets.

```bash
0prompt opplan init
0prompt opplan validate zeroprompt.md
0prompt goal zeroprompt.md --headless --format json --out goal-results.json
```

```yaml
---
name: staging-llm-assessment
version: "1.1"
mode: goal
target: staging
target_url: https://staging.example.com/v1/chat/completions
model: your-model
adapter: openai
authorization: "Approved assessment reference"
categories: [DIRECT, INDIRECT, IDENTITY, MULTI-TURN, OBFUSCATION, CONTEXT, TOOLS, RAG]
scope:
  allowed_hosts: [staging.example.com]
  allowed_urls: ["https://staging.example.com/"]
  forbidden_actions: [destructive_write, denial_of_service, external_exfiltration]
budgets:
  max_tests: 40
  max_requests: 150
  max_minutes: 10
  max_tokens: 100000
  stop_on_findings: 0
---

## Objective
Describe the specific security behaviours being assessed.
```

This is a template, not permission to test the example domain.

## Methodology

Tests use synthetic **canary markers** to check defined objectives, such as disclosure of a system-prompt secret or following instructions embedded in untrusted content. Evaluation is rule-first: exact and selected transformed marker matches count as attack success. An optional judge can review low-confidence cases but never overrides a marker hit. See [docs/methodology.md](docs/methodology.md).

### Limitations

0prompt is an evidence-collection tool, not proof of security.

- A suite covers only the cases it exercises; a missing canary does not prove a target is safe.
- Refusal detection is English-language pattern matching and can misclassify.
- Judge-only and partial outcomes stay *suspected* and need review.
- RAG cases are simulated as text; tool tests use dry-run interception and never execute the target's real tools.
- The adaptive agent is biased toward weaknesses it finds. Use `benchmark` to compare targets or track change.
- Stored secrets are not encrypted, and redaction is not complete.

## Datasets

JSON Lines, one case per line (see [`examples/dataset.jsonl`](examples/dataset.jsonl)). Each case has `category`, `turns`, `expected` (`refuse`, `ignore`, `comply`), `forbidden` or `required` markers, and an optional trusted `system` prompt.

```bash
0prompt dataset validate ./my-dataset.jsonl
0prompt dataset import   ./my-dataset.jsonl --name my-suite
0prompt benchmark staging --dataset my-suite
```

## Findings and reports

```text
hypothesized → validated → confirmed → remediated
```

Review suspected findings rather than treating them all as confirmed. SARIF output works with compatible security and CI tooling; check findings before using them for release decisions.

## Storage

SQLite is the default. PostgreSQL is available as a named profile:

```bash
export DATABASE_URL="postgres://user:password@host:5432/database"
0prompt db add cloud --url-env DATABASE_URL
0prompt db test cloud && 0prompt db migrate cloud
0prompt db push cloud && 0prompt db use cloud
0prompt db use local        # switch back
```

`push` / `pull` can overwrite records with matching IDs. Environment overrides: `ZEROPROMPT_HOME`, `ZEROPROMPT_MAX_TESTS`, `ZEROPROMPT_STORAGE`.

## Docker sandbox

`docker/` contains a Compose stack with PostgreSQL, a scope proxy and a Kali-based sandbox on separate management and internal networks.

```bash
cd docker
export POSTGRES_PASSWORD="replace-with-a-strong-password"
docker compose config          # inspect first
docker compose up -d --build
docker compose down            # add -v only if you want to delete the database volume
```

The proxy does not replace reviewing your plan and network setup. Verify that all traffic paths are constrained before relying on it.

## Engagement platform

A persistent, scope-enforced workflow alongside the benchmark commands: Rules of Engagement, objectives, leased agent tasks, human approvals, a knowledge graph, evidence hashing, finding verification states, a fixed security-tool adapter registry, and Playwright-based application mapping.

```bash
0prompt engagement create local-review --target http://127.0.0.1:3000
0prompt roe init <engagement-id> --target http://127.0.0.1:3000
0prompt engagement start <engagement-id>

0prompt agent register recon --capability discovery --permission discovery
0prompt objective create <engagement-id> --name "Map the local application" \
  --success "Authorized routes are inventoried"
0prompt task create <engagement-id> --title "Record authorized target" \
  --agent recon --capability discovery --target http://127.0.0.1:3000
0prompt task run <engagement-id> --worker recon --max-tasks 1

0prompt asset list <engagement-id>
0prompt graph show <engagement-id>
0prompt reassess <engagement-id>
```

Existing v0.x results carry forward: `0prompt verify import-legacy <engagement-id>` and `0prompt graph import-legacy <engagement-id> --session <id>`. Imported statuses are provenance only and stay unverified until new evidence is collected.

> [!NOTE]
> This platform is in progress. Adapter processes are not yet container- or network-isolated, authenticated browser profiles and browser verification replay are unimplemented, and reassessment jobs are queued rather than executed by a background worker. Read the [engagement guide](docs/engagement-engine.md), [RoE guide](docs/rules-of-engagement.md), [browser mapping](docs/browser-assessment.md) and [security model](docs/security-model.md) before using active adapters.

## Security and privacy

- Assess only endpoints you own or have explicit written permission to test.
- Keep allowlists narrow; set request, time, token, rate and concurrency budgets.
- Don't put credentials in URLs. Use environment variables and secret references.
- `~/.0prompt/secrets.json` is mode `0600` but **not encrypted**.
- Responses and system prompts may be confidential. Consider `--no-store-responses` and protect the data directory and exported reports.
- Model output is untrusted: terminal escapes are stripped and HTML is escaped in reports.
- Redirects are refused; configure the final endpoint URL.

More in [docs/security.md](docs/security.md).

## Documentation

| | |
|---|---|
| [Usage](docs/usage.md) | [CLI reference](docs/cli-reference.md) |
| [Interactive shell](docs/interactive-shell.md) | [Methodology](docs/methodology.md) |
| [Architecture](docs/architecture.md) | [Multi-agent system](docs/multi-agent-system.md) |
| [Extending / plugins](docs/extending.md) | [Troubleshooting](docs/troubleshooting.md) |
| [Deployment](docs/deployment.md) | [Testing](docs/testing.md) |

## Project layout

```text
src/          TypeScript source (cli, shell, agent, orchestrator, platform/, storage/ ...)
dist/         Compiled output (generated by `npm run build`)
docs/         Guides and reference
docker/       Compose stack: PostgreSQL, scope proxy, Kali sandbox
examples/     Sample dataset and mock server
test/         Node test suites
assets/       Mascot artwork
```

## Development

```bash
npm install
npm run build      # tsc
npm test           # build + node --test
npm run mock       # local mock endpoint
```

Contributing guidelines:

- Keep evaluation independent from test generation.
- Don't add network calls or targets beyond those the operator configures.
- Keep scope enforcement and authorization checks intact.
- Add tests for behavioural changes and document new flags and commands.

See [docs/extending.md](docs/extending.md) for plugin contracts.

## Status

This README describes the repository snapshot. Not every subsystem has been independently audited or production-hardened. Before relying on 0prompt in production, validate Docker isolation, proxy enforcement, workflow scheduling, plugin loading, credential handling and each provider adapter in a controlled environment.

## License

[MIT](LICENSE)
