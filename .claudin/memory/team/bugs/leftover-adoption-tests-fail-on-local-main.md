---
name: leftover-adoption-tests-fail-on-local-main
description: Five leftover-process tests fail on clean main from a Claudin Bash; open, not reproduced 11-10
type: project
paths:
  - "src/shared/proc/ShellCommand.test.ts"
  - "src/tools/BashTool/runShellCommand.test.ts"
  - "src/agent/tasks/LocalShellTask/leftovers.test.ts"
---

**Symptom:** a full `bun test` on a feature branch shows these red, with nothing in the branch
touching them:
- `ShellCommand — the process group > CLAUDIN_ADOPT_LEFTOVERS: a command that leaves a process
  running reports it with the result` (`result.leftovers?.pgid` ≠ the child pid)
- three `runShellCommand — CLAUDIN_ADOPT_LEFTOVERS > …` tests (`adopted?.status` undefined; the
  background one runs into its 10 s deadline)
- `leftovers.test.ts › with real processes > a shell that exits leaving a sleep behind: found, then killed`

**Where:** the leftover-process detection/adoption path these suites drive with real processes.

**Repro:** `git worktree add --detach <dir> main`, symlink `node_modules`, then
`bun test src/shared/proc/ShellCommand.test.ts src/tools/BashTool/runShellCommand.test.ts
src/agent/tasks/LocalShellTask/leftovers.test.ts` from the Bash tool of a running Claudin session:
the same 5 fail on e243a09d (2026-11-01). CI ("PR Checks", "Push on main") is green on that same
SHA, so the failure is specific to this local setup; not tried from a plain terminal.

**Load-only flakes in the same full run** (pass when run alone, all ~5 s timeouts):
`osc.test.ts` Windows clipboard fallback, `duckduckgo.test.ts` SafeSearchType.STRICT,
`launcherFailure.test.ts` "the same through zsh".

**Status:** open, cause not investigated (2026-11-01). Did NOT reproduce on 2026-11-10. A full
`bun test` on `feat/fable-5-2` (main at e356d676 plus provider-only changes) ran from a Claudin
session's background Bash: 17767 pass, 0 fail, exit 0. Neither the 5 tests nor the load-only
flakes went red. The trigger may be intermittent, or it may depend on foreground Bash; neither
has been checked. Seen again 2026-12-19: the three `runShellCommand` tests failed in a full run
from a background Bash (`perf/census-12-18-cache-context-tools`, 26,264 pass, 3 fail) and passed
with their file run alone right after, so a background Bash hits it too, intermittently.

**Why not fixed:** found while verifying an unrelated feature (AskUserQuestion notes); out of scope.
Before blaming a branch, run these files on a clean main worktree first.
