# Interactive terminal UI

The interactive shell keeps completed output in terminal scrollback and places live work at the bottom of the screen.

## Mascot and layout

The header renders the canonical red bot in terminal half-block characters sampled from `assets/mascot/0prompt-bot.webp`. A terminal cell displays two vertical pixels, compensating for terminals whose character cells are taller than they are wide. The full and compact variants use the same proportions; the image asset remains the source of truth.

## Live activity

While the assistant or an assessment is working, the status line reports elapsed time, completed model requests, executed local read-only tools, and provider-reported token usage. The activity list shows model/provider requests, tool names, sanitized arguments, completion status, duration, and input/output token counts where available. During an orchestrated run it also surfaces loaded skill names, agent handoffs, and safe command/activity events so the operator can follow the execution transcript.

The assistant can call only these local read-only tools from chat:

- `list_targets`
- `list_findings`
- `list_assessments`
- `get_assessment`

They inspect saved 0prompt metadata. They cannot run shell commands, launch scans, change scope, approve actions, or modify records. To start an assessment, the assistant suggests a slash command and asks the operator to approve it.

Use `/activity` after a turn to review the most recent activity. `/status` and `/cost` show session-wide provider usage.

## Reasoning visibility

The UI displays a provider-authored reasoning summary only when the API returns a field explicitly labelled as a summary. It does not expose hidden chain-of-thought or private reasoning fields. Many providers return no summary; in that case, the observed model requests, tool calls, progress events, and measured usage remain visible.

Token totals are provider-reported. If the provider omits usage metadata, the TUI reports usage as pending/unavailable rather than presenting an estimate as an exact count.

## Slash-command picker

Typing `/` opens a scrollable list of commands (seven rows visible) that narrows as you type. Use `↑`/`↓` (wrapping) or `PgUp`/`PgDn` to move, `Tab` to complete, `Enter` to run and `Esc` to cancel. The catalogue lives in `src/slash.ts`; custom commands from `<data dir>/commands/*.txt` appear in the list automatically.
