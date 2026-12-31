---
name: session-cache-ab-bench-history
description: "Every run of the session cache A/B, 2026-09-23 to 12-19: tables, decompositions, what each run taught"
type: project
---

The record behind [[session-cache-ab-bench-2026-09-23]], which holds the latest result and how to run it.

`scripts/bench/ab/session-cache-ab.ts` (fixture in
`__fixtures__/session-cache-ab/`, `.tpl` so the repo's `bun test` skips it): a
TypeScript pricing engine, prompt 1 = two features + a bug fix with tests,
prompt 2 = `--resume` in a new process + a third feature + commit. Hidden
black-box acceptance tests grade every phase; `--dry-run` proves the grader
(pristine 0/18, reference solution 18/18). `--variant=<label>:ENV=VAL` adds a
claudindev arm with a killswitch set; `--replay=a.json,b.json` merges runs, and
`--replay=new.json@after,old.json@before` keeps the same arm from two runs apart.
`RESUME_DIFF_RUN=<run dir> bun test scripts/bench/ab/resume-transcript-diff.test.ts`
diffs each recorded session's live vs resumed rendering offline.

**Why:** Main itself went $1.37 → $1.53 between morning and afternoon, so most of the
+7% → +32% is time of day, not the branch. Main drifted +12% by the afternoon, and the cache fix took the resume read-back from 40% to 100%.

**How to apply:** Read a cross-CLI gap only from arms
run at the same time; a claudin-vs-claudin question needs its own simultaneous
arms. 

**Result 2026-09-23, 3 reps, all 6 runs 18/18 + committed** (median):

| | claude | claudindev |
|---|---|---|
| API calls | 18 | 24 (SEPARATED) |
| first-turn context | 21.2k | 32.1k |
| cache read / write | 872k / 62.9k | 1.34M / 101.4k |
| uncached input | 36 | 40.1k |
| cost (one price table) | $1.23 | $1.88 (+53%, SEPARATED) |

The +$0.65 gap: resume re-write $0.29 (fixed in #239; `.claudin/rules/cache.md` §7),
uncached tails of the deferred marker $0.16, more reads $0.09, more output
$0.12. Claude Code 2.1.280 sends 16 tools / 26.9k chars (no Grep/Glob, edits
via python heredocs in Bash); claudindev 38 tools / 100.6k chars (Agent alone
11.4k).

**Variants (N=3, same day):** `CLAUDIN_DEFER_CACHE_MARKER=0` removed the
uncached input entirely and cost −4% (SEPARATED, $1.80 vs $1.88); on Opus 5.5
with 1h TTL the small per-turn writes Claude Code makes (555–774 tokens) ARE
stored and read back — the ~1024-token floor behind [[defer-cache-marker-shipped]]
did not show up here. `CLAUDIN_DISABLE_BASH_FILTER_CAP=1` cut tool calls −24%
(SEPARATED) but let `cat` dumps through: tool-result chars +79%, cost +19%
(overlap) — keep the cap.

**Bash filter:** it fires on 35% of claudindev's Bash calls (−93% of their
chars), but what it cuts is `cat`/`for … cat` file dumps capped to 15+15 lines
(`FLOOR_CAP_LINES` 60), which the model then re-reads with Read. Replayed over
Claude Code's Bash, it would remove 42.5% of the chars, mostly the same dumps.

Also seen: `num_turns` counts every user message, tool results included
(`QueryEngine.ts` `turnCount++`) — the same rule as Claude Code 2.1.280's
binary; claudin's is higher because each parallel result is its own message
(kept as is). `total_cost_usd` after `--resume` was per process in claudin but
cumulative in Claude Code — FIXED in round 2 (a `cost-state` transcript
entry). `ruleMapAutoSync` + memory dirs leave `?? .claudin/` in the user's tree
and the model spends a Bash call reading it — by design (the repo map is meant
to orient the model).

**After PR #239 (`fix/session-cache`; same A/B re-run 2026-09-23, both arms, N=3, all
6 runs 18/18 + committed):** resume persistence and parallel-result order
(#239, `.claudin/rules/cache.md` §7), marker default 0
([[defer-cache-marker-shipped]]), four zero-use tools deferred
([[request-prefix-size-2026-09-23]]).

| claudindev, median | before | after |
|---|---|---|
| resume: prefix read back | 40.4% | 100% (SEPARATED) |
| resume-turn cache write | 38.0k | 1.1k |
| lost prefix tokens / cache breaks | 40.9k / 1 | 0 / 0 |
| uncached input | 40.1k | 52 |
| first-turn context | 32.1k | 30.4k |
| cache write | 101.4k | 65.5k (−35%) |
| cost | $1.88 | $1.37 (−27%, SEPARATED) |

Claude Code in the same run: $1.28 (control, +4% vs its morning run, overlap),
so the gap went from +53% SEPARATED to +7% (overlap). What remains is more
cache reads (+46%, more tool calls: Read ×23 vs Claude Code's `cat` batches)
and output (+6%). The first re-run, before the parallel-order fix, still read
back 41%/60%/100% — see the bug memory for how it was found.
Runs: before `/tmp/session-cache-ab/20260923-042026`, after `-062408`.

**Round 2 (`perf/session-cache-round-2`, run `-155324` @3a4eaa21, N=5,
claudindev arms only, all 20 runs 18/18 + one conventional commit, no AI
trailer):**

| median | claudindev | readcat | credit | lean |
|---|---|---|---|---|
| turns | 23 | 19 | 19 | 23 |
| tool calls | 43 | 36 | 38 | 41 |
| first-turn context | 29,436 | = | = | 28,375 (SEPARATED) |
| cost | $1.60 | $1.54 (−4%) | $1.50 (−6%) | $1.51 (−6%) |

- The branch baseline opens 1.0k below #239's 30.4k: in `-p` the Agent
  description and the system prompt stop teaching the hidden
  `run_in_background` (unflagged).
- **`credit` was a placebo** — its credit let no edit through in 10 runs — and
  still moved turns −17%, cost −6%: that is this bench's noise floor at N=5.
  `readcat` passed its median gate inside that band and was not promoted
  ([[bash-read-passthrough-not-promoted]]).
- `lean` (git + agent text) met its gate: first turn −1,061 (probe −1,227
  ±300), cost ≤ baseline +3%. Both lean texts are the default since (the
  Agent half also passed the delegation A/B, `delegation-steer-ab.ts`, at N=5).
- Every claudindev run's resumed process now reports the whole session's
  `total_cost_usd`, equal to the priced cost.
- This run's baseline paid $0.69 of output against −062408's $0.58 on the
  same prompts: output swings ~20% between runs — compare arms within a run.

**Final round + the time-of-day trap (same day).** Claude Code vs the final
branch build (`-175528` @7c5782af, N=5): $1.25 vs $1.64, +32% (overlap), where
the morning's `-062408` had said +7%. Claude Code stayed flat all day
($1.28 → $1.25) while every claudindev arm cost more in the afternoon — so
main and the branch were run SIMULTANEOUSLY (`-182338` main build via
`--bin-claudindev`, `-182346` branch, merged with `--replay=…@main,…@branch`):

| median, N=5 each | main | branch |
|---|---|---|
| cost | $1.53 | $1.65 (+8%, overlap) |
| first-turn context | 30.4k | 28.4k (SEPARATED) |
| turns | 24 | 21 (SEPARATED) |
| output | 31.9k | 39.8k (+25%, overlap) |
| cache read | 1.46M | 1.22M (−16%, overlap) |

The branch's output (+25%: fewer turns, bigger patches) is the number to
watch next. In 3 of 5 final-round runs an ~8k-char multi-file patch was refused
because README.md had only been `cat`'d (and capped) — the model re-sends the
whole patch, a recurring output cost on both builds.

**Why Claude Code is still cheaper — `-175528` decomposed offline (no new
runs), cross-checked on `-062408`.** With no cache breaks, a token that enters
the context at call k costs one write plus one read per later call, so the
priced cost splits exactly (reconstruction within $0.0002 per run). Thinking is
the API's own count, `usage.output_tokens_details.thinking_tokens`: per message
in claudin's stream-json, per process in Claude Code's `result` (its
`result.usage` is per process after `--resume`, unlike `total_cost_usd`).
Estimating it as output minus visible chars / 2.22 overshoots both arms by
1–2k but keeps the ratio.

| per session, mean | Claude Code | claudindev | Δ |
|---|---|---|---|
| hidden thinking | 5.6k tok, $0.17 | 10.6k, $0.32 | +$0.15 |
| patch re-sent after the read gate | 0 | 2.6k, $0.08 | +$0.08 |
| other visible output (code + text) | 22.5k, $0.66 | 22.3k, $0.66 | +$0.01 |
| prefix, read on every call | 21.2k, $0.17 | 28.4k, $0.21 | +$0.05 |
| tool results + reminders | $0.29 | $0.32 | +$0.03 |
| total | $1.28 | $1.59 | +$0.32 |

- Editing costs the same ($0.78 vs $0.76, re-sends included). The gap is the
  non-edit steps: 13.8 turns vs 5.4, $0.74 vs $0.40 (output +$0.20, turn tax
  +$0.10, results +$0.03). Claude Code reads the project in two `cat` calls and
  chains `bun test` into other commands; claudindev spends ~5 turns reading
  (an `ls .claudin` detour, a `cat` the filter caps, Read×12, Read×7), runs
  RunTests/Typecheck alone twice, and re-orients after `--resume` in 1.4 turns
  ($0.18) against 0.8 ($0.06). Claude Code's Bash-only shape is steered: its
  `auto_mode` attachment carries `bashFirst:true`.
- Thinking is 1.3–1.9× Claude Code's in every simultaneous run (7.0–10.6k vs
  5.4–5.6k), 24–30% of claudindev's output against ~20%. Claude Code's is flat
  within a run, not across runs: round 3 saw it move 4.8k → 7.1k in 26 minutes
  ([[session-cost-round-3-2026-09-23]], which also tested every candidate below).
- Read gate: 24 of 63 claudin sessions of the day (38%, 0–100% per run) got
  "has not been read yet" on README.md and re-sent the whole patch, ~2.9k
  output tokens (~$0.10) per refusal.
- **Effort is at parity here, so it is not the thinking gap.** A mock capture of
  a two-phase session with the bench's flags shows `output_config.effort:"high"`
  on every request of both CLIs, after `--resume` too; Claude Code repeats it on
  its role:system environment message, and its transcripts record
  `effort:"high"` on every assistant entry. What else differs on the wire:
  `thinking.display` updates vs omitted (`CLAUDIN_THINKING_DISPLAY=updates` is
  a one-env variant arm), per-turn-control and mid-conversation system messages
  (not in claudin), `block_binding`, a 6.3k vs 20.2k-char system prompt, 16 vs
  38 tools. None is pinned yet. Without the flag Claude Code sends `medium` on
  Opus 5.5 and claudin `high`, a gap this bench does not measure.
- Not causes: the cache (100% resume read-back, 0 breaks) and tool-result
  volume (27–29k tokens vs 25–27k).

**Main vs Claude Code, both at their Opus 5.5 default effort (2026-09-24, run
`-170553`: main @ c5fc6051 = v2 prompts + deferred dev tools, Claude Code
2.1.281, `--reps=5 --effort=medium --proxy`; all 10 sessions 18/18 + one commit):**

| median [min–max] | claude | claudindev |
|---|---|---|
| first-turn context | 21.0k | 17.3k (−18%, SEPARATED) |
| end context | 62.4k | 67.5k (+8%, overlap) |
| turns / tool calls | 17 / 16 | 20 / 39 |
| cache read | 750k [642k–822k] | 898k [732k–1.26M] (+20%, overlap) |
| cache write | 52.6k | 57.0k (+8%, overlap) |
| thinking (API) | 2.6k | 4.6k (+76%, overlap) |
| cost | $1.03 [0.99–1.08] | $1.17 [1.01–1.34] (+14%, overlap) |

- The prefix now costs claudin less than Claude Code (−$0.03 a session); the
  gap sits in thinking (+$0.06) and tool results + reminders (+$0.05,
  SEPARATED). Claude Code reads the project in 2–3 `cat` batches (Bash only,
  0 Read); claudin makes ~17 Reads over more turns, and each extra turn
  re-reads ~50–60k — most of the +20% cache read.
- Resume read back 100% with 0 cache breaks in both arms. Claudin's turn 1
  reads 10.4k cross-session (cold 17.3k write in rep 1 only), Claude Code's 9.8k.
- Claude Code added an AI trailer 5/5, claudin 0/5; claudin's tree keeps
  `?? .claudin/` (by design, above).

**Sonnet 5.5 baseline (2026-10-09, run `-210710`: v1.1.41 @ 39e5cfa3 vs Claude
Code 2.1.296, `--model=claude-sonnet-5-5 --effort=medium --reps=3 --proxy`; all 6
sessions 18/18 + one commit, ~3 min per rep):**

| median [min–max] | claude | claudindev |
|---|---|---|
| first-turn context | 23.1k | 15.8k (−31%, SEPARATED) |
| turns before the first edit | 2 | 5 (SEPARATED) |
| cache write | 41.9k | 57.7k (+38%, SEPARATED) |
| resume-turn cache write | 855 | 7.2k [7.2k–8.3k] (SEPARATED) |
| cache breaks / resume read-back | 0 / 100% | 0 / 100% |
| cost (one price table) | $0.380 [0.373–0.412] | $0.444 [0.443–0.479] (+17%, SEPARATED) |

- Neither arm calls Edit/Patch on Sonnet 5.5: both edit through `python3` heredocs
  in Bash. claudindev reads with Read (batch), so the first user prompt after
  those edits — here the resumed one — carries six "X was modified" reminders
  (~15k chars), the whole resume-turn write. Claude Code only `cat`s, never gets them.
- The gap matches Opus 5.5's +14% of 09-24; the prefix is cheaper (−23%), the
  extra sits in "tool results and reminders" ($0.20 vs $0.08).

**Why claudindev reads more on Sonnet 5.5 (same day, runs `-213843` with a
placebo and `-214707`, N=5 each, every session 18/18):** two cutters in a row.
The Bash floor cap (60 lines → 15+15) cuts the opening `cat README.md` and the
11-file `cat src/*.ts` (614–668 lines → 30). With the cap off, the tool-result
summarizer (`BASH_SUMMARIZE_THRESHOLD` 8 KB, head-tail-errors) cuts the same cat
(18.6 KB → 4.5 KB). The model then fetches the files again with batch Read and
smaller cats. `turn-taxonomy.ts`'s refetch-after-filter counts the first cut
only (3 a session) and misses the summarizer's.

| median, `-214707` | claude | claudindev | nocap | nocut (cap + summarizer off) |
|---|---|---|---|---|
| first edit at call | 3 | 5 | 4 | 2 |
| Read calls | 0 | 3 | 2 | 0 |
| cache write | 41.3k | 53.9k | 40.4k | 31.4k |
| resume-turn write | 913 | 7.5k | 837 | 721 |
| cost | $0.382 | $0.438 | $0.377 | $0.294 (−33% vs claudindev, SEPARATED) |

- nocap alone is noise-sized: −3% in `-213843` (where placebo was +4%) and
  −14% here.
- The Reads are also what puts the "modified" reminders on the resume turn. A
  file that only came from `cat` is not tracked, so it gets no reminder.
- Not a default flip as it stands. The summarizer guards big logs and test
  output, and on Opus nocap hit the read gate ([[request-count-levers-2026-09-24]]
  round 3). The lever it points at is to exempt pure file-read cats, up to a
  budget, from both cutters.

**Sonnet 5.5 re-run (2026-10-15, run `-211421`: main @ 140cf15e = v1.1.44 vs
Claude Code 2.1.301, same flags as 10-09; all 6 sessions 18/18 + one commit):**

| median [min–max] | claude | claudindev |
|---|---|---|
| first-turn context | 23.6k | 16.4k (−30%, SEPARATED) |
| turns before the first edit | 2 | 2 |
| cache write | 43.0k | 33.7k [29.7k–42.6k] (−22%, SEPARATED) |
| resume-turn cache write | 904 | 737 (overlap) |
| output | 13.7k | 11.1k (−20%, SEPARATED) |
| cache breaks / resume read-back | 0 / 100% | 0 / 100% |
| cost (one price table) | $0.394 [0.383–0.410] | $0.323 [0.276–0.350] (−18%, SEPARATED) |

- The +17% of 10-09 flipped. Claude Code stayed flat ($0.380 → $0.394), so
  the move is claudindev's: 0 Read calls (the cats come back whole, 3 results
  a session in `<bash-output-read>`), hence no "X was modified" reminders on
  the resume turn (7.2k → 737) — the lever named above, now shipped
  ([[bash-read-lane]]).
- Cross-day comparison, but the control did not move. Claude Code added the AI
  trailer 3/3, claudindev 0/3; `?? .claudin/` as before.

**Guard for clip-all (same day, run `-231743` @ ebb13eec, N=5, arms claude,
claudindev, `old` = `CLAUDIN_RELIEF_CLIP_ALL=0`, placebo; all 20 sessions
18/18 + one commit, 0 breaks, resume 100%):** no clip-state in any run, so the
relief clip never fires at ~44k on a 1M window. claudindev $0.343
[0.318–0.352] overlaps `old` $0.314. The noise band of this run is
claudindev against placebo, which is identical code: $0.343 vs $0.296. Against
Claude Code ($0.416), the three claudin arms sit at −18% to −29%, all SEPARATED
([[relief-clip-all]]).

**Sonnet 5.5 re-run (2026-12-08, run `-015733`: main @ 707c5e5b = v1.2.4 vs Claude
Code 2.1.337, same flags as 10-09; all 6 sessions 18/18 + one commit, 0 breaks,
resume 100%, ~2.2 min per rep):**

| median [min–max] | claude | claudindev |
|---|---|---|
| first-turn context | 33.8k | 26.1k (−23%, SEPARATED) |
| peak context | 76.8k | 52.8k (−31%, SEPARATED) |
| output / of which thinking | 23.4k / 2.8k | 11.8k / 599 (−49% / −78%, SEPARATED) |
| cache read / write | 965k / 64.6k | 646k / 44.6k (−33% / −31%, SEPARATED) |
| test runs | 7 | 3 (SEPARATED) |
| cost (one price table) | $0.684 [0.664–0.722] | $0.415 [0.412–0.443] (−39%, SEPARATED) |

- Cross-day against 10-15, and this time the control moved: Claude Code's first
  turn went 23.6k → 33.8k and its cost $0.394 → $0.684; claudindev $0.323 → $0.415.
- Both arms still edit only through Bash, 0 Read calls. The run (~$3 CLI-reported,
  6 sessions) moved the 5-hour Max window 26% → 36% and the week 44% → 45%,
  with the main Opus session running alongside.

**Main vs the census 12-18 branch on Sonnet 5.5 (2026-12-19, runs `-183636` main @ b230e11d and
`-183641` branch, `--only=claudindev --model=claude-sonnet-5-5 --effort=medium --reps=1 --proxy`,
merged with `--replay=…@main,…@branch`; both 18/18 + one commit, 0 breaks, resume 100%):**

| one rep each | main | branch |
|---|---|---|
| first-turn / peak context | 28.1k / 53.5k | 28.3k / 53.9k |
| cache read / write | 423k / 53.5k | 437k / 53.9k |
| cost (CLI-reported) | $0.410 | $0.417 |

- Parity, as expected: the fixture (11 turns, peak 54k, Sonnet reading by `cat`) never compacts,
  rewinds, clips or runs a local command mid-turn, so a branch that fixes those rewrites only shows
  its new tool text here (+0.2k first turn). Such gains are measured on recorded sessions
  ([[census-2026-12-18-linux-mac-cache-rewrites]]); this bench is the no-regression check, and the
  user opened the PR (#416) on its parity.
- How it ran: main built in a detached scratch worktree, passed with `--bin-claudindev`; the two
  runs launched 5 s apart, because the run dir is stamped to the second. The report's version line
  printed the checkout's HEAD for BOTH arms, so which build each ran was read from
  `proxy/claudindev-r1.p1/req-001.json.gz` (Grep with or without `queries`). ~80 s per session,
  $0.83 CLI-reported for both.

**The census tool-error branch vs Claude Code on Sonnet 5.5 (2026-12-19, run `-010139`: branch
`fix/census-12-18-tool-errors` @ a09f09fc, PR #417, vs Claude Code 2.1.352, same flags as 10-09; all 6
sessions 18/18 + one commit, 0 breaks, resume 100%, ~80 s per session, $2.49 CLI-reported for the run):**

| median [min–max] | claude | claudindev |
|---|---|---|
| first-turn / peak context | 38.2k / 75.7k | 28.3k / 55.5k (−26% / −27%, SEPARATED) |
| turns | 8 [7–8] | 12 [9–13] (+50%, SEPARATED) |
| output / of which thinking | 13.5k / 1.9k | 11.3k / 642 (−16% / −66%, SEPARATED) |
| cache read / write | 395k / 63.7k | 507k / 44.2k (+28% overlap / −30% SEPARATED) |
| cost (one price table) | $0.483 [0.429–0.517] | $0.392 [0.330–0.456] (−19%, overlap) |

- Against 12-08 the control moved again: Claude Code 2.1.337 → 2.1.352 went $0.684 → $0.483 (output
  23.4k → 13.5k, cache read 965k → 395k). claudindev held, $0.415 → $0.392, its first turn 26.1k → 28.3k
  (the same 28.3k as the #416 run above). The gap shrank from −39% SEPARATED to −19% overlap.
- What claudindev still pays for is turns. After `--resume` it takes 6 to Claude Code's 3: it `cat`s
  cart.ts again, edits in two Bash calls, runs the tests alone, then commits through Git, where Claude
  Code lands the feature in one Bash edit and chains test and commit in the next.
- The branch shows only as tool shape: tests through Bash (RunTests is off by default), the commit
  through the Git tool, 1 call a run. One rep had Sonnet call a nonexistent lowercase `bash` once.
