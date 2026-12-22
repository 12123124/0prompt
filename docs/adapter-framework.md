# Security tool adapters

The adapter registry is a fixed allow-list. Agents cannot provide executable names or arbitrary command strings. Each command is built by code and passed to `spawn` as an argument array with `shell: false`.

## Supported adapter IDs

| Adapter | Executable | Behavior |
|---|---|---|
| `playwright` | Playwright runtime | Use `0prompt browser map` |
| `nuclei` | `nuclei` | JSONL template scan, rate limit 2, concurrency 1 |
| `nmap` | `nmap` | Service identification, top 100 ports, `-T2` |
| `semgrep` | `semgrep` | JSON static scan of a selected directory |
| `gitleaks` | `gitleaks` | Directory scan with redaction enabled |
| `trivy` | `trivy` | Filesystem vuln/misconfiguration/secret scanners |
| `zap` | `zap-baseline.py` | Baseline assessment profile |
| `git` | `git` | Read-only repository status |

```bash
0prompt adapter list
0prompt adapter show nmap
0prompt adapter health
0prompt adapter run git <engagement-id> --path ./repo
```

Network scanners require active RoE and an approved `active-scan` request. Static tools require an in-scope engagement and a valid local directory. Process timeout is capped at five minutes and stdout/stderr buffers are capped at one megabyte each.

## Isolation boundary

The current runner uses safe argument arrays, timeouts, output caps, abort handling and audit records. It does **not** yet create per-task Docker containers, apply OS CPU/memory/network limits, mount a read-only workspace, or enforce a separate network namespace. Do not treat the current adapter runner as a hostile-code sandbox. Do not install untrusted third-party plugins into this process.

## Custom adapters

A stable external adapter SDK and third-party trust/signature model are not yet implemented. The current registry is intentionally static; add new adapters through reviewed source changes until the plugin SDK lands.
