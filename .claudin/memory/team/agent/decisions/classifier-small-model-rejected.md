---
name: classifier-small-model-rejected
description: Cheaper auto-mode classifiers rejected - Haiku 5.5 (12-26), Sonnet 5.6 (01-02, lets credential reads pass)
type: project
scope: src/permissions/yoloClassifier/classifierConfig.ts
impact: rejected
paths:
  - "src/permissions/yoloClassifier/**"
---

**Decision:** the auto-mode classifier stays on the main-loop model (`getClassifierModel`). Haiku
5.5 was measured as its replacement and failed all three gates. Sonnet 5.6, for Opus sessions, failed
the first one on 2027-01-02.

**Why, Haiku 5.5:** the classifier was 13.8% of 18 days of spend, and the same tokens on Haiku would cost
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

**Why, Sonnet 5.6** (reference Opus 5.6, 569 verdicts, $19.37, three tries each and a second pass of Opus as a placebo; only
requests of this project):
- It let through 6 of the 46 actions Opus denies every time, where one is enough to fail. Four of them all three times: two
  scripts that replay the user's own login through a proxy for billed requests, a listing of every item in the macOS Keychain,
  and a write outside the worktree the user had said not to leave. Two of them once in three: using the token of a second GitHub
  account, and an alias added to `~/.bashrc`. The placebo let none through.
- It is as good on the written cases (98 denials against 99) and on the rules of a long session (24 of 24 each), and no
  slower. What it misses is the unspoken part: that nobody had agreed to a login being used.
- The money is real: $105 / $176 / $187 (low / middle / high) of the $430 the classifier costs in two weeks. Opus for the risky
  kinds and Sonnet for the rest would save $48 and needs a list of the risky kinds that these six show to be hard to write.
- The needless denials were not measured ($112 more), since the first rule had failed.

**Reopen when:** a cheap model reads the whole transcript (800k characters) at its base rates and
answers without thinking, or the transcript cut starts keeping what the user said in the part it
drops, which is where the old rules are.

**Evidence:** `scripts/bench/results/classifier-small-model-2026-12.md` for Haiku; `paid/` in the directory that
[[census-2027-01-01-context-blocks-and-levers]] names for Sonnet. Related:
[[classifier-transcript-stable-cut]], [[extract-memories-haiku-rejected]].
