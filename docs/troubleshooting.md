# Troubleshooting

- **`Playwright is not installed`** — install the optional package and Chromium with the commands in [Browser assessment](browser-assessment.md).
- **`No registered agent`** — run `0prompt agent register <id> --capability <cap> --permission <permission>` before creating tasks.
- **Task remains blocked** — inspect dependencies, agent health, declared permissions, target scope and approval ID.
- **Active adapter denied** — ensure the engagement has active RoE, `active` category allowance, a matching `active-scan` approval from another actor, and attach it using `task authorize` when using queued tasks.
- **Scope blocked** — make sure the requested scheme, host and path match an explicit RoE target; excluded paths override allows.
- **Evidence integrity failed** — do not edit stored evidence records manually; collect new evidence and preserve the original record for audit.
- **Tool not found** — install the exact executable and check with `0prompt adapter health`.
- **Full npm install times out** — check DNS/network access to the npm registry, then retry `npm ci`.
- **PostgreSQL behavior** — run `0prompt db migrate <profile>` and `0prompt db health`; remote connections require a valid TLS configuration.
