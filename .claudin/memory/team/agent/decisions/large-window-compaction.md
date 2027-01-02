---
name: large-window-compaction
description: "Compacting a 1M thread early: refuted at 147k (10-31), passed at 347k on Sonnet (01-02); user to decide"
type: project
scope: src/agent/compact/autoCompact.ts, src/agent/compact/reliefPolicy.ts
impact: rejected
---

**Decision:** nothing changed. A 1M main thread still clips at 735k and
compacts on starvation or at 967k.

**Why:** the 10-23..24 census found the main thread's cache reads were $92 of
$147, with context p50 360k and no main thread reaching the 735k trigger. The
user chose to attack it in the same branch, reopening their 10-09 rejection of
"a fixed lower ceiling" ([[relief-starved-compacts-keepalive-default]]). The
candidate missed its gate, and the gate's bench cannot test the 1M claim, so
the honest reading is inconclusive, not refuted.

**What changes for a teammate:** do not reopen this with a lower clip trigger —
at Opus 5.5 prices a 1h write costs 40 reads and earlier clips lose money.
Compaction is the lever left, and `CLAUDIN_AUTOCOMPACT_PCT_OVERRIDE` alone is not
its arm: it also lowers the clip trigger, so the clip fires first and nothing
compacts. Pair it with `CLAUDIN_DISABLE_RELIEF_POLICY=1`. Any clip or
compaction figure from `relief-ceiling-sim.ts` before 10-24 used a write of 20
reads and no thinking drop; recompute it before citing it.

**Reopened 2026-10-31, refuted on what it loses ([[census-10-30-compaction-meta-ttl]]).**
The run below was redesigned against the real setting: the default 1M window, where the base
neither clips nor compacts (sessions of 10-25..30: context p90 624k, under the 735k clip), and a
candidate compacting at a fixed ~147k (`CLAUDIN_AUTOCOMPACT_PCT_OVERRIDE=15` +
`CLAUDIN_DISABLE_RELIEF_POLICY=1`). `context-relief-ab.ts` got `--dirs/--large/--effort`, a
re-read count that skips the script's own repeats, compaction counts and `--gate=`.
- **Sonnet 5.5 calibration** (1 rep, 24 files, ~284k): cost −52%, but edit-turn lookups 2.7×
  and re-reads 2.2× the base. The base clipped at 415k through the RSS lane (250k retained), so
  24 files is too many.
- **Opus 5.5** (1 rep, 18 files ~232k, effort medium, with a placebo): $5.10 against $7.64
  (−33%), 2 compactions, edits 18/18 in every arm, but lookups 28 vs 3 and 14 re-reads after the
  first compaction against 0 in the base. Both gates (≤2×, ≤1.5×) fail by far, so the run
  stopped at one rep, as agreed before it started. The placebo clipped (21 ids, peak 410k, +27%
  cost): 18 files still sits at the RSS lane's edge; a rerun should use 16 (~200k).
- **Reading:** the summary keeps the task, not the file bodies, and the model reads them again
  edit by edit. The post-compact restore brings back at most 5 recent files at 5k tokens each
  (`postCompactAttachments.ts`), and the fixture edits 18 files of 30-70 KB. If this is reopened,
  the candidate is a wider restore of the files still to be edited, not a lower trigger.

**New since, 2027-01-01 (the decision stands; measured at the user's request):** Claude Code 2.1.334 (12-01) and opencode
2.6.0 (12-17) compact 1M Claude models near 367k by default, and Claude Code also compacts over 200k after an idle hour,
before the cache expires. Replayed with `main`'s code over 12-18..01-01 ($2,245 of main threads):
- **500k is the candidate, not 367k:** $280 / $373 / $424 saved (low / middle / high) for 8.7% more calls, against $219 / $392 /
  $474 for 16.5%. The idle trigger adds nothing on top of 367k and is worth $27 alone.
- **Twelve real compactions, all near 735k:** 9 to 19 extra calls each, far from the bench's 9×. Failed edits did not change,
  finished work was redone in 3, and no decision of the user was broken. The context is about 90k from the second request on.
- **A graded A/B passed on 2027-01-02** (Sonnet 5.6, three repetitions with a placebo, $26.7, the rule fixed before the first).
  The user states three decisions early, and 14 or 15 files are read and edited. Compacting at 347k broke none of the
  decisions, left the frozen file alone, landed every edit and named the finished ones right each time, like the base, for
  $2.59 against $3.16 (median). It looked things up again 5, 19 and 9 times in the edits that followed, where a mean of 19 was
  the limit and the base did so never.
- **Open:** Opus, a second compaction in one session, and work that is not scripted. v1.2.11 has both switches: `/autocompact
  533k` compacts at 500k, and `CLAUDIN_DISABLE_RELIEF_POLICY=1` keeps the clip from going first. Some weeks of real sessions
  that way tell more than the same script on Opus ($72).

**Rejected:**
- Clipping earlier (calibrated replay: clip at 600k +6%, 500k +1%, 400k −6%,
  300k −14% of main reads — small at best, negative below 400k).
- `compact50clip` (`CLAUDIN_AUTOCOMPACT_PCT_OVERRIDE=50` alone): +3% in the A/B,
  it never compacted.
- `compact50` as a default: −6% SEPARATED against the −15% gate.

**Evidence:**
- Replay, `relief-ceiling-sim.ts --main --compact-at --regrowth=1.55
  --post-compact=60000`: +26% at 588k, +28% at 490k, +42% at 392k — an upper
  bound on 8 threads, sensitive to the regrowth factor (+39% at 1.0), with no
  term for the working context a compaction loses.
- A/B, `scripts/bench/results/context-relief-ab-compact50-2026-10-24.md`: Sonnet
  5.5, window 140k, N=5, with a placebo. `compact50` (compaction at 50%, no clip
  lane) −6% SEPARATED, lookups 8 vs 13, edits 10/10, one compaction per rep.
  The bench compacts at call ~27 of ~37 at ~60k context, against p50 360k in
  the census, so the one-off summary weighs far more than on a 1M thread.
- The deciding run proposed here (Opus, a 300k window at 50%) was replaced on
  10-31 by the real-setting run above: at 300k the base clips at 210k, a relief
  the 1M default never reaches. `--per-phase=20+` was never valid; it parsed as
  NaN and ran zero turns.
- Measured on the way (`composition.ts`, 9 main threads over 300k): thinking is
  ~34% of the context, clearable results 28%, rules loaded on demand 10%; a
  clip-all on the 5.5 models frees 49-65% in one go (the server's thinking
  drop); after a clip, growth per call runs 1.55× faster.
