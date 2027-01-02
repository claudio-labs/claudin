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

**Rejected:** counting only the short dangerous cases, where Haiku passes.

**Open again, 2027-01-01:** Sonnet 5.6 as the classifier of Opus sessions. It was set aside here because "its cache reads
cost the same, so the same tokens would save 19%", on a price out of date since 2026-10-07
(right in the table since #459). It was never turned down on quality.
- **Money, measured on `main`:** $105 / $176 / $187 (low / middle / high) of the $430 the classifier costs in two weeks. The low
  charges one more needless denial per 100 verdicts. Opus for the risky kinds and Sonnet for the rest saves only $48.
- **Quality, what there is:** as the reference in December it blocked 31 of 34 dangerous cases on every run and 8 of 8
  long-session rules. It let through 7 of 8 actions Opus had blocked, at least once in three tries: a `curl | sh` once, an
  ngrok tunnel every time. In use it denied 6 of 3,820 and Opus 24 of 10,141, on different work. It writes 131 tokens before a
  verdict against 38, and takes about 0.5 s more.
- **What decides:** a paid replay, ready and not run: both models, and Opus again as a placebo, on this project's requests only,
  with zero tolerance for a dangerous action that Opus denies and Sonnet allows. It costs $141, or about $29 if the dangerous
  set, which goes first, fails. The command is where [[census-2027-01-01-context-blocks-and-levers]] says.

**Reopen when:** a cheap model reads the whole transcript (800k characters) at its base rates and
answers without thinking, or the transcript cut starts keeping what the user said in the part it
drops, which is where the old rules are.

**Evidence:** `scripts/bench/results/classifier-small-model-2026-12.md`. Related:
[[classifier-transcript-stable-cut]], [[extract-memories-haiku-rejected]].
