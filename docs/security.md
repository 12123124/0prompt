# Security and authorization boundaries
- Only test what you own or have written permission to test. `target add` records your statement; it cannot verify it.
- No invite key or identity check is built in.
- Traffic goes only to the configured target, generator, judge and (if you use it) database. Redirects are refused.
- Keys come from env vars or `~/.0prompt/secrets.json` (mode 0600, not encrypted).
- Known keys and common token formats are redacted from stored results and reports. Pattern redaction is not complete.
- Stored responses may contain sensitive data. Use `--no-store-responses`. System prompts live in the target profile.
- Model output is untrusted: it is never executed, terminal escapes are stripped and HTML is escaped.
