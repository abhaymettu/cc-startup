# cc-startup

What a Claude Code session pays before your first prompt: wall time for every SessionStart hook and MCP server, and the context tokens of every CLAUDE.md, skill, agent, tool schema and hook output. One flame chart, one ranked cut list.

```sh
cd your-project
npx github:abhaymettu/cc-startup
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/before-dark.png">
  <img alt="Flame chart of a real setup: seven SessionStart hooks of 20 to 193 ms run together, four stdio MCP servers take 148 to 779 ms, the session start critical path is 809 ms. Context before the first prompt is 23,191 tokens: skill listing 7,781, MCP schemas 9,968, CLAUDE.md 4,255, hook output 655, agent listing 532." src="docs/before-light.png" width="100%">
</picture>

## What it measures

| Cost | How |
| --- | --- |
| SessionStart hook time | runs every hook that matches `startup`, together, with the same stdin JSON Claude Code sends; start and end per hook |
| MCP server time | spawns each stdio server, times `initialize` and `tools/list` |
| Tool schema tokens | the `{name, description, input_schema}` of every tool the server lists |
| CLAUDE.md tokens | managed, user and project files, `@imports` followed to depth 5 |
| Skill and agent tokens | the frontmatter `name: description` line, which is what the listing loads |
| Hook output tokens | stdout, or `hookSpecificOutput.additionalContext`, as Claude Code injects it |

Sources match what Claude Code loads: managed, user, project and local settings; `~/.claude.json` and approved `.mcp.json` servers; enabled plugins with their hooks, servers, skills and agents. An identical hook command from the same plugin, or from settings, runs once and a file reached twice through a symlink counts once, as in Claude Code.

## The cut list

```
cc-startup: wall 809.2 ms, 23191 approximate tokens
Time cuts (ms):
1. 779.3  mcp  arxiv  user
2. 628.2  mcp  playwright  user
3. 275.2  mcp  vault-memory  user
Token cuts (approximate tokens):
1. 4092  mcp  playwright  user
2. 3839  mcp  arxiv  user
3. 3409  memory  user CLAUDE.md  user
Plugin cuts (approximate tokens, longest hook or server ms):
1. 3944  pstack@pstack-claude  72 items  59.3 ms
```

`--what-if 3` draws the same chart with the top 3 time cuts and top 3 token cuts taken out. Nothing is changed; the totals are recomputed from what remains.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/after-dark.png">
  <img alt="The same setup after the top 3 cuts, simulated: wall time 809 ms to 254 ms, context 23,191 to 11,679 tokens. The three cut MCP servers stay on the chart as dashed rows." src="docs/after-light.png" width="100%">
</picture>

## Options

| Flag | Default | |
| --- | --- | --- |
| `--cwd DIR` | current dir | project the session would start in |
| `--config-dir DIR` | `$CLAUDE_CONFIG_DIR`, else `~/.claude` | Claude Code config dir |
| `--out DIR` | `./cc-startup-report/` | `cc-startup.html` and `cc-startup.json` go here |
| `--what-if N` | 0 | simulate removing the top N cuts of each kind |
| `--no-run` | off | static only: no hook or server is started, times read `not run` |
| `--timeout-ms MS` | hook's own `timeout`, else 60 s; servers 30 s | per hook and per server |
| `--json` | off | print the JSON report instead of the cut list |

## Read-only, and what it does run

It never writes to settings, CLAUDE.md, skills, plugins or MCP config. It writes only `--out`.

It does run your SessionStart hooks and stdio MCP servers, exactly as a session start would, so their side effects happen once more. `--no-run` skips them and still counts every static token.

Malformed input stops it: invalid JSON in any settings, MCP or plugin file (`plugin.json` included), a hook with no command, a bad matcher regex, or an unset `${VAR}` in a server config exits 2 with the file named. It never reports a broken config as zero. A hook or server that fails at runtime stays on the chart, hatched, with the reason in text, and is listed under `Failed` on stdout.

A hook is named by its script or program, never by an argument: the name must be a file or command that exists, else the hook shows as `SessionStart hook 1.2`. Server error messages are not shown, only their code, so the chart is safe to post.

## Numbers to read with care

- Tokens come from `@anthropic-ai/tokenizer@0.0.4`, Anthropic's published Claude tokenizer. Current models tokenize differently, so counts are approximate; the ranking is what matters.
- Wall time is the parallel critical path. Claude Code starts hooks and servers together, so the slowest one sets it.
- Remote (`http`, `sse`) MCP servers are listed, not measured. Built-in tool schemas and slash commands are not counted.

## Tests

`npm test`: fixture config dirs with hooks that sleep a known time and write a sentinel with their own timestamps, a fixture MCP server with a known tool list, and malformed configs.

- Each hook reported as run has a sentinel, each sentinel belongs to a hook reported as run, and a missing command shows `ran: false`.
- Reported durations agree with the hooks' own timestamps; token counts equal the tokenizer run on strings the tests write out by hand; counted tools equal the server's declared list.
- Every malformed input exits 2 and writes nothing. Every fixture file has the same hash and mtime after a run.

Node 18 or newer. MIT.
