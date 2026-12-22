# Browser assessment

Browser mapping is implemented in `src/platform/browser.ts` using Playwright Chromium. It is an explicit discovery operation; it does not automatically submit forms or run active tests against every discovered endpoint.

## Install

```bash
npm install playwright
npx playwright install chromium
```

Playwright is optional for the base CLI. Without it, `0prompt browser map` reports the exact install command.

## Map an authorized app

```bash
0prompt browser map <engagement-id> https://staging.example.com --max-pages 20 --screenshots
0prompt browser routes <engagement-id>
0prompt browser sessions
```

The mapper performs bounded breadth-first traversal, blocks non-HTTP and out-of-scope requests, captures links/forms/input metadata, request and response metadata with sensitive headers redacted, response security-header presence, cookie attributes without cookie values, console warnings/errors and uncaught page errors, DOM snapshots with form values removed, and optional screenshots. It adds route/endpoint nodes to the engagement graph and stores artifacts as evidence.

Client-side signals such as mixed-content references, insecure form actions, password forms, source-map references, possible secret markers and dangerous DOM sinks are candidate signals only. They are not automatically promoted to verified findings.

## Current limitations

- Chromium only; Firefox and WebKit are not wired.
- Manual login workflows, persisted authenticated profiles, cookie import/export and secret-reference-backed authentication are not implemented.
- Form submission is intentionally not automated.
- Browser mapping is a discovery tool, not a general-purpose authenticated crawler or exploit runner.
- Replayable finding-specific browser verification procedures remain to be implemented.
