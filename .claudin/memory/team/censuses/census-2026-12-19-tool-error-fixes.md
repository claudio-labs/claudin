---
name: census-2026-12-19-tool-error-fixes
description: Tool errors of census 12-13..18 fixed — zsh, exit reading, pipe status, Git filters; 46 gone
type: project
expires: 2027-02-19
---

**Why:** asked 2026-12-19 over the same files as [[census-2026-12-18-linux-mac-cache-rewrites]] (Linux 11,125
calls / 118 errors, Mac 9,825 / 262). About half the errors were no tool defect: user rejections (17) and
interruptions (16), MCP (50, 28 of them the amp server's own rate limit), network or auth (10), real red tests
and tracebacks. Fixed on branch `fix/census-12-18-tool-errors` (PR #417), red tests first (070e3abb), one commit per area:

- **zsh (Mac):** EQUALS, NOMATCH and BAD_PATTERN aborted model-written bash — `echo =====`,
  `grep --include=*.go` — 33 errors and 120 silent aborts. Turned off in `bashProvider.ts`; Git shares it.
- **Exit reading:** a loop was read by `done`; now the last statement, the loop body, an `&&` run of queries,
  plus cmp, `command -v`, a partial `ls`, and git/gh through the Git tool's `readOnlyAnswer`. A git condition
  (`merge-base --is-ancestor`, `diff --quiet`) is an answer that still stops the writes behind it.
- **Pipe status:** no pipefail, so `bun test | grep` over a red run was green. The wrapper records each
  pipeline's statuses (`ExecResult.pipeStatus`) → Bash `hiddenExit`, and the Git tool judges git behind a filter.
- Write of a never-read scratchpad file (6 of 7 read-gate refusals); a PreToolUse hook rewrite attributed to the
  hook in the classifier action and the denial (8 `rtk` denials); rev-parse with two revisions, `bad revision`
  formats, `stash show -p`; an over-max timeout clamped; the one `.ts` beside a missing `.tsx` read.
- Git tool accepts a pipe into a read-only filter (Bash's own validator per filter); the Bash→Git notes did not grow.
- RunTests, Typecheck and Build off by default: [[check-tools-off-by-default]].

**Measured, same window replayed through main and the branch:** Bash exit-1/2 error rows that are no longer
errors, Linux 29 of 57 and Mac 17 of 92; single git pipelines the Git grammar accepts, Linux 12 → 43 of 52 and
Mac 55 → 168 of 193; rev-parse rows diagnosed 5/5, git conditions answered 4/4. Bash description −112 bytes, Git
schema +57; shipped system prompt unchanged; the five census scripts byte-identical on both sides. Live, under
`CLAUDIN_SHELL=/usr/bin/zsh`: released 1.2.6 printed `(eval):1: ==== not found`; the branch ran all three lines.

**How to apply:** the next census checks the Mac zsh error share, Git tool vs Bash for filtered git pipelines,
`hiddenExit` from pipe statuses (known non-failures on a closed pipe: rg exits 1, read as an answer; xargs 125
and python 120 are skipped only before `head`), idle notices fired, and the check-tools comparison.

**Audit:** four break-probe specs, `census1218{Shell,Idle,Git,ToolErrors}.json` (206 probes; the
`census1218{Cache,Context,Review,Scripts,Tools}` specs are PR #416's). The first pass left 40 probes green:
5 equivalent mutants, dropped from the specs, and 35 that a test now catches. The most
serious: Bash's safety check inside `isReadOnlyCommandSegment` could go with no test noticing, which would
have made `git log | cat /proc/self/environ` read-only for plan mode and the classifier fast path. The pass
also fixed break-probe itself ([[break-probe-harness]]).

**Left open:** the git commit protocol text still names the Git tool under `CLAUDIN_DISABLE_GIT_TOOL`
(pre-existing). The classifier change was not live-checked, by the user's choice: auto mode may now allow a
hook-rewritten command, or keep denying it with the hook named. `ShellCommand.kill()` on a run that already
finished and was cleaned up throws `TypeError` on `child.pid` (`src/shared/proc/ShellCommand.ts` `#doKill`),
pre-existing; a test's teardown hit it.
