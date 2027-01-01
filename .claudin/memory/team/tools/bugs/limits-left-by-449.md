---
name: limits-left-by-449
description: "Left open by #449: failure hidden before `| tail`, three long Git checks, sleep on a question"
type: project
paths:
  - "src/tools/shared/outputFilter/Bash/pipeline.ts"
  - "src/tools/shared/outputFilter/Bash/floor.ts"
  - "src/tools/GitTool/GitTool.ts"
  - "src/agent/repl/hooks/useReplLifecycle.ts"
---

**Symptom:** four limits that the reviews of #449 (open on 2026-12-31) found and that stayed. 1, 2 and 4 were proved, 3 by
reading.
1. Behind a step that prints, a failure in front of `| tail -N` is not shown to the model.
2. Three `checks` on one Git call that print 10,000 characters or more each do not fit its result. The end goes to a
   file, the commit line included, though the commit ran.
3. An agent waiting for an answer lets the Mac sleep, even with other agents at work.
4. In a chain with another program, a user filter's own `maxLines` gives way to the cut by size: 300 short lines come
   back where `main` kept 101.

**Where:** 1: `onlyLastStepPrints` (`pipeline.ts`). Behind such a step the command runs as sent, so no marker carries its
`exit="N"`; `hiddenExit` is still set, and `then` and the commit guard see it. 2: `maxResultSizeChars` in `GitTool.ts`,
30,000. 3: `useReplLifecycle.ts`, where any pending question or open dialog ends the hold. 4: `withFloorCap` in
`floor.ts`.

**Repro:** 1: `echo '== lint'; make -s lint 2>/dev/null | tail -3` with a failing `make`: the last three lines and nothing
about the failure. 2: three `checks` of 14 KB, then `git commit`.

**Status:** open, listed in the text of #449 (merged 2026-12-31).

**Why not fixed:**
- 1: no result of three recorded weeks had both a printing step and a failing exit. A note `Exit code N (before | tail)`
  when `hiddenExit` is no answer would close it, for every piped command.
- 2: none of 25 recorded calls with `checks` had a long one. A limit of 50,000 closes it, but it would also bring back
  whole some 29 Git results a week that are paged today, which is a decision of its own.
- 3: a hold that ignores the question keeps the Mac awake for as long as nobody answers.
- 4: it is what "cut by size" means for a chain.
