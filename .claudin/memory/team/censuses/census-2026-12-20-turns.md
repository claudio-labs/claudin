---
name: census-2026-12-20-turns
description: "Turn census 12-13..19: 57 calls a prompt, 81% one tool, the foldable pairs, vs Claude Code"
type: project
expires: 2027-02-20
---

**Why:** the user asked why Claudin takes more turns than Claude Code for the same work (2026-12-19).
Window 2026-12-13 → 12-19, Linux, transcripts only: 6,994 main calls in 26 sessions (57.3 per prompt) and
7,610 in 132 sub-agent threads, 89% Opus 5.5, all on 1M windows; ~$925 main and ~$517 sub at list prices.
Scripts were in the round's scratchpad (`request-census.ts`, the committed one, plus ad-hoc follow-up,
Read-limit and correlated-read censuses); the decisions they fed are in [[chained-commands-fewer-turns]].

**How to apply:** the next census compares against these through `feature-usage-census.ts`, which now
counts the chained commands and the follow-ups. Where a hand count below differs from the script's, compare
with the script's (main and sub together): the hand counts read each thread on its own.

**Counters (main | sub):**
- Calls with one tool: 80.7% | 82.1% (Opus 82-87%, Fable 76-80%, Haiku 63%). ORIENT 61.0% | 75.5%;
  `Bash:read → Bash:read` is the top transition (1,111 main).
- Git-only calls 7.1% of main (350 writes, 144 reads). Next call after a commit (339): 9.7% only Task*,
  2.9% a git read; the rest is new work.
- Sequential pairs a capability could fold: edit without `then` → a check alone 50 | 86 (Write 22 | 51);
  green test → commit 58; edit → commit 126 (122 through Git); WaitFor → tail/cat/Read 70 of 167 | 15 of
  35 (a wait's result is a median 2 lines); ToolSearch alone 19.
- `then` on Edit / Patch: 24% / 42% | 6% / 10%; "did not run" 5 in all. The script: 16.6% (117 of 706) /
  37.3% (153 of 410), main and sub together; 0 on Write, WaitFor and Git.
- Read limits: auto outline 26 | 120 events, 87% followed by a read of the same file (24 | 98 calls; the
  script: 87 of 102, 85.3%);
  text preview 0 | 7; token cap 0 | 3; batch budget cut 0 of 267. Paging the model chose: 68 | 108 extra
  calls, 5:1 over limit-caused ones on main.
- Grep → a ~45-line read around a match: 300 | 325 (4.3%). Same-file "callee" follow-ups 25 | 32 (0.4%);
  cross-file hops (body → grep of an identifier → read in another file) 77 hops / 164 calls | 170 / 364.

**Against Claude Code:** session-cache-ab (12-19, Sonnet 5.5, 3 reps, CC 2.1.352): 8 [7-8] turns vs 12
[9-13], Claudin 19% cheaper. The commit is one call on both. The gap is how Sonnet works: on both CLIs it
edits only through Bash heredocs (0 Edit/Patch/Write), CC reads every module up front (37-45k chars) and
edits plus tests in one script; on Claudin it reads a subset (16-22k, never `cart.ts` in 3/3) and iterates.
On the refactor fixtures (12 paired sessions) the two tie, 61 vs 64 calls.
