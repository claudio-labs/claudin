---
name: census-2026-12-31-opus-5-6-bash-cuts
description: "Census 12-25..31, Mac: 13% of Opus 5.6's Bash results cut and 40% of those asked again; zsh solved"
type: project
expires: 2027-02-28
---

**Why:** Window 2026-12-25 → 12-31 14:00 on one Mac (census session b4a305ad left out), v1.2.10 → v1.2.11
(12-28), 51 sessions, 14,947 paired tool uses, ≈$1,213 of transcripts at list prices, ≈$1,548 with the
classifier and the memory forks. Baseline: [[census-2026-12-24-mac-sleep-git-reads]], run again with the
same scripts. That run gave its 9,122 uses, 165 errors and 35 sessions exactly. 12-13..19 was run too.

**How to apply:**
- Compare by model and by version, never window against window: the move from 5.5 to 5.6 explains most of
  what changed here.
- Cut the corpus by record timestamp first. The five scripts bound by mtime, by UTC or by local midnight,
  and two count a session whole.
- The "pure recovery" of `cut-refetch-census.ts` wants a response made of recoveries alone, and 5.6 sends
  several tools in one: it reads 1.6% where 40% ask again. Look for a later read that overlaps the lines.
- The re-read census calls a read a duplicate when a relief clip had already taken the first copy. Split
  them with the `clip-state` records.

- The next census checks what `perf/bash-cuts-and-verdicts` changed: Bash results cut (9.6% here, about 1.2% by
  replay), lines asked again after a cut, classifier verdicts (5,818 here, 464 fewer by replay), and idle sleeps
  with an agent at work, which should be 0.

**Counters (12-13..19 | 12-20..24 | 12-25..31, 0c675868 included):**
- Spend per API call $0.106 | $0.120 | $0.135; per tool use $0.0816 | $0.0837 | $0.0812. Opus 5.6, main:
  $0.217 a call in both windows; against 5.5, +63% a call, 2.1x the output, 1.80 tools a call to 1.15.
- Main context p50 393k | 399k | 474k. By source: main $1,008, sub-agents $234, classifier $211 (13.6%; 5,818
  verdicts), extract + dream $80, keep-alive $11.
- Tool errors 2.24% | 1.80% | 1.59%; without skipped calls and the user's own rejections 1.93% | 1.45% | 1.10%.
- zsh: Bash calls with a message of the shell 121 of 3,227 | 20 of 3,889 | 6 of 6,717, and none of the 6 is zsh
  against bash. `${=VAR}` 19 | 14 | 107 times. One silent miss: a Haiku Explore gave `git log` 14 paths in an
  unsplit `$P` and answered 0 commits.
- Bash results cut 1.6% | 4.9% | 9.6% (636 of 6,607). Opus 5.6 13.1%, Haiku 5.5 3.0%, Sonnet 5.6 2.2%. Opus 5.6 by
  version: 10.9% on 1.2.9, 12.5% on 1.2.10, 13.4% on 1.2.11, at about 25 segments a command to 7 for the rest.
- After a cut, Opus 5.6 asks for the same lines within 3 calls 37-40% of the time; 7% after an uncut result over
  60 lines. The cuts saved ≈$10.72 and cost ≈$7.27, and the gain is all in results over 12k chars.
- Read after Read of lines already shown 7 | 26 | 85, of which 1 | 2 | 8 had the first copy still in context.
- Mergeable, core union: main 7.0% | 7.0% | 6.3%, sub 5.4% | 5.5% | 4.2%. Calls with one tool 76% | 70% | 53%.
  `then` on Patch 22% → 52%, Edit 9% → 39%, Write 4% → 16%, WaitFor 3% → 22%.
- WaitFor 169 calls, 4 re-polls. Empty slash-glob Greps 4 of 66.
- Bash share, main: grep 28% of 1,303, read 36% of 2,255, edit 23% of 1,362 (30%, 29%, 19% before).
- Cache: main 54 drops, 16.5M tokens, ≈$100, 10% of main spend in all three windows. 28 are window-full clips
  ($58) and 18 idle hours ($30). One under an hour had no cause named, a `/resume`
  ([[resume-unavailable-miss-2026-12-08]]): $1.64, against ≈$16 the window before. 12 of 13 resumes kept it.
- Idle sleeps in the middle of a turn: 0. Four of the 21 fell on a question waiting for the user, and two on
  sub-agents at work after the main turn had ended, which stood still for 6 and 16 minutes.
