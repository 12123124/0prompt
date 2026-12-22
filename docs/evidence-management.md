# Evidence management

Evidence is engagement-scoped and stores type, content, SHA-256 digest, source, timestamp, optional task/finding references, byte length and redaction metadata. Sensitive keys (authorization, cookie, password, secret, API key and token) are replaced with `[REDACTED]`; common token patterns are also redacted. Evidence byte length is checked against the RoE limit.

Supported evidence types include HTTP and response metadata, browser screenshots, DOM snapshots, console logs, tool output, static locations, configuration snapshots, reproduction traces and notes.

```bash
0prompt evidence add <engagement-id> --type note --content "Operator observation"
0prompt evidence list <engagement-id>
0prompt evidence show <evidence-id>
0prompt evidence verify <evidence-id>
0prompt evidence export <evidence-id> --out evidence.json
```

Integrity verification recalculates SHA-256 over the normalized stored content and compares it to the stored digest. Redaction reduces leakage risk but is not a guarantee that all secrets or personal data are removed. Avoid collecting response bodies unless they are necessary and authorized.
