---
name: gemini-addendum-levers
description: Two opt-in levers on the Gemini addendum since 2026-11-30 (d182a6e5, branch fix/antigravity-login-and-prompt) — the command-shape note (CLAUDIN_BASH_PREFIX_SHAPES) and the batched-edits clause (CLAUDIN_GEMINI_BATCH_EDITS), both off until an A/B that is still owed; the gemini family now resolves by model id behind openai-compatible providers too, which also gives those the lean tool-prompt tier; the census numbers behind both
type: project
scope: src/agent/prompts/familyAddendums
impact: functional
---

**A/B — 2026-12-01, not run.** The Antigravity login worked and the prompt block was reworded
([[antigravity-blocks-claude-code-prompt]]), so the bench could finally run there; the account
was a free tier with a weekly window it counts in tokens. One `session-cache-ab` session cost
10.79 pp (2 phases, 16 calls, 362k input, 82% cached); the bisect that found the block had
already spent ~65 pp. At 0.98% the backend answers a third 429 shape: `Individual quota
reached. Please upgrade your subscription… Resets in 165h`, `details[].reason = QUOTA_LIMITED`.
`addendum-ab.ts` (new, quota-sized: one prompt, search a file, edit two, ~5 calls) is built for
the day the window resets (2026-12-08): 4 arms × N=3 ≈ 12 runs ≈ 4–5 pp. Its first call was
spent before the quota ran out, so it is uncalibrated — the run above is the only data point.

**Decision:** `getGeminiAddendum()` (`familyAddendums/gemini.ts`) adds two bullets to the four-bullet
Gemini addendum, each behind an opt-in `CLAUDIN_*` lever in `steeringToggles.ts`, OFF by default and
byte-identical when unset. They come from agy 1.5.20's prompt ([[antigravity-prompt-tools-capture]]):
the one section claudin had no counterpart for (`<terminal_sandbox>` rule 5, auto-approvable command
shapes) and the batch-edits clause the Anthropic addendum already carries and Gemini did not.
- `CLAUDIN_BASH_PREFIX_SHAPES=1`: which command shapes make "always allow" save a whole-command rule
  that never matches again — an env assignment ahead of the binary, a wrapper (`timeout`, `env`,
  `nice`), a `$(...)` in the first two tokens, `${VAR}`. Worded for **claudin's** engine
  (`getSimpleCommandPrefix`, the injection validator), held to it by `gemini.test.ts`; `xargs`,
  `sudo <subcommand>`, plain `$VAR` and `&&` are left out because claudin does not penalize them.
- `CLAUDIN_GEMINI_BATCH_EDITS=1`: the Anthropic clause's default form — one Patch with a section per
  file, the files Read first in a single message.
- `getModelFamily`'s `openai` case gained `GEMINI_MODEL_RE` (the kimi/glm precedent), so
  `google/gemini-…` on OpenRouter, Novita, Groq or any openai_compat proxy reaches the family — it was
  `default` → no addendum. Cloud tags (vertex/bedrock/foundry) untouched; `gemini-vertex`/`gemini-adc`
  are provider `gemini` already.
- That routing is unconditional, and it also moves those profiles from the verbose to the **lean**
  tool-prompt tier (`FAMILY_TIER`, `toolPromptTier.ts`): Bash, Edit and Write lose their per-tool
  guardrails, as native Gemini already does. The 12-01 review round found it undocumented; the user
  kept it ("manter e documentar"), pinned in `toolPromptTier.test.ts`.

**Why:** the user asked what agy's prompt had that claudin's lacked, to port "what can be improved"
into the addendum. Everything else in the agy prompt is covered, contradicted (`# Delivering work` vs
"ask rather than assume"; `file://` links vs `file_path:line`), sandbox-gated, or has no counterpart.
The prior is weak on purpose — four rounds of prompt levers on Opus moved no call count
([[request-count-levers-2026-09-24]]) — so both ship as opt-in levers and are promoted only on a
measured win against a placebo arm (the user's rule for any default flip).

**The census** (`scripts/bench/tokens/addendum-lever-census.ts --days=90`, 2026-11-30, 2,164 files,
41,654 Bash calls; `--transcripts=<dir>` scores an A/B arm): fixable shapes **9.0 %** of all Bash calls
(env-assignment 6.9 %, wrapper 2.0 %, substitution 0.1 %); prefix rule 24.8 %; second-token 66.2 %
(not fixable); flagged by the injection validator 8.2 % (a decision every time, whatever the rule).
Edit runs: split **23.2 %**, batchable (every file Read before) **3.9 %** — on Claude only: **no Gemini
session in 90 days**, so lever B rests entirely on the A/B. The 5 % rule ("below it, do not write the
bullet") was met.

**What changes for a teammate:** the proxy routing above is live; the two bullets change nothing until a
lever is promoted. The A/B is **owed** and was
deferred by the user on 2026-11-30 ("deixa pra depois"): claudindev had no Antigravity profile, and the
sign-in blocked on the env vars ([[antigravity-provider]]). To run it: `session-cache-ab.ts
--variant=placebo:CLAUDIN_BENCH_PLACEBO=1 --variant=shapes:CLAUDIN_BASH_PREFIX_SHAPES=1
--variant=batchedits:CLAUDIN_GEMINI_BATCH_EDITS=1 --variant=both:…`, `--only=` the claudindev arms,
the Gemini profile active, N=5 first; usage from the transcripts (the wire proxy is Anthropic-only).
Gates: shapes — the census's prefix-rule share above base AND placebo, calls ≤ base; batchedits —
split-edit count below both, calls below both, no Patch re-sent whole after a missed hunk; both 18/18.
A pass goes default-on with a `=0` killswitch; a fail is parked with its verdict in the toggle's doc.
Alternative vehicle offered: the OpenRouter profile with `google/gemini-3-flash-preview` (now in the
family; the harness already prices gemini-3-flash) — not the Antigravity wire.

**Evidence:** `gemini.test.ts` + `index.test.ts` + `steeringToggles.test.ts` + the census test;
break-probe `scripts/migrations/probes/geminiAddendum.json` 14/14 red, 1 control green; the 8
cache/neutrality invariant suites green on the build; `dump-system-prompt` from the bundle under a
Gemini profile: on = off + the two bullets; under an Anthropic profile: on ≡ off; under an
OpenRouter+gemini profile: the bullet reaches it. Full suite vs a main run in the same directory
(2026-11-30): 83 vs 82 names, the 82 pre-existing
([[full-suite-local-main-fails-2026-11-30]]), the 83rd the stale-SDK converse test, green after
`bun install`. One trap hit on the way: the census test called `test.afterAll` (not a Bun export),
bun dropped the whole `describe` silently and the focused run read "21 pass, 0 fail" with exit 1 —
the testing rule's "exit 1 with 0 fail is a real failure", verbatim; fixed, 504 green, exit 0.

**Since:** the live header check (G0) passed on 12-01, 18/18 of agy's block ([[antigravity-provider]]),
and the levers were committed as d182a6e5 on `fix/antigravity-login-and-prompt`.
