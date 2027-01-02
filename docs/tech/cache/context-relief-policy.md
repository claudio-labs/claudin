# Context relief — the mechanisms, what they cost, and the policy that replaced them

Status: **implemented** (`perf(cache): unify context relief into one
usage-driven policy`, 2026-09-03), on top of the measurements and
instrumentation from the same day
(`perf(cache): keep deferred tools in the prefix and surface server-side clears`).
Sections "Where the numbers come from" through "The cost model" describe the
four uncoordinated mechanisms as they were and why; "What shipped" at the end
is the current design. The mechanism numbers (1–5) are kept so the
instrumentation labels in old logs still resolve.

## What shipped

One decision, one source of truth, no message ever dropped from the API view:

- **`src/agent/compact/reliefPolicy.ts`** — pure. `decideRelief` has two
  lanes and one action:
  - *window*: `usedTokens > T`, `T = min(fraction × effectiveWindow,
    autocompactThreshold − margin)`, `margin = clamp(0.1 × window, 5k, 20k)`,
    fraction 0.75 retain / 0.5 aggressive (the existing
    `sizeStubThresholdFraction`). Target `T − B`, `B = reliefBandTokens`
    (60k, new profile field) clamped to 30% of `T`. 200k → T≈135k, target
    ≈94k; 1M → T≈735k, target 675k.
  - *rss*: retained full clearable tool_result tokens > `retainedHighWaterTokens`
    (250k retain) → target `retainedLowWaterTokens` (125k). This is the old
    byte-guard, expressed as the same action.
  - Both fired → one event sized by whichever asks for more.
  - `selectReliefIds`: oldest first until the request is covered — the rss
    lane always, the window lane only under `CLAUDIN_RELIEF_CLIP_ALL=0`. By
    default a window event selects every candidate (clip-all, below).
  - **Units (fixed 2026-09-29).** Once a response carried usage, the window
    lane's request is REAL tokens, while candidate savings are estimates at
    the family ratio (3.5 chars/token). The shell converts them with the
    measured tool-output ratio (`getToolOutputBytesPerToken`: 2.4 on Opus
    4.7+, 3.1 on earlier Claude). On Opus 5.5 / Fable 5.1 a thread's first
    clip also drops, server-side, every thinking block after the first
    clipped result (`block_binding: drop_block`), and that thinking is
    subtracted from the request. Before both, a sub-agent at 263k asked to
    free 73k lost 204k (≈140k of results + ≈50k of thinking) and re-read
    what it lost; the same selection replayed now takes 8 clips instead of
    68 for ~88k.
- **`usedTokens` is real usage**: `tokenCountWithEstimation` (previous
  response's counted tokens + estimate of the tail), measured over
  `applyStableStubs(messages)` so the estimated part already reflects the
  clipped set. That is what makes the policy stateless: the clip is applied
  at the wire on the same request, the next response counts the stubs, and
  a request in between sees the stubbed estimate — no latch.
- **The action is the stable-stub clip** (`addClippedIds`), so the rewrite
  is byte-stable and keeps the head (`stubKeepHeadChars`): the cache breaks
  once per event and the model can still see the result existed.
- **One call site**: `microcompactMessages` (`microCompact.ts`), pre-request,
  REPL and headless alike. Gated on a `querySource` so `/context`, `/compact`
  and `analyzeContext` never mutate the clipped set (the old estimate trigger
  did). The time clip (mechanism 2) runs first, unchanged.
- **Candidate walk** `collectClearableCandidates` (`stableStubState.ts`):
  the old byte-guard's pass 1 — protected `keepRecentTurns`=2, pins, errors,
  images, `MIN_STUB_TOKENS`, head-stub savings — plus two new skips: ids
  already in the clipped set, and tools outside `isCompactableTool`.
- **Deleted**: the estimate-driven size trigger, `pruneToolResultsByBytes`
  (its pass 2), `evictOldStubbedMessages`, `evictToMaxSize`,
  `EVICT_MIN_BATCH`, `EVICT_TRIGGER_AT`, the REPL post-turn `reasons[]`
  block, the idle-gap sweep in `useOnSubmit`, and the per-iteration
  byte-guard in `QueryEngine` (now `applyStableStubs`, which frees the
  strings the pre-request clip marked). The REPL post-turn pipeline is
  `pruneOldToolResults` (aggressive only) → `applyStableStubs`.
- **Display cap is a render window**: `REPL.tsx` mounts the last
  `MAX_DISPLAY_MESSAGES` (200) of the state array only when
  `CLAUDIN_DISABLE_MESSAGE_TIMELINE=1` restores that window
  (`src/agent/repl/displayWindow.ts`); by default the whole array is rendered
  and each path bounds itself (virtual list viewport in fullscreen,
  `computeSliceStart` inline). The array itself is never cut either way, and
  index-based consumers keep the full array.
- **Killswitch** `CLAUDIN_DISABLE_RELIEF_POLICY=1` turns off the window lane
  only; rss lane, time clip and autocompact remain. No legacy path is kept —
  the flag leaves a safe state, not the pre-policy one.
- **Instrumentation**: `[RELIEF] relief clip (N tool results, ~Xk tokens,
  window|rss lane): trigger T → target …` in `--debug`, the same string as
  the `notifyCacheDeletion` reason (`[PROMPT CACHE] expected drop: …`) and
  on the `[Cache: … • prefix rewritten: …]` line (main thread only).
- **A clip must free one band; less is starvation, and starvation compacts
  (2026-10-09).** The 2026-10-02..09 census found a 1M main thread (ed9c2e1c,
  1,315 calls, average 611k, peak 957k, zero compactions) whose floor sat
  200–320k above the 625k target. The flat 4k event floor let 18 clips of
  ~4–6k through, each a full rewrite of a ~800k prefix ($142, plus 9 floor
  rewrites on the next human turn, $68), freeing 0.5% at a time. Now:
  - `reliefEventFloor` = `max(4k, trigger − target)`: the band is the
    spacing the cost model below calls optimal, and since `tokensToFree ≥
    band` whenever a lane fires, an event that reaches its target always
    passes. With nothing clearable at all the lane is starved too.
  - A starved *window* lane returns `reliefStarved` from
    `microcompactMessages`, and `shouldAutoCompact` compacts on the same
    request instead of waiting for the threshold (967k on 1M, ~735k now).
    Killswitch `CLAUDIN_RELIEF_STARVED_COMPACT=0`.
  - Only a thread that owns its prefix runs relief (`ownsItsPrefix`: main
    thread, `sdk`, fresh `agent:*`). A fork shares the parent's tool_use ids
    and, through `currentKey()`, its clipped set: an `extract_memories`
    fork's clip at 700k+ stubbed the main thread's next request three times
    in that session, unannounced.

  `relief-ceiling-sim.ts --main --session=ed9c2e1c --triggers=735000`
  replays the arms (`--min-event=band`, `--starved-compact`); its recorded
  context already includes the real clips, so it under-counts them and is
  only good for comparing arms: one compaction near 735k, net reads saved
  $24 → $66 (an upper bound: re-reads after the compaction are not
  simulated).
- **A window event clips every old result (clip-all, 2026-10-15).** Clips
  go oldest first, so the cache is rewritten from the first clipped block —
  in practice from right after the system prompt — whatever the event frees.
  A one-band event therefore paid for the whole history to free one band:
  50.7k rewritten for 24k freed on the 140k-window bench, 560–690k for
  133–159k on the 1M main threads of the 10-08..15 census. Clip-all keeps the
  trigger, the band (it is still the starvation floor) and the protected
  last two turns, and selects every candidate outside them: the extra stubs
  shrink what is rewritten instead of adding to it.
  - A/B (`context-relief-ab.ts`, Sonnet 5.5, `--window=140000`, N=5,
    parallel arms, one price table; with Claude Code and a placebo): cost
    $1.258 → $0.987, −22% SEPARATED (placebo +1%); rewrite 51.0k → 20.7k;
    end context 64.7k → 34.4k; cache read −26%; clipped ids 7 → 12 in every
    run; edit-turn lookups 8 → 11 (overlap), re-reads equal, 10/10 edits.
    The window lane off (`CLAUDIN_DISABLE_RELIEF_POLICY=1`, autocompact only)
    came to $1.194 and Claude Code to $1.150, both separated from clip-all.
  - 1M replay: `relief-ceiling-sim.ts --since=2026-09-17 --main
    --triggers=735000 --min-event=band --starved-compact --clip-all` — net
    $65.47 → $96.24 over 8 threads in four weeks (upper bound, as above).
  - The rss lane keeps its low-water target: it bounds memory, not cache.
  - Killswitch `CLAUDIN_RELIEF_CLIP_ALL=0` (back to one band).
- **A call keeps its input for its 10 newest results (2026-10-19).** The protected
  `keepRecentTurns`=2 counts user messages, and every tool_result is one, so
  it is two round trips — and a call's INPUT, one message before its result,
  went one round trip earlier still. A mid-turn clip on 2026-10-16 stubbed
  the patchText of four Patch/Write calls 30 s to 2.5 min old, and 58 s later
  the model sent a new Patch whose patchText was the `[clipped: …]`
  placeholder (refused by `clipStubEcho.ts`); cd29d57b did the same.
  `collectClearableCandidates` now keeps an input while its call's result
  sits in the last `max(keepRecentTurns, KEEP_RECENT_INPUT_RESULTS)` = 10 user
  messages — 10 tool results, so fewer round trips when calls run in
  parallel — for both lanes that clip inputs (window relief and the idle-gap
  clip). Results keep their window of 2. Since 2027-01-02 both windows also
  hold all that follows the newest response: counted result by result, a clip
  right after a batch of five took three that no request had carried yet (6 of
  the 109 clips of 2026-12-18..01-01 took one).
  - It costs no cache: the rewrite starts at the oldest clipped block either
    way. `relief-ceiling-sim.ts --since=2026-10-12 --main --clip-all
    --min-event=band --starved-compact --input-keep=2|10` moves net savings
    by under 1.3% at every trigger from 300k to 700k.
- **A lower ceiling for 1M main threads was measured and NOT promoted
  (2026-10-24).** In 10-20..24 no main thread reached the 735k trigger, though
  cache reads were $92 of the main thread's $147 (p50 360k). Two questions:
  - *Clip earlier?* No. At Opus 5.5 prices a 1h write costs 40 reads. After the
    first clip a later one frees little: the stub heads, inputs and rules stay.
    `relief-ceiling-sim.ts` with the thinking drop and the measured regrowth
    (1.55×) puts clipping at 600k at +6% of main reads and at 400k at −6%. The
    replay had said the opposite until it was repriced from Opus 5's 20 reads
    per write.
  - *Compact earlier?* `--compact-at` puts compaction at 490k at +28% (an upper
    bound). The A/B (`scripts/bench/results/context-relief-ab-compact50-2026-10-24.md`,
    Sonnet 5.5, window 140k, N=5, with a placebo) had compaction at 50% with no clip
    lane at **−6% SEPARATED**. Edit-turn lookups fell 13 → 8 and edits stayed
    10/10, but the cost missed the pre-registered −15%. The arm with only
    `CLAUDIN_AUTOCOMPACT_PCT_OVERRIDE=50` never compacted: that override also caps
    the clip trigger under the threshold, so the clip fires first.
  - Also measured: thinking is ~34% of a large main context, and a clip-all event
    on the 5.5 models frees 49–65% at once, through the server's thinking drop.

Tests: `reliefPolicy.test.ts` (the decision table), `microCompact.test.ts`
(the shell: clip-all by default, the oldest-first band under `=0`, the rss
lane untouched by clip-all, no re-clip on the next request, analysis
callers, killswitch), `stableStubState.test.ts` (the candidate walk, the
input window and the rss lane end to end, pins),
`requestDeterminism.invariant.test.ts` (byte-stability of the new post-turn
pipeline, and the idle-gap clip's input window). Break-probe specs:
`scripts/migrations/probes/reliefSelection.json`, `reliefClipAll.json`.

Adoption bench: `scripts/bench/ab/context-relief-ab.ts` — see the section at
the end.

## Where the numbers come from

One week of real sessions in this repo (2026-08-27 → 09-03): 20 sessions,
1,965 API calls, `claude-opus-5` (1M window), Anthropic OAuth, `retain` profile.

| metric | value |
|---|---|
| input tokens served from cache | 370.8M (96.8%) |
| `cache_creation` (all at the 1h tier, 2× write price) | 5.99M (1.6%) |
| uncached input (the defer-marker tail) | 6.34M (1.7%) — p50 3.4k / p90 5.2k per call |
| read:write | 62:1 |
| prefix breaks (cache_read dropped >2k vs previous call) | 27 in 1,965 calls (1.4%) |
| tokens rewritten by those 27 breaks | 1.92M = **32% of all cache_creation** |

Cost-equivalent at Anthropic list prices: ~$937 actual, $5,854 without caching,
$681 theoretical floor (everything read, nothing written). So the whole
remaining headroom is ~27%, and the part that is *policy* — the 27 breaks — is
about a third of that.

Break causes, by what happened between the previous call and the break:

| cause | n | tokens rewritten |
|---|---|---|
| history dropped ≥50% at a new user prompt (419k→53k, …) | 8 | 465k |
| ToolSearch discovered a deferred tool (fixed in this PR) | 6 | 497k |
| new user prompt + history shrank 10–47k | 6 | 701k |
| task-notification + history shrank | 2 | 115k |
| session start, 2nd call `cache_read=0` (MCP pool settled) | 1 | 52k |
| mid-loop, same size (server-side noise) | 3 | 21k |

None of the 8 "≥50%" drops is a compaction — zero `isCompactSummary` rows in
those 8 transcripts. They and the 6+2 "shrank" drops are the client-side
mechanisms below firing; which one is what the instrumentation now records.

## The four mechanisms as they were (plus one that is inert here)

Historical — 1, 3 and 4 no longer exist in this form (see "What shipped").
All of these removed or rewrote bytes **behind** the cache marker, so each
firing was one full rewrite of everything after the cut point. They are
listed in the order they ran.

### 1. Client size-driven stable-stub clip — `src/agent/compact/microCompact.ts`

Trigger: `estimateMessageTokens(messages) > min(0.75 × effectiveWindow,
autocompactThreshold − 5k)` (`sizeStubThresholdFraction`, retain). Freezes
all but the last 2 compactable tool_results into the clipped set; from then
on every request rewrites them to the same stub bytes (stable — one break,
then warm). On a 1M model the trigger sits at ~735k **estimated** tokens, so
it effectively never fires there; on a 200k model it is ~135k.

### 2. Time-based clip — same file, `maybeTimeBasedMicrocompact`

Trigger: idle gap > 60 min (retain `timeBasedGapMinutes`). Free by
construction: the 1h cache already expired, so clipping before the rewrite
only shrinks what gets rewritten. Persists through the same clipped set.

### 3. Byte-guard — `stableStubState.ts::pruneToolResultsByBytes` (REPL post-turn)

Trigger: retained full tool_result tokens > 250k **estimated** → stub the
oldest until ≤ 125k. Its purpose is RSS (≈1 MB of string payload per 250k
tokens); it is only reachable on 1M-window models or pathological
accumulation. When it fires it removes ~125k+ of content in one step — the
shape of the 8 biggest drops in the table above. Runs in
`useOnQuery.ts` after every turn, so the rewrite lands on the next turn's
first request.

### 4. Display-cap eviction — `stableStubState.ts::evictToMaxSize` (REPL post-turn)

Trigger: display array > `EVICT_TRIGGER_AT` (300) → cut to
`MAX_DISPLAY_MESSAGES` (200). Hysteresis band = ~100 messages, so it fires
roughly once per 100 display messages once a session is past 300. Under
retain the evicted messages carry FULL tool results (nothing was stubbed),
so each cut both rewrites the prefix and loses whatever the model had read
in those messages. This is the best match for the "shrank 10–47k at a new
prompt, every ~25 calls" pattern in session 6bbe7c74: 50–76 transcript
messages per cycle ≈ 100 display messages once attachments are counted.
`evictOldStubbedMessages` (batch of 24 stub-only pairs) is the same shape
for stubbed content.

### 5. Server-side `clear_tool_uses` — `src/agent/cache/anthropic/apiMicrocompact.ts`

Trigger: real input tokens > 140k → clear at least 80k of clearable tool
results (down to a 60k working set). Sent under retain when the
`context-management` beta header is on. **In this environment it never
fires**: `CLAUDIN_DISABLE_EXPERIMENTAL_BETAS=true` is set in the user's
shell, `shouldIncludeFirstPartyOnlyBetas()` returns false, the header is not
sent, and `context_management` is dropped from the body
(`streaming.ts`, the `useBetas && betasParams.includes(CONTEXT_MANAGEMENT_BETA_HEADER)`
guard). Verified 2026-09-03 with `API_MAX_INPUT_TOKENS=45000`: five Reads
took the prompt to 137k and every response carried `context_management: null`.
So the retain profile's documented "near-ceiling backstop" is inert here,
and the cycles observed in the week are entirely client-side (3 and 4).

When the header IS on, the clearable list is now derived from the tool pool
(`clearableResult: true` on the Tool, `clearableToolNamesFromPool`) instead
of a hand-kept constant that had silently excluded every fork tool (Git,
Build, RunTests, Typecheck, LSP, Monitor, Container).

## The cost model (why "raise the trigger" is not the fix)

Prices (Anthropic, per token): read `r = 0.1`, 1h write `w = 2.0`, relative
to base input. Let the context grow `g` tokens per call (≈1.5k/call measured
in tool loops), a relief event cut the history by a band `B` and leave `R`
tokens that get rewritten at `w`. Period between events `N = B / g`. Cost per
call:

```
f(B) = w·R·g / B  +  r·(R + B/2)
```

Minimizing: `B* = sqrt(2·w·R·g / r)`. With `R ≈ 60k`, `g ≈ 1.5k`:
`B* ≈ sqrt(2·2·60k·1.5k / 0.1) ≈ 60k`. The server clear's 80k band and the
display cap's ~35–45k effective band both sit within a few percent of the
optimum; `f` is flat around `B*` (a 40k band costs ~$0.19/call vs $0.18 at the
optimum). **Tuning the band buys almost nothing.** What the current design
loses is not dollars but *information*: mechanisms 3 and 4 drop full tool
results with no summary, so the model re-reads (more calls) — a cost the
token accounting does not attribute to the eviction.

That holds with `R` fixed, and `R` is not: with oldest-first clips the
rewrite starts at the first clipped block, so `R` is the whole history after
the system prompt minus what the event freed (~50k on a 140k window, ~600k on
1M — where `B* ≈ 190k` by the same formula). Freeing more in the same event
lowers `R` instead of trading against it, which is why clip-all (above) won
−22% where a band change could not.

## What the instrumentation records

- `[PROMPT CACHE] expected drop: <mechanism>` in `--debug` logs, naming
  which client mechanism announced the rewrite (`relief clip (N tool
  results, ~Xk tokens, window|rss lane)`, `idle-gap clip`; pre-policy logs
  also carry `display-cap eviction (112 msgs)`, `byte-guard stub`,
  `stable-stub clip (N tool results)`) — via the `reason` argument of
  `notifyCacheDeletion`.
- `[PROMPT CACHE BREAK] server clear_tool_uses (cleared N tool uses, -Xk
  tokens, expected)` when the response's `context_management.applied_edits`
  says the server edited the prompt; the summary is also stored on the
  turn's last assistant message (`applyMessageDeltaToLastMessage`).
- `[PROMPT CACHE BREAK] tools changed (+2/-0 tools: +EnterPlanMode,+ExitPlanMode)`
  — deferred tools now contribute their name to the detector's tool hash,
  so a discovery-driven array change is attributed instead of reading as
  "server-side (prompt unchanged)".
- The per-turn `[Cache: … read • hit N% • server cleared N tool results (-Xk)
  • prefix rewritten: relief clip (…)]` line and
  `/cache-stats` (`Server clears:` tally) — `cacheStatsTracker.ts`.

## The sketch the implementation followed

One decision, one source of truth. Written before the implementation; kept
for the reasoning, with what changed on the way marked inline.

1. **Source of truth = the previous response's real `usage`** (`input +
   cache_read + cache_creation`), never the client estimate. Estimates drift
   30%+ on code and are what made retain's 0.85 fraction fire too late in
   the bench. *Shipped as `tokenCountWithEstimation` over the stubbed view.*
2. **One trigger, relative to the effective window**, capped below the
   autocompact threshold — e.g. `min(0.7 × effectiveWindow, autocompact − 20k)`
   — replacing the fixed 140k, the 0.75 estimate, the 250k estimate and the
   300-message count. On a 1M model that is ~690k; on 200k, ~135k. *Shipped
   with the profile's existing 0.75/0.5 fraction and a margin that scales
   with the window (a fixed 20k swallowed small bench windows); the server's
   140k and the 250k rss high water stay as their own lanes because they
   bound different things (a different backend; process memory).*
3. **One relief action, in this order of preference**, applied once per
   event: (a) server `clear_tool_uses` when the beta is on (exact, cheap,
   keeps the array), else (b) stable-stub clip of the oldest clearable
   results down to a target band `B*` below the trigger (the clip is
   byte-stable, so the rewrite happens once), never (c) raw message eviction
   — the display cap should bound *rendering*, not the API view; the two
   arrays must be decoupled first (`messagesForSubmit` vs what Ink mounts).
   *Shipped: (a) is unchanged and fires first when its beta is on; (b) is
   the only client action; (c) is deleted and the display cap is a render
   slice.*
4. **Replace, don't drop**: whatever is cleared leaves a one-line stub with
   the head (`stubKeepHeadChars`) so the model knows the result existed and
   can re-read on demand instead of re-discovering. *Shipped: the only
   action is the head-preserving stable stub.*
5. **The session-start `cache_read=0` on call 2** (MCP pool settling) is a
   separate fix: hold the first request until `hasPendingMcpServers` clears,
   or send the deferred pool up front (which this PR already does for
   built-ins). *Not in this round.*

## Adoption bench

`scripts/bench/ab/context-relief-ab.ts`: two claudin binaries (this branch
vs the v1.1.24 build, `19b5c673`), Sonnet 5 pinned on both, 3 reps with
alternating arm order, a throwaway /tmp copy of `src/agent/compact/` +
`src/agent/cache/`, 30 scripted turns in three phases — 10 Greps, 10 full
Reads of the largest files, 10 Edits in those same files — graded by the
marker comments that landed. `--window=140000` on both arms (native 1M
never reaches a trigger in 30 turns), `CLAUDIN_DISABLE_EXPERIMENTAL_BETAS=true`
on both so the server clear does not confound.

Run 2026-09-03, median of 3 (ranges in brackets):

| | v1.1.24 | this branch |
|---|---|---|
| cache write | 133k [115–136k] | 118k [114–164k] |
| uncached input | 185k [155–189k] | **81k** [72–94k] |
| prefix breaks / tokens rewritten | 2 / 45k | 2 / 30k |
| peak context | 105k | **87k** |
| lookups inside edit turns (Grep+Read) | 16 [9–16] | 16 [15–17] |
| edits landed | 30/30 | 29/30 |
| cost (CLI) | $2.00 [1.89–2.19] | **$1.49** [1.41–1.85] |
| wall | 249s | 172s |

Reading: the old build's estimate-driven trigger fired ~20k tokens late
(peak 105k against a 90k trigger — the 30% estimate drift the doc predicted),
so it carried a bigger prompt for the whole read phase; that is the whole
uncached-input and cost gap, and the ranges are separated. The prefix-break
count is equal by construction (both clip once past the trigger); the
branch rewrites fewer tokens per event. **Information loss is the same**:
in the edit phase both arms had already clipped the reads and both relocate
every anchor — v1.1.24 with `Grep`, the branch with `Read(outline)` — so
the Read-only `re-reads` column (8 vs 15) is a tool-choice artifact and the
all-tools `edit-turn lookups` column is the one to cite. The 29/30 is one
marker placed above a doc comment instead of directly above the export;
not relief-related. `scripts/bench/ab/context-relief-ab.json` has the raw
per-arm rows.
