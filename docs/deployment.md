# Development and deployment

Requirements: Node.js 22.13+, npm, and a writable data directory. SQLite is the default local store. PostgreSQL can be configured through the existing database profile commands.

```bash
npm install
npm run build
npm test
npm link
0prompt --help
```

To use the optional browser subsystem:

```bash
npm install playwright
npx playwright install chromium
```

Install Nuclei, Nmap, Semgrep, Gitleaks, Trivy or OWASP ZAP separately when their adapters are needed. Keep the execution environment restricted; the current runner provides argument safety, timeout and output limits but not per-process container isolation. Do not run untrusted plugins or tools on a privileged host.

Set `ZEROPROMPT_HOME` to choose a custom local profile directory. Keep database credentials and API keys out of command-line arguments and reports.
