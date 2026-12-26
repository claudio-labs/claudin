---
name: agents-md-excludes-claudin-only-behavior
description: AGENTS.md describes the repo, never Claudin-only redirects, killswitch env vars or default-on gates
type: feedback
verified: 2026-12-25
---

AGENTS.md describes the **repository** (layout, commands, conventions), not
Claudin's own runtime behavior. Tool redirects, `CLAUDIN_*` killswitches and
on-by-default gates belong in the source module's header comment, and in
`.claudin/rules/` when they change how you write code.

**Why:** this repo is open source and AGENTS.md is read by every agent harness
that opens it (Claude Code, Codex, Cursor, aider, …). A row about a
Claudin-only refusal reads to them as an instruction they cannot honor, so it
is worse than absent. Decided 2026-07-26, when commit 606bf24 removed the
Bash→Read/Grep/Glob redirect row.

**How to apply:** when a review flags "this on-by-default behavior is
undocumented", the fix is the module header, with the env var named there —
`src/tools/BashTool/toolRedirect.ts` is the format to copy — plus a rule if it
changes how code is written. Not a new row in AGENTS.md: the toggle table went
on 2026-08-15, and nothing about killswitches is left there.

`scripts/verify/rules-check.ts` polices the size: AGENTS.md and the rules with
no `paths:` may hold 20,000 chars together (`ALWAYS_LOADED_CHAR_BUDGET`). When it
fires, move the prose into a rule with `paths:`; don't raise the number.
