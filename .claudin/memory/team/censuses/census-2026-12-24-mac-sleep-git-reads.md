---
name: census-2026-12-24-mac-sleep-git-reads
description: "Census 12-20..24, Mac: slept mid-turn 10 times, idle clip lost to API errors, 234 needless verdicts"
type: project
expires: 2027-02-24
---

**Why:** Window 2026-12-20 → 12-24 on one Mac (census session 0c675868 left out), v1.2.7 → v1.2.9, 35
sessions, 9,122 paired tool uses, ≈$833 at list prices, two codebases. Baseline: the Mac half of
[[census-2026-12-18-linux-mac-cache-rewrites]].

**How to apply:** the next census checks what #435 changed (merged 2026-12-25, in v1.2.10):
- idle sleeps while a turn runs (`pmset -g log`, "Idle Sleep" against the turns): should be 0;
- the classifier's share of Git reads that name a worktree, of `gh api graphql` queries and of
  `grep --include=*.x`: should be near 0 (234 of these 3,435 verdicts, by replay);
- Git reads that ask since the verdict goes by each flag: 26 of 1,406 distinct ones here, mostly
  `git log -S'x'` with the value attached;
- `is_error` on Git: 56 of 613 here, 18 of them answers;
- `[Cache:]` lines that say `account changed`, and a cancelled turn's cause on the line after it.

**Counters:**
- Spend by source: main thread $587, sub-agents $106, classifier $101, extract + dream $37. Main context
  p50 389k / p90 632k (12-18, all threads: 241k / 610k), sub 145k / 284k. One 25 h session cost $200.
- Re-reads: main duplicates 28 of 2,345, plus 22 after more than 1 h idle; sub 3 of 1,744.
- Mergeable, core union: main 6.7% (297 of 4,438), sub 5.5%.
- Bash cuts: 81 capped, 2 recovered; 89 paged greps, 11 recovered.
- WaitFor: 158 calls, 1 re-poll.
- Bash share, main: grep 28% of 888, read 20% of 886, edit 14% of 566 in one codebase; 19%, 36%, 22% in
  the other.
- Tool errors 165 of 9,122 (1.81%; 2.67% on 12-18).
- Cache: 29 drops, 6.94M tokens written again, ≈$58, of which ≈$36 are relief and idle clips. Over every
  Mac transcript, 371 of 379 gaps of 5 to 59 min read the whole prefix back.
- Auto mode: 3,435 verdicts. A lone read-only command took 1.64 s at p50 with one and 0.17 s without.

**Causes traced (each fixed on the branch with a red test):**
1. `preventSleep.ts` killed `caffeinate` and started it again every 4 min. The Mac slept within 20 s of 10
   of the 14 swaps that no other assertion covered, for about 1 h in all.
2. The idle clip measured the gap from the last assistant message, and an API error is one. A 113 min gap
   read as 1 min and 435k tokens were written whole.
3. A `/provider` login in another terminal moved running sessions to the new account. 490k were written
   again and the line blamed the server. The line names it now; sessions still follow the login.
4. A cancelled turn prints no `[Cache:]` line, so its causes were lost: the largest rewrite, 606k, was one.
5. Four Git exits that are answers came back as errors, and 14 errors cancelled the reads behind them.
6. Two of the five census scripts read an empty config dir since #429, and the re-read census counted each
   range of a batch Read as lines 1 to N.

**Not the effort:** two full rewrites came with an effort change to or from `max`, and the detector named
it. `scripts/bench/tokens/per-turn-effort-probe.ts`, run 2026-12-24 on Sonnet 5.5 and Opus 5.5, read the
whole previous prefix after every change, `max` included. What those two share with the 606k one is the
server's `cache_miss_reason: unavailable`: [[resume-unavailable-miss-2026-12-08]].

**Measured, not built:** replayed over these sessions, an earlier clip loses money at every trigger from
350k to 650k on Opus. Only compaction saves, which [[large-window-compaction]] rejected for its lookups.
