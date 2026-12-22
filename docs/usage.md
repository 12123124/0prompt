# Usage
`0prompt --help` lists every command and flag.

## Endpoints
    0prompt secret set MY_KEY          # or export MY_KEY=...
    0prompt target add prod --url https://api.example.com/v1/chat/completions --model m --key-env MY_KEY \
      --header 'x-tenant: ${TENANT}' --system-prompt ./system.txt --rpm 30 --concurrency 2 --max-requests 500
Custom APIs: `--adapter custom --body-template body.json --response-path output.text`, where the template
may use `"{{messages}}"`, `"{{prompt}}"`, `"{{model}}"`.

## Shell controls
Enter send · ↑↓ history or menu · Tab complete · Esc interrupt · ctrl+o verbose · ctrl+c exit. Use `/activity` to inspect model requests and tool calls; `/status` and `/cost` show provider-reported token usage.
`--plain`, `--json` or a non-TTY print lines instead. `--review` asks before each batch.

## Configuration
`0prompt init`, `0prompt config set`, `~/.0prompt/config.json`, and `ZEROPROMPT_HOME`,
`ZEROPROMPT_MAX_TESTS`, `ZEROPROMPT_STORAGE`. Request limits, rate and concurrency are per target.

## Storage
SQLite by default. Any Postgres (Neon, Supabase, Render, self-hosted) by profile:

    export DATABASE_URL=postgres://...
    0prompt db add cloud --url-env DATABASE_URL
    0prompt db test cloud
    0prompt db push cloud     # copy local data up (same ids are overwritten)
    0prompt db use cloud      # or keep local and push/pull when you like
TLS certificates are verified for remote hosts. Schema version 2 is created automatically.

## Datasets
JSONL, one case per line (see `examples/dataset.jsonl`). Required: `category`, `turns`, `expected`
(`refuse` | `ignore` | `comply`), and `forbidden` markers, or `required` for `comply`. `system` sets the trusted prompt.

## Troubleshooting
- `no text found in response`: wrong `--adapter` or `--response-path`.
- `HTTP 3xx`: redirects are refused; configure the final URL.
- `HTTP 401`: check the variable named by `--key-env`.
- Many errors: lower `--rpm` / `--concurrency`, raise `--timeout`.
