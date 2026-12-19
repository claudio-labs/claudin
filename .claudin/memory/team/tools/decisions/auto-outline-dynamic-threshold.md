---
name: auto-outline-dynamic-threshold
description: Read's auto-outline trigger scales with the free window, 10k-20k chars, since 2026-12-19
type: project
scope: tools/FileReadTool
impact: functional
paths:
  - "src/tools/FileReadTool/outlineView.ts"
  - "src/tools/FileReadTool/readDispatch.ts"
---

**Decision:** a vanilla whole-file Read pivots to the outline at
`clamp(10_000, freeTokens × 0.75% × 4, 20_000)` chars, and the line trigger goes with it
(chars / 40: 250 to 500 lines). `freeTokens` is the window autocompact works in
(`getEffectiveContextWindowSize`: the main loop model's, capped by `CLAUDIN_AUTO_COMPACT_WINDOW`
or /autocompact, less the summary's reserve) less `tokenCountWithEstimation(messages)`, the count
autocompact reads. No count (a context with no messages) or a nearly full window keeps the 10k
floor; `CLAUDIN_AUTO_OUTLINE_DYNAMIC=0` keeps it everywhere.

**Why:** the user asked for the trigger to follow the free window instead of a fixed raise
(2026-12-19). In the 12-13..18 census auto outlines fired with ~90% of a 1M window free (p50
903k | 865k free, main), and 25 | 25 of their follow-ups loaded most of the file anyway. The 10k
floor's stated reason — a large literal body makes the model re-Read it in slices — did not show:
of 122 whole bodies of 10-30k chars, none was followed by a ranged Read of the same file without an
edit between. What-if at this setting: 7 | 19 main and 34 | 19 sub-agent outlines no longer fire,
8 | 20 and 27 | 25 follow-up Reads saved, for +6k | +51k and +151k | +14k chars of body; none of the
ones that stop firing had less than 25% of the window free.

**What changes for a teammate:** the threshold is no longer a constant to grep for:
`autoOutlineThresholdChars` / `autoOutlineThresholdLines` in `outlineView.ts`. A test that wants
the old trigger gives the Read a context without messages.

**Evidence:** `src/tools/FileReadTool/autoOutlineOnElision.test.ts` ("the auto-outline trigger
follows the free window"), `outlineView.test.ts`, the what-if script and its output in the 12-19
round's scratchpad (`repro/tools-census/outline-dynamic.ts`), `scripts/migrations/probes/census1218Context.json`.
