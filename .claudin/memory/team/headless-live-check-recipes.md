---
name: headless-live-check-recipes
description: Recipes for headless live checks — local MCP server, crafted resume, old-build control, CLI traps
type: feedback
---

These setups proved a fix end to end in a headless `claudindev -p` run, which unit suites cannot do. They were
worked out on 2026-12-12 for the opencode tools+MCP round. Run every one from a throwaway cwd, never the repo
([[headless-c-resumes-current-session]]).

**Why:** each took a failed attempt to find. A before/after pair against the released `claudin` turned "the
suite is green" into evidence a reviewer cannot argue with. On 12-12 that pair showed v1.2.5 running an MCP
tool twice and 400ing on a resumed bad image, while the branch did neither.

**How to apply:**
- **A local MCP server under your control:** a small `Bun.serve` script, started in background Bash, logging
  each request to a file. Load it with `--strict-mcp-config --mcp-config <file.json>` (`{"mcpServers":{"x":
  {"type":"http","url":"http://127.0.0.1:<port>/mcp"}}}`) and `--allowedTools mcp__x__<tool>`. The server log
  counts executions and initializes.
- **`--allowedTools` is variadic and swallows the prompt.** The run then fails with "Input must be provided
  either through stdin or as a prompt argument". Put another flag after it (e.g. `--output-format text`).
- **Resuming a crafted session:** copy a real transcript from `~/.claudin/projects/<cwd-slug>/<id>.jsonl` to a
  new UUID name, replace the old id in every line, edit the blocks you need (e.g. a tool_result image whose
  bytes are text), then `-p --resume <new-id>`. A resumed run appends to the file, so make a fresh copy for
  the control run.
- **Old-build control:** the same command with the released `claudin` (e.g. v1.2.5) and the same fixture or
  server, restarted so its counts reset. `CLAUDIN_MAX_RETRIES=0` keeps a 400 from being retried.
- **On macOS a scratch `HOME` and `CLAUDIN_CONFIG_DIR` do not cover the Keychain:** the built CLI still calls the real
  `security` tool (two mock runs on 2027-01-01 did). Put a fake `security` first on `PATH` before the first run.
- **Reading `--output-format stream-json --verbose`:** the file mixes non-JSON lines in, so run
  `grep '^{' file | jq …` before `jq`. Dedupe tool results with `awk '!seen[$0]++'`, because events repeat
  ([[stream-json-duplicate-assistant-events]]).
- **The Vertex lane without GCP credentials:** a config with one `provider: 'vertex'` profile, plus
  `CLAUDIN_SKIP_VERTEX_AUTH=1`, `ANTHROPIC_VERTEX_BASE_URL=http://127.0.0.1:<port>/v1`,
  `ANTHROPIC_VERTEX_PROJECT_ID` and `CLOUD_ML_REGION`. The profile's `baseUrl` is not what the SDK calls. A
  `Bun.serve` mock answers `…:streamRawPredict` with Anthropic SSE events; used for #423's stub fix (2026-12-22).
- **The compiled binary:** `bun run build:compile`, then run `dist/bin/<platform>/claudin` from a directory with
  no `node_modules` above it. That is what proves a lazily required dependency (e.g. iconv-lite) is embedded.
- **A prompt on a real model, without booting the branch on real logins (2026-12-24):** give the function
  under test an injected `ask` that spawns the released `claudin -p --model haiku --tools ''
  --no-session-persistence --system-prompt <text> <prompt>` from an empty cwd, with the `CLAUDIN_*` and
  `ANTHROPIC_*` variables removed. Run it as a `bun test` file, since plain `bun` dies on the modules the test
  preload stubs. Use made-up data. This proves the prompt, not the path; a mock API proves the path.
- **Byte-exact checks:** compare the edited file with `iconv.encode(expected, label)` from the repo's
  `node_modules`, not by eye with `xxd`.
