# cc-startup: design

Object: a read-only profiler of what a Claude Code session pays before the first prompt.
Two costs: wall time (SessionStart hooks, stdio MCP server spawn to `tools/list`) and context tokens (CLAUDE.md files, skill and agent listings, MCP tool schemas, SessionStart hook output).
Output: one self-contained flame chart HTML, a ranked cut list on stdout, and a JSON report.
It never writes to any settings, CLAUDE.md, skill, plugin or MCP file.

## 1. Command line

```
npx cc-startup [--cwd DIR] [--config-dir DIR] [--out DIR] [--what-if N] [--no-run] [--timeout-ms MS] [--json]
```

- `--cwd`: project directory the session would start in. Default: process cwd.
- `--config-dir`: Claude Code config dir. Default: `$CLAUDE_CONFIG_DIR`, else `~/.claude`.
- `--out`: directory for `cc-startup.html` and `cc-startup.json`. Default: `--cwd`'s `./cc-startup-report/`. This is the only place the tool writes.
- `--what-if N`: also draw the chart with the top N time cuts and top N token cuts removed (simulated, nothing is changed). Default 0.
- `--no-run`: static only. No hook or server is started; time columns read `not run`, never 0.
- `--timeout-ms`: per hook and per server. Default: the hook's own `timeout` (seconds, Claude Code's field) else 60000 for hooks; 30000 for servers.
- `--json`: print the JSON report to stdout instead of the cut list.

Exit codes: 0 report written; 2 malformed input (section 6); 1 internal error; 130, 143 or 129 on SIGINT, SIGTERM or SIGHUP, after killing the process group of every hook and server still running.
`--cwd` must be an existing directory and `--timeout-ms` a positive number, else exit 2.

## 2. Discovery (static)

Config dir `C` and project dir `P` as above. Each item gets a stable id `<kind>:<source>:<name>`.

Settings files, merged in this order, all hooks from all files kept (Claude Code runs every matching hook):
1. managed: `/etc/claude-code/managed-settings.json` (Linux), `/Library/Application Support/ClaudeCode/managed-settings.json` (macOS)
2. user: `C/settings.json`
3. project: `P/.claude/settings.json`
4. local: `P/.claude/settings.local.json`

A missing file is skipped and listed in the report under `sources` with `present: false`.
Tests can point the managed path elsewhere with env `CC_STARTUP_MANAGED_DIR`.

SessionStart hooks: entries under `hooks.SessionStart[]` whose `matcher` is absent, empty, `*`, or a regex matching `startup`. Each `hooks[]` element with `type: "command"` is one item. Other types are listed as `skipped: unsupported type`.
A hook's `name` is its own `name` field if set, else a short label: the basename of the first word that ends in a script extension (`.py`, `.sh`, `.js`, `.mjs`, `.ts`, `.rb`, ...), else the basename of the first word that is not a shell, interpreter or wrapper (`sh`, `bash`, `env`, `python3`, `node`, `npx`, ...); once a simple command's program word is read (or hidden behind a variable such as `$SHELL`), its other words are arguments and only a script file among them can name the hook; a wrapper flag of unknown arity (`uv run --index-url URL tool`) stops naming that command, so the label falls back to the wrapper (`uv`); shell `-o NAME`, `-O NAME`, `+o NAME` values and the positional words after `-c CODE` or `-s` are skipped; every candidate name (script or program) must resolve to an existing file from the hook's cwd (with `~`, `$HOME`, `$CLAUDE_PROJECT_DIR` and `$CLAUDE_PLUGIN_ROOT` expanded) or an executable on PATH (relative PATH entries from the hook's cwd; a quoted or backslash-escaped `$` or `~` stays literal), so a misread argument never becomes a name (wrapper names from the fixed list need no check; `command -v NAME` only looks NAME up, so it is named `command`); a hook with no such word is named by its position, `SessionStart hook <entry>.<hook>`, both 1-based (the first hook of the first entry is `SessionStart hook 1.1`); the order is: first resolving script file, first resolving program, the inner `sh -c` command's name, first wrapper, then the position name; redirects and their targets (`> out.sh`), after an interpreter (`node`, `python3`, ...) every word but a script file (inline code, module names, flag arguments), heredoc bodies, `sh -c` positional words, comments, wrapper flag values (`env -u NAME`, `timeout -k 5s`), numbers and durations, flags and `KEY=value` words skipped, words split the way `sh` splits them (quotes, backslashes, `$(...)`, `$((...))`, `${...}` and backticks group; only space, tab and newline separate; a backslash-newline joins lines); `sh -c '...'` is named by its inner command; with neither, the first wrapper's name (`node`), else `hook`. Raw command text is never used as a name. The full command stays in `command`.
An identical command from the same plugin root, or from settings, reached twice (two settings files, or user and project being the same file) runs once, as Claude Code does; the later one is listed `skipped: duplicate`. Deduplication is scoped to one plugin root, with settings as one scope of its own: the same command text in two different plugins, or in a plugin and in settings, runs once in each.

Plugins: `enabledPlugins` (merged across settings files, later file wins per key) entries set to `true`, resolved through `C/plugins/installed_plugins.json` (version 2: `plugins[name]` is a list of installs; the one whose `projectPath` is `P`, else the one with no `projectPath` at user scope; an install whose `installPath` is not an existing directory counts as not installed). A plugin contributes `hooks/hooks.json` (same shape as settings `hooks`, `${CLAUDE_PLUGIN_ROOT}` expanded to the install path), `.mcp.json` (either `{mcpServers: {...}}` or the flat `{name: server}` map; any other shape is malformed input), `.claude-plugin/plugin.json` `hooks` and `mcpServers` (inline objects or a path inside the plugin; a path outside it is malformed input), `skills/*/SKILL.md`, `agents/*.md`, and plugin.json `skills` / `agents` (a path or list of paths: a directory of skills, a single skill directory, a directory of agents, or one agent file). An enabled plugin with no usable install entry is listed in `sources` as `skipped: not installed`.

MCP servers:
- user: `C/.claude.json` top-level `mcpServers`, and `projects[P].mcpServers`. If `C` is `~/.claude`, the file is `~/.claude.json`.
- project: `P/.mcp.json` `mcpServers`, kept only when `enableAllProjectMcpServers` is true or the name is in `enabledMcpjsonServers`, and dropped when in `disabledMcpjsonServers` (settings keys, merged).
- plugin: as above.
- Same name in more than one scope: local/project-scoped beats user beats plugin; the loser is listed `skipped: shadowed`.
- `type` absent or `stdio` is spawned. `http` and `sse` are listed `not measured: remote` with no time and no schema tokens.
- `${VAR}` and `${VAR:-default}` in `command`, `args`, `env` are expanded from the environment; a missing var with no default is a malformed-input error naming the server (section 6).

CLAUDE.md files (memory), each one item:
- managed: `/etc/claude-code/CLAUDE.md` or `/Library/Application Support/ClaudeCode/CLAUDE.md` (same override env)
- user: `C/CLAUDE.md`
- project: every `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md` from `P` up to the filesystem root (stopping at `$HOME`'s parent)
- `@path` imports in those files (not inside code spans or fenced blocks, by CommonMark rules: a span closes only on a backtick run of its own length and may cross line endings but not a blank line, a fence only on a line of the same character at least as long as the opening run), resolved relative to the importing file, `~` expanded, depth limit 5, each imported file counted once as its own item with `importedBy`. An import that does not exist is listed `skipped: not found`; one that is a directory is listed `skipped: not a file`; neither stops the run.

Skills: `C/skills/*/SKILL.md`, `P/.claude/skills/*/SKILL.md`, plugin skills. Only the frontmatter `name` and `description` are in context at start, so only they are counted (the string `name: description`). Values are read as YAML scalars: plain (continuation lines joined by a space), single or double quoted, block literal `|` and folded `>` with `-` / `+` chomping and indentation indicators (`|2`), exactly as YAML 1.2 defines them: `+` keeps trailing blank lines, folding keeps breaks around blank and more-indented lines, `''` in single quotes is `'`, double-quote escapes (`\n`, `\t`, `\"`, `\\`, `\xNN`, `\uNNNN`) are decoded, and ` #` starts a comment on a plain scalar.
Agents: `C/agents/*.md`, `P/.claude/agents/*.md`, plugin agents, counted the same way from frontmatter.
A CLAUDE.md, SKILL.md or agent file reached by two paths as the same kind (same kind and realpath, for example through a symlink, or `$HOME/.claude` seen as both user and project) is counted once, at its first source in the order above; the others are listed `skipped: duplicate` with 0 tokens.
A SKILL.md or agent file with no frontmatter or no `description` is listed with 0 tokens and `note: no description` (it is not loaded into the listing). A skill with no frontmatter `name` is named by its directory and counted under that name, as Claude Code does; an agent with a `description` but no `name` is listed with 0 tokens and `note: no name`, since Claude Code does not load it.

## 3. Measurement (run)

Hooks run the way Claude Code runs them at startup: all matched SessionStart hooks start together. Spawns yield to the event loop between them, so an exit is stamped when it happens, not after later spawns.
- Command run with `/bin/sh -c <command>`, cwd `P`, env = current env plus `CLAUDE_PROJECT_DIR=P` and, for plugin hooks, `CLAUDE_PLUGIN_ROOT`.
- stdin: one JSON line `{"session_id":"cc-startup-<pid>","transcript_path":"","cwd":P,"hook_event_name":"SessionStart","source":"startup"}`, then EOF.
- Recorded per hook: start and end offsets from profile start (ms, `performance.now()`), exit code, signal, stdout bytes, stderr bytes, timed out (bool).
- A hook ends when its shell exits. Output is read for up to 100 ms more, so a process the hook put in the background (holding stdout open) neither stretches the time nor is killed; only a hook that times out has its process group killed.
- A hook is `ran: true` only when the shell spawned it and it exited by itself (not killed by timeout) with an exit code other than 126 or 127. Otherwise `ran: false` with the reason (`spawn error`, `exit 127: command not found`, `exit 126`, `timeout`). A hook with `ran: false` still shows its time, drawn hatched and labelled with the reason, and is never ranked as a time cut.
- Context tokens of a hook: its stdout as Claude Code injects it: when stdout parses as JSON with `hookSpecificOutput.additionalContext` (string), that string; otherwise the whole stdout when exit code is 0; otherwise 0.

stdio MCP servers start together with the hooks (Claude Code connects in parallel).
- Spawn `command` + `args` with merged `env`, cwd `P`. Send JSON-RPC `initialize` (protocolVersion `2025-06-18`, clientInfo `{name:"cc-startup",version}`, empty capabilities), wait for its result, send `notifications/initialized`, then `tools/list` (following `nextCursor` until absent).
- Recorded: spawn offset, initialize-result offset, tools/list-complete offset, tool count. Then the child is killed (SIGTERM, SIGKILL after 2 s).
- A server is `ran: true` exactly when `initialize` returned a result. Spawn failure, exit before that result, non-JSON-RPC output, an error response or a timeout before it give `ran: false` with the reason and stderr's last 500 bytes. An error response's reason is `error response <code>`; its message is server text that may echo a key, so it is never shown. Blank stdout lines are ignored; any other line that is not a JSON object with `jsonrpc: "2.0"` is non-JSON-RPC output.
- `tools/list` is sent only when the initialize result declares a `tools` capability; otherwise the server has 0 tools and ends at initialize. A failure after initialize (error response, exit, timeout during `tools/list`) keeps `ran: true`, counts the tools listed so far, and is recorded as `note`.
- Schema tokens: for each tool, the JSON string of `{name, description, input_schema}` (input_schema = `inputSchema`), tokens summed per server.

`--no-run` skips this section entirely.

## 4. Tokens

Tokenizer: `@anthropic-ai/tokenizer` pinned to `0.0.4` in `package.json` and `package-lock.json`. The count of a text is what that package's `countTokens(text)` returns (NFKC, then encode with all special tokens allowed); the tool builds the package's tokenizer once per run (`getTokenizer()`) instead of once per call, and a test checks the two give the same number.
It is Anthropic's published Claude tokenizer; current models tokenize differently, so counts are labelled approximate everywhere they are shown. Bytes (UTF-8) are reported beside tokens for every item.

## 5. Report

`cc-startup.json`: `{version, tokenizer: "@anthropic-ai/tokenizer@0.0.4", cwd, configDir, sources[], items[], totals, cuts}`.
Item: `{id, kind: hook|mcp|memory|skill|agent, source: managed|user|project|local|plugin:<name>, name, path?, command?, ran?, reason?, startMs?, endMs?, initMs?, tools?, bytes, tokens, skipped?, note?}`.
Totals: `wallMs` = max end offset over items with `ran: true` (the parallel critical path), `hookMs` and `mcpMs` the same per kind, `tokens` and `bytes` summed over all counted items, plus per-kind token sums.

Cut list: two rankings, each descending, ties broken by id ascending.
- Time cuts: items with `ran: true` and kind hook or mcp, by duration (`endMs - startMs`).
- Token cuts: items with `tokens > 0`, by tokens.
- Plugin cuts: one entry per `plugin:<name>` source with any counted item: summed tokens, item count, and the longest ran hook or server duration; by tokens, then ms, then name. A plugin is the unit a user can switch off.

What-if (`--what-if N`): the top N of each ranking are removed and totals recomputed from the rest (wall = max end of what remains; token sums less the removed). No process is rerun. The HTML shows the before view and then the after view, each with its totals.

Stdout (default): a header line with wall ms and total tokens, then the time and token rankings as numbered lines `N. <ms or tokens>  <kind>  <name>  <source>`, top 10 each, then the plugin ranking `N. <tokens>  <plugin>  <items> items`, followed by `  <ms> ms` (no brackets) when the plugin's longest hook or server ran for more than 0 ms and left off otherwise, then, when any hook or server has `ran: false`, a `Failed (not in the rankings):` block with one `  <kind>  <name>  <source>  <reason>` line each, then, when any ran item has a `note`, a `Notes:` block in the same form, then the HTML path.

## 6. Malformed input fails loudly

Exit 2 with one line on stderr naming the file and the problem, no report written, and any `cc-startup.json` / `cc-startup.html` already in `--out` removed, when:
- a settings file, `.claude.json`, `.mcp.json`, `installed_plugins.json`, plugin `hooks.json` or plugin `.claude-plugin/plugin.json` exists but is not valid JSON, or its top level is not an object;
- a plugin.json `hooks` or `mcpServers` is present and is neither an object nor a path, or a plugin.json `hooks`, `mcpServers`, `skills` or `agents` path resolves outside the plugin's install path;
- `hooks` is present and not an object, `hooks.SessionStart` is present and not an array, an entry's `hooks` is not an array, or a command hook has no string `command`;
- `mcpServers` is not an object, or a stdio server has no string `command`;
- a server's `${VAR}` is unset with no default;
- a SessionStart `matcher` is present and not a string (`null` included), or not a valid regex.
An unreadable file (permissions) is also exit 2. A malformed input never becomes an empty list or a 0.

## 7. Flame chart HTML

Single file, no network, inline CSS and SVG.
- Layout: HTML rows in fixed columns (kind, name, bar track, value), so labels never overlap bars; summary tiles for wall ms, context tokens, hooks ran and servers started.
- Timeline: one row per hook and server, bar from start to end on a shared time scale; MCP bars split into spawn to initialize (lighter) and initialize to tools/list. Rows sorted by start, then longer first, then id. All remote servers share one row naming them, `not measured: remote`; not-run rows carry their reason as text; a failed row its reason, a ran row with a note its note.
- Token bars: one row per kind (skill listing, CLAUDE.md, mcp schema, hook output, agent listing), a stacked bar of its items widest first, the kind total and item count as text, and under it a visible line naming the top 3 items with their tokens (`+N more` past 3).
- What-if: a second view below the first, on the same scales; cut items stay as dashed, struck-through rows marked `cut`; a cut token item stays as a dashed segment in its kind's bar and as struck text `cut: <name> <tokens>` under it; and the tiles show the before value struck beside the after value.
- Cut list: the three rankings, top 10 each.
- A URL hash picks a view and theme for screenshots: `#before`, `#after`, plus `,light` or `,dark`. The cwd is shown with `$HOME` as `~`.
- Colours: Okabe-Ito (hooks `#E69F00`, mcp `#56B4E9`, memory `#009E73`, skill `#CC79A7`, agent `#0072B2`, hook output `#D55E00`), and every bar carries a text label with name and value; failed runs are hatched with the reason in text. Light and dark via `prefers-color-scheme`.
- Approximate-token note and tokenizer name in the footer.
- All names and paths are HTML-escaped. The HTML shows hook names, never full hook commands (a command can carry an inline secret); the full command is only in the JSON.

## 8. Read-only

The tool opens config, settings, CLAUDE.md, skill, agent and plugin files read-only and writes only `--out`. Hooks and servers it runs may themselves have side effects, the same ones a real session start has; `--no-run` avoids them.

## 9. Package

Node >= 18, ESM, plain JavaScript, one dependency (the tokenizer). `bin: {"cc-startup": "bin/cc-startup.js"}`. Tests: `node --test`. CI: GitHub Actions on ubuntu-latest and macos-latest, Node 18 and 22.

## 10. Tests decide done

Fixtures under `test/fixtures/<name>/` each hold a `config/` dir and a `project/` dir, run with `--config-dir`, `--cwd` and `CC_STARTUP_MANAGED_DIR` pointed inside the fixture, and `HOME` set to the fixture so nothing real is read.
- Timing order: hooks sleeping 0.1, 0.6, 2.0 s and a server that delays `initialize` by 1.2 s each measure within [sleep, sleep + 400 ms + load slack]; every pair whose windows cannot overlap ranks in sleep order, which on an idle machine (slack under 100 ms) is all six pairs, so the ranking is exact.
- Vacuous-truth guard: each fixture hook writes a sentinel file containing its own start and end epoch ms; every item reported `ran: true` has a sentinel, every sentinel belongs to an item reported `ran: true`, and a fixture with a missing command (exit 127) is reported `ran: false` with no sentinel. A floor asserts at least 3 hooks ran, so an empty run cannot pass.
- Differential testing: (a) each hook's reported duration is at least its own sentinel span and at most that span plus 150 ms plus the fixture's measured bookkeeping cost (20 times the median cost of the `sh` and `perl` starts the sentinel cannot see, capped at 1000 ms); (b) each item's token count equals `countTokens` run by the test on the exact expected string, written independently in the test (file text, `name: description`, tool JSON); (c) the fixture MCP server's declared tool list equals the tools the report counted.
- Exact token counts: golden numbers for each fixture item checked into the test.
- Fail closed: one fixture per section 6 bullet gives exit 2, names the file, writes no report.
- `--no-run`: no sentinel appears, time fields are `not run`.
- What-if: removing top N gives the exact recomputed totals.
- Read-only: every fixture file's SHA-256 and mtime are the same after a run.
