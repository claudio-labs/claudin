---
name: session-cost-round-3-2026-09-23
description: "Round 3 session A/B (N=5): effort medium closes the thinking gap; display, tools, rule map do not"
type: project
verified: 2026-12-24
---

Three runs of `session-cache-ab.ts --proxy` on Opus 5.5 at `--effort high`, N=5, every arm of a rep at
the same time. All sessions passed 18/18 hidden tests. The only arm that closed the thinking and cost
gap to Claude Code was **effort medium**, which became the Opus 5.5 default the next day
([[opus-5-5-default-effort-medium]]).

| median | thinking | cost |
|---|---|---|
| run A: claude / claudindev / placebo | 4.8k / 10.7k / 6.7k | $1.22 / $1.66 / $1.54 |
| run A: effort medium | 3.7k | $1.32 |
| run C: claude / claudindev / placebo | 6.0k / 9.0k / 9.0k | $1.27 / $1.49 / $1.43 |
| run C: effort medium | 4.5k | $1.20 |

**Why:** at medium the model verifies less (16 reads instead of 25, 2-3 test runs instead of 4-5) and
gets more read-gate refusals, and it still passed every test.

**How to apply:**
- Compare only arms run at the same time, and judge a thinking arm against a placebo. Claude Code's
  own thinking moved from 4.8k to 7.1k between runs 26 minutes apart, and identical claudin arms
  differed by 17-59%.
- Not causes, all measured: `thinking.display`, anti-narration, the rule map sync, any single tool.
  Without apply_patch thinking fell ~40%, but 48-62 Edit calls ate the saving.
- A replay of one heavy request regresses to the mean: identical replays ranged from 1.3k to 3.0k.
  Replays put the gap on the system prompt as a whole (−28% with Claude Code's prompt, p=0.001), but
  the lean prompt that followed did not move thinking in real sessions ([[prompts-v2-2026-09]]).
- The cause was found on 2026-10-21, and it is the edit shape
  ([[thinking-gap-is-patch-shape-2026-10-21]]).

The same branch shipped `*** Resubmit`, the watcher fix for a false "modified by the user" note after a
byte-identical rewrite, and the bench's `--proxy`, `--arm-args` and `--replay`. The full tables are in
this file's git history before 2026-12-24.
