---
name: session-cache-ab-bench-2026-09-23
description: "Session cache A/B vs Claude Code: Sonnet 5.5 −39% (12-08) → −19% (12-19, CC 2.1.352 got cheaper)"
type: project
expires: 2027-02-06
---

`scripts/bench/ab/session-cache-ab.ts` (fixture in `__fixtures__/session-cache-ab/`): a TypeScript pricing engine, prompt
1 = two features and a bug fix with tests, prompt 2 = `--resume` in a new process, a third feature and the commit. Hidden
acceptance tests grade every phase (18 points), and `--dry-run` proves the grader.

**Where it stands** (claudindev's cost against Claude Code's, one price table):

| Date | Model, effort | Claude Code | Cost | |
|---|---|---|---|---|
| 09-23 | Opus 5.5, high | 2.1.280 | +53% | before #239; +7% to +32% after it, by the time of day |
| 09-24 | Opus 5.5, medium | 2.1.281 | +14%, overlap | prefix already smaller; the gap is thinking and tool results |
| 10-09 | Sonnet 5.5, medium | 2.1.296 | +17% | the Bash cap and the summarizer cut the opening `cat` |
| 10-15 | Sonnet 5.5, medium | 2.1.301 | −18% | file-read cats come back whole ([[bash-read-lane]]) |
| 12-08 | Sonnet 5.5, medium | 2.1.337 | −39% | Claude Code got dearer |
| 12-19 | Sonnet 5.5, medium | 2.1.352 | −19%, overlap | Claude Code got cheaper; claudindev held ($0.415 → $0.392) |

What claudindev still pays for is turns, 12 against 8 on 12-19: after `--resume` it reads a file again, edits in two
calls, tests alone, then commits. Since #239 a resume reads back 100% of the prefix, with no cache break, in every run.

**Why:** it is the one bench that runs both CLIs on a graded job across a resume. The control moves too: Claude Code went
$0.394 → $0.684 → $0.483 over three versions, and `main` went $1.37 → $1.53 from one morning to the afternoon.

**How to apply:**
- Read a cross-CLI gap only from arms run at the same time, and a claudin-vs-claudin question from simultaneous arms of
  its own. `--variant=<label>:ENV=VAL` adds an arm, `--bin-claudindev` another build, and `--replay=a.json,b.json` merges
  runs (`@after`/`@before` keeps one arm of two runs apart).
- The noise at N=5: a placebo moved turns −17% and cost −6%.
- The fixture never compacts, clips, rewinds or runs a local command mid-turn. For a fix there this is a no-regression
  check, and the gain is measured on recorded sessions.
- `RESUME_DIFF_RUN=<run dir> bun test scripts/bench/ab/resume-transcript-diff.test.ts` compares live and resumed
  rendering offline.
- Every run, table and decomposition is in [[session-cache-ab-bench-history]].
