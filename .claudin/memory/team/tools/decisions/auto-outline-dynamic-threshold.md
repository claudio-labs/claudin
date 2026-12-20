---
name: auto-outline-dynamic-threshold
description: A Read body comes back whole up to 1% of the free window, 10k floor, since 2026-12-20
type: project
scope: tools/FileReadTool
impact: functional
paths:
  - "src/tools/FileReadTool/outlineView.ts"
  - "src/tools/FileReadTool/readDispatch.ts"
---

**Decision:** one rule decides whether a body fits, `autoOutlineThresholdChars` in `outlineView.ts`:
`max(10_000, freeTokens × 1% × 4)` chars, and the line trigger goes with it (chars / 40). Four places read
it: the whole-file pivot to the outline, the pivot of a big `symbol=` to its own outline, the plain-text
head/tail preview, and the refusal of a structure request a file cannot answer. `freeTokens` is the window
autocompact works in (`getEffectiveContextWindowSize`, capped by `CLAUDIN_AUTO_COMPACT_WINDOW` or
/autocompact) less `tokenCountWithEstimation(messages)`. No count, or a window nearly full, keeps the 10k
floor; `CLAUDIN_AUTO_OUTLINE_DYNAMIC=0` keeps it everywhere. There is no ceiling of its own: the 25k-token
cap is checked first and still bounds every body (a symbol over it comes back as its first page since the
same branch).

**Why:** 2026-12-19 (PR #417's round) made the file pivot follow the free window at 0.75%, capped at 20k
chars. On 2026-12-20 (branch `perf/fewer-turns-tool-chains`) the user asked for a share of the window
instead of a fixed limit. A replay of the 12-13..19 corpus (156 limit events, 103 follow-up calls that only
read the same file again): the 12-19 rule removes 70 of those calls for +351k tokens a week; 1% removes 91
for +560k; 2.5% removes 101 for +630k. 71-78% of the added tokens were fetched anyway by the follow-up; of
the 209k the 1% rule adds over the 12-19 one, ~62% (marginal: 0.72 × 560k − 0.78 × 351k over 209k). The
limits fired with the window mostly empty (context/window p50 20.8% main, 5.4% sub) on bodies of
2.9k-9.1k tokens. On a 200k window any share is stricter than the 10k floor, so the floor stays.

**What changes for a teammate:** the threshold is not a constant to grep for. A test that wants the old
trigger gives the Read a context without messages; one that wants a high threshold gives it a context
whose last response used little of a 1M window (`autoOutlineOnElision.test.ts`, "the auto-outline trigger
follows the free window").

**Evidence:** `autoOutlineOnElision.test.ts`, `outlineView.test.ts`, `scripts/migrations/probes/fewerTurns.json`
(`read-fit:` probes) and `census1218Context.json`. The next census reads three counters of
`scripts/bench/tokens/feature-usage-census.ts`, baselines from 12-13..19 under the old rules:
- `== Follow-ups ==`, the guard the plan registered: whole Read bodies of 20,000+ chars followed within
  3 calls by a ranged read of the same file with no edit between, the slice-walk the 10k floor was for —
  43 such bodies, 0 re-read. A rise here is the signal to lower the share.
- `== Follow-ups ==`: 87 of 102 auto outlines followed by a read of the same file. It should fall.
- The Read section's contiguous slice-walks: 7 paths, 23 calls, 192K.
