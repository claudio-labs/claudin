---
name: chained-commands-fewer-turns
description: "Fewer turns (12-20): then on Write and WaitFor, checks on Git, Bash hooks per chained command"
type: project
scope: tools/shared/editThen + tools/FileWriteTool + tools/GitTool + tools/WaitForTool
impact: functional
paths:
  - "src/tools/shared/editThen/*.ts"
  - "src/tools/GitTool/GitTool.ts"
  - "src/tools/WaitForTool/WaitForTool.ts"
  - "src/tools/FileWriteTool/FileWriteTool.ts"
  - "src/agent/messages/normalizeToolInput.ts"
---

**Decision:** (user, 2026-12-20, branch `perf/fewer-turns-tool-chains`) the step after a call rides the
call, through one runner (`runThen`, `editThen.ts`), each lever with its own switch and all of them off with
`CLAUDIN_EDIT_THEN=0`:
- `then` on Write (`CLAUDIN_WRITE_THEN=0`), as Edit, Patch and Refactor had it.
- `checks` on Git (`CLAUDIN_GIT_CHECKS=0`): up to 3 commands run first; one red, blocked by a hook, or a
  hook that stops the turn leaves every git command unrun. A check that would need a prompt refuses the
  call instead of committing without its gate.
- `then` on WaitFor (`CLAUDIN_WAITFOR_THEN=0`): all of it after a match or a settle, only what Bash calls
  read-only after a timeout, a failing poll or a notice, nothing after an abort. A second call form shows it.
- The edits' `then` description names the commit the user asked for (`CLAUDIN_THEN_COMMIT=0`).
- Each chained command meets Bash's hooks as a Bash call: a deny, an ask or a failing hook keeps it from
  running, a rewrite runs only if the engine allows it with no dialog, PostToolUse sees Bash's result.
  Before, ANY PreToolUse/PostToolUse hook dropped `then` for the whole session. The one hook that still
  drops it is a PostToolUse on the call's own tool (a formatter would run after the commands).
  `CLAUDIN_THEN_HOOKS=0` restores the old drop.

**Why:** the user compared turns with Claude Code. Census 12-13..19 (see
[[census-2026-12-20-turns]]): 81% of calls carry one tool, and each atom with no next step costs a
request at ~273k-433k of context. The sequential pairs these fold: Write then a check alone 22 main / 51
sub a week; a green test then a commit 58; an edit then a commit 126; a wait then a tail or cat of what it
watched 70 / 15. `then` sat on 5% of Mac edits against 36% on Linux, where no hook is configured. Sentences
never moved call counts here (09-24/25, zero adoption); a field in the schema did (`then`, -14% calls).
Ceiling: ~370 calls a week (2.5%) at full adoption, ~1% at the adoption `then` has.

**Next census decides each one:** `feature-usage-census.ts` (`== Chained commands ==`) counts `then` per
tool, why a dropped one was dropped and what did not run, hook rewrites, commits inside a `then`, Git
`checks` and what stopped them, and waits with `then` (baseline 12-13..19: 0 on Write, WaitFor and Git).

**What stayed out, measured:** the Grep result carrying context lines and the Read carrying the functions
a body calls in the same file, both simulated at a net loss; the hop between files, simulated (see
[[follow-up-result-simulations-2026-12-20]]); call forms for AskUserQuestion/SendMessage/TaskCreate (19
calls a week) and a ranged Read of a small file returning it whole (~40), not chosen.

**What changes for a teammate:** `runThen(commands, context)` returns `{ runs, messages, stopsTurn }` and
the messages are the call's `newMessages`; a tool that takes commands passes its own field
(`thenCommands(input.checks)`). The response guard reads `thenFailed` on any call that is not read-only,
not on a list of tool names (a red Refactor `then` let a commit through before). A new input field on
Bash, Edit or Write also goes in `normalizeToolInput` (`.claudin/rules/typescript-patterns.md`).
A test that hands `runThen` a context of its own gets each command judged as a Bash call unless the
context says how the call was allowed (`permissionDecisionReason: { type: 'mode', … }`) or Bash's rules
allow the command; a context whose `options.tools` lacks Bash drops `then` when it resolves.

**Review round (12-20), each red before its fix (`chainedCommandsReview.json`, 24 probes):** the fold and
the classifier judged the commands only where the call's own permission reached them, so a PreToolUse
hook's allow, a tool-wide allow rule, a dialog or a memory fork's gate let them run unjudged. `call()` now
gets that reason, and a command Bash's rules do not allow is judged as a Bash call of its own before it
runs, a hook's allow standing for it. Also: a tool-wide rule on Bash, or an agent without Bash, drops
`then`; the fold no longer hands a command's rule suggestions to the call's dialog; a `then` after an
earlier failure in the response does not run (`responseFailure`); the memory forks refuse `then`; skip
notes are kept per tool_use id (two read-only WaitFors run side by side); and Write's coverage check no
longer asks for empty lines at a file's end, where its `offset=` advice looped.

**Evidence:** `scripts/bench/ab/response-chain-e2e.ts` 14-23 through the built CLI with a mock model;
`scripts/migrations/probes/fewerTurns.json` and `editThen.json`; the tests beside each tool.

**Live sessions, Sonnet 5.5, N=1 each (12-20), main vs this branch:** neither one saw a branch-only lever
used, so neither measures them. `session-cache-ab` went 12 vs 14 requests: Sonnet edits by Bash heredoc
there, and the extra turns were it fixing its own tests. `cli-search-edit-ab --wait` went 7 vs 5 requests
(9 vs 6 calls, 143 s vs 76 s), both PASS. The gap came from main's first Patch missing a hunk (one re-read
and one verifying grep): both used `then` on Patch, main's was skipped on the partial patch, and neither used
Write, Git or a WaitFor `then`. A bench that shows the levers needs a new file (Write), a commit after
the test (checks) and a log to read after the wait. The live answer stays the next census.
