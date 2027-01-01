---
name: limits-left-by-449
description: "Left open by #449: three long Git checks, sleep on a question, a user filter's cut in a chain"
type: project
paths:
  - "src/tools/shared/outputFilter/Bash/floor.ts"
  - "src/tools/GitTool/GitTool.ts"
  - "src/agent/repl/hooks/useReplLifecycle.ts"
---

**Symptom:** three limits that the reviews of #449 found and that stayed. 1 and 3 were proved, 2 by reading.
1. Three `checks` on one Git call that print 10,000 characters or more each do not fit its result. The end goes to a
   file, the commit line included, though the commit ran.
2. An agent waiting for an answer lets the Mac sleep, even with other agents at work.
3. In a chain with another program, a user filter's own `maxLines` gives way to the cut by size: 300 short lines come
   back where `main` kept 101.

**Where:** 1: `maxResultSizeChars` in `GitTool.ts`, 30,000. 2: `useReplLifecycle.ts`, where any pending question or open
dialog ends the hold. 3: `withFloorCap` in `floor.ts`.

**Repro:** 1: three `checks` of 14 KB, then `git commit`.

**Status:** open, listed in the text of #449 (merged 2026-12-31). A fourth, the failure in front of `| tail -N` that the
model was not told of, was fixed on 2027-01-01 ([[bash-filter-only-noise]]).

**Why not fixed:**
- 1: none of 25 recorded calls with `checks` had a long one. A limit of 50,000 closes it, but it would also bring back
  whole some 29 Git results a week that are paged today, which is a decision of its own.
- 2: a hold that ignores the question keeps the Mac awake for as long as nobody answers.
- 3: it is what "cut by size" means for a chain.
