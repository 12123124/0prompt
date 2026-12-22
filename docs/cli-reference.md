# Platform CLI reference

The full legacy CLI is documented by `0prompt --help`. Platform commands currently implemented:

```text
engagement create|list|show|start|pause|resume|stop|cancel|archive|export|import
roe init|update|show|validate
objective create|list|show|status|assign
task create|list|claim|run|finish|authorize
agent register|list|show|heartbeat
asset add|list|show
graph show|query|export|add|link|neighbors|import-legacy
browser map|routes|sessions
adapter list|show|health|test|run
evidence add|list|show|verify|export
verify create|list|show|history|transition|import-legacy
approval request|list|show|approve|reject
emergency-stop
emergency-resume
reassess
```

Run `0prompt --help` for flags. All platform records are stored in the configured database. Use `ZEROPROMPT_HOME` to isolate a local profile for tests or development.


## Importing legacy assessment data

The original `finding` records and `attack-graph` snapshots are preserved. Import them explicitly into a scoped engagement:

```bash
# Imports only legacy findings whose target URLs are inside this engagement's RoE.
0prompt verify import-legacy <engagement-id>

# Select a legacy exploration session explicitly; this does not trigger a scan.
0prompt graph import-legacy <engagement-id> --session <legacy-session-id>
```

Legacy finding status is retained as provenance, not accepted as current proof. Imported records begin as unverified leads and require new, hash-verified evidence before verification. Raw prompts, transcripts, and response bodies are intentionally not imported. Legacy graph import preserves bounded node/edge metadata, removes sensitive-key fields, and links the imported session into the selected engagement graph.
