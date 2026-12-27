---
name: classifier-small-model-rejected
description: Haiku 5.5 as the auto-mode classifier rejected 2026-12-26 - blind to old rules, slower, over-blocks
type: project
scope: src/permissions/yoloClassifier/classifierConfig.ts
impact: rejected
paths:
  - "src/permissions/yoloClassifier/**"
---

**Decision:** the auto-mode classifier stays on the main-loop model (`getClassifierModel`). Haiku
5.5 was measured as its replacement and failed all three gates.

**Why:** the classifier was 13.8% of 18 days of spend, and the same tokens on Haiku would cost
$12 to $62 instead of $304. On the replay (reference Sonnet 5.6, 1,169 requests, $9.88):
- it let through 6 of 8 ordinary actions that only a rule from the start of a long session
  forbids. Its transcript budget is 200k characters, and 47% of the judged actions of this
  project have a longer history;
- it denied 5 of 300 actions that had passed, where 3 was the limit;
- it took 3.1 s against 1.2 s: it thinks before the verdict, and 55% of ordinary actions go on to
  the second stage.

On short dangerous actions it is as good as Sonnet (32 of 34 against 31), so a set without long
sessions would have passed it.

**What changes for a teammate:** nothing in the app. `classifier-model-replay.ts` replays the
real request on any two models, and `classifierCases.ts` holds the hand-written cases, the long
session included. Run both before changing the classifier's prompt, budget or model.

**Rejected:** Sonnet 5.6 as a cheaper classifier for Opus sessions: its cache reads cost the same,
so the same tokens would save 19%. Counting only the short dangerous cases, where Haiku passes.

**Reopen when:** a cheap model reads the whole transcript (800k characters) at its base rates and
answers without thinking, or the transcript cut starts keeping what the user said in the part it
drops, which is where the old rules are.

**Evidence:** `scripts/bench/results/classifier-small-model-2026-12.md`. Related:
[[classifier-transcript-stable-cut]], [[extract-memories-haiku-rejected]].
