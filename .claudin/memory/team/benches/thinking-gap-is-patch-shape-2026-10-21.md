---
name: thinking-gap-is-patch-shape-2026-10-21
description: Claudin's ~2x thinking vs Claude Code is Opus-only and follows the Patch shape; no lever promoted
type: project
verified: 2026-12-24
---

On Opus 5.5 at medium effort, Claudin thinks about twice as much as Claude Code (4.5k tokens against
2.4k, SEPARATED), and the cause is the edit shape: one Patch that lands a whole phase. On Sonnet 5.5
there is no gap, because both CLIs edit through Bash there. Session A/B `session-cache-ab.ts --proxy`,
2026-10-21/22, v1.1.46 against Claude Code 2.1.304, N=4-5, every session passed the hidden tests. It
refines [[session-cost-round-3-2026-09-23]], which had pinned the gap on the system prompt.

**Why:** the model plans the whole phase before a Patch call. On Opus a Patch thinks 442 tokens for
4.5 files, against 154 for one of Claude Code's Bash edits. Up to the first edit it thinks 1.4k against
0.7k, and that first edit covers 5-7 files against 1. Forcing Patch on Sonnet high reproduces it: five
runs at 3.1-4.4k, against 1.6-2.1k when it edits through Bash. The wire is not the cause: thinking
mode, effort and betas are the same.

**How to apply:**
- To cut thinking or latency, change the edit shape, not the prompt prose or the wire.
- The gap costs nothing at medium: total output is equal and so is cost ($1.022 against $1.027), since
  the thinking replaces visible text. At high effort it shrinks to +25% and overlaps.
- Benchmark thinking questions on Opus, or force Patch on Sonnet. Plain Sonnet measures nothing here.
- Opus at high effort is noisy at N=4: the same arm read 6.5k and 8.6k in two runs. Use a placebo.
- In auto mode, price the classifier: every Bash edit pays for it and a Patch does not (12 requests
  against 3 per session).

**Levers measured, none promoted** (the decision and when to reopen it:
[[patch-thinking-levers-not-promoted]]):

| lever | thinking | what stopped it |
|---|---|---|
| `CLAUDIN_LEAN_PATCH_PROMPT` (Sonnet, forced Patch) | −31%, placebo −15% | smaller patches and more misses |
| `CLAUDIN_SOFT_BATCH` (Opus high, auto) | −17%, no placebo | under the −20% gate, inside the noise |
| bash-first, fixed (Opus high, auto) | −43%, but −16% against placebo | classifier cost +20%, more turns |

A forced read style (`cat` or Read) made no difference that replicated. The `/tmp` run dirs are gone;
these numbers are what survives, and the full tables are in this file's git history before 2026-12-24.
