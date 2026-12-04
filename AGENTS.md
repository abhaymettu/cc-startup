# AGENTS.md

Guide for coding agents working in this repo.

## Layout

- `DESIGN.md`: the spec. Every behaviour change starts there.
- `bin/cc-startup.js`: entry. `src/cli.js` parses flags and maps errors to exit codes.
- `src/discover.js`: settings, plugins, MCP config, memory and listings into one item list; duplicate hooks and files dropped here.
- `src/settings.js`, `src/plugins.js`, `src/memory.js`, `src/listings.js`: one source each.
- `src/run-hooks.js`, `src/run-mcp.js`: the only code that starts processes.
- `src/tokens.js`: token counts; `src/report.js`: totals, cut lists, what-if; `src/html.js`: the chart.
- `test/cc-startup.test.js`, `test/fixtures/`: tests are titled with the DESIGN.md section they prove (`S2`, `S6`, ...).

## Rules

- Read-only: nothing outside `--out` is ever written. Tests hash every fixture file before and after.
- Fail closed: malformed input throws `MalformedInputError` (exit 2) naming the file. Never turn it into an empty list or a 0.
- Runtime failures stay visible: a hook or server that fails is `ran: false` with a reason, never dropped.
- Tests never read the real machine config: set `HOME`, `CLAUDE_CONFIG_DIR` and `CC_STARTUP_MANAGED_DIR` to fixture paths (the helpers do).
- Token goldens are checked against `countTokens` from `@anthropic-ai/tokenizer` directly, not through `src/tokens.js`.
- One runtime dependency, pinned exactly. No network in the HTML.

## Check

```sh
npm ci && npm test
```
