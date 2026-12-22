# Evidence-backed finding verification

Platform findings use a controlled state machine:

`discovered -> suspected -> verification_pending -> verified -> independently_reproduced -> remediated`

Additional states include `rejected`, `false_positive`, `unable_to_verify`, `reopened` and `regression_detected`. Invalid transitions are rejected and every transition is appended to finding history.

```bash
0prompt verify create <engagement-id> --title "Missing security header" --category configuration --actor discovery-agent
0prompt verify transition <finding-id> suspected --actor discovery-agent --reason "Candidate observed"
0prompt verify transition <finding-id> verification_pending --actor reviewer --reason "Start deterministic verification"
# collect fresh evidence after entering verification_pending
0prompt evidence add <engagement-id> --type http-metadata --content '{"status":200}' --finding <finding-id>
0prompt verify transition <finding-id> verified --actor verifier --reason "Reproduced" --evidence <evidence-id>
# collect a second, fresh evidence item as a separate verifier
0prompt verify transition <finding-id> independently_reproduced --actor independent-reviewer --reason "Separate reproduction" --evidence <new-evidence-id>
```

Verified and independently reproduced states require new hash-valid evidence captured after the current verification checkpoint. Independent reproduction requires a different actor from the discovery actor. Model-generated interpretations can be recorded as context but cannot alone advance a finding to verified.

The verification service provides state transitions and evidence checks. It does not yet automatically spawn a second LLM agent or automatically run every reproduction procedure; an operator or separately scheduled verifier performs the next transition.
