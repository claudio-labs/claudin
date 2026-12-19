---
name: clip-frontier-stalls-on-image-blocks
description: "Fixed 2026-10-15: media blocks held the cache marker back; the \"mutated at 14\" shape fixed 2026-12-19 (settle as array)"
type: project
verified: 2026-12-19
paths:
  - "src/agent/compact/stableStubState/clipFrontier.ts"
  - "src/agent/compact/stableStubState/clipStubText.ts"
  - "src/agent/compact/microCompact.ts"
  - "src/providers/shims/claude/renderMessages.ts"
  - "src/agent/repl/queryMessages.ts"
---

**Symptom:** `input_tokens` jumped from ~2 to tens or hundreds of thousands and
`cache_read` froze for the rest of the session. There was no break line, only
`hit 17%`. It billed the tail uncached on every request ($243/wk, 81744358 $221 of $271). The rule that guards this now lives in `.claudin/rules/cache.md`
§5 ("A block the frontier calls mutable must be one a rewriter WILL change"),
and the design-doc history is in `docs/tech/cache/clip-frontier-breakpoint.md`.

**Where:** Two causes:
- **Clipped screenshot.** The idle-gap clip put a screenshot's id in the clipped
  set. `stubOneBlock` never stubs an image. The frontier still waited for the
  stub: 72c401aa sat 2h at a frozen read, and 9a7b84f4 did the same.
- **Media cap.** Past 100 media items, every media block counted as mutable.
  81744358 (playwright, Sonnet 5.5) sent ~470k uncached on each of 230 calls
  after its 101st image.

**Repro:** none recorded.

**Status:** Fix (fix/cache-image-frontier, 2026-10-15), with a second round after three reviews:
- **One predicate.** `isStubbableResult` now decides for the stubber, the
  frontier, the relief candidates and the idle-gap clip. It refuses images and
  documents alike. The idle-gap clip also skips pinned results.
- **Media strip.**
  - It runs before the stubs and is announced as `media cap (N oldest dropped)`,
    folded once per turn.
  - It is not batched, by the user's choice: each new image past the cap
    rewrites from the oldest image on, as Claude Code does. On 81744358 that
    costs ~$100, against ~$26 for batches of 10.
  - A compaction's render does not reset the count.
- **The `[Cache:]` line.**
  - It names `uncached tail Nk (marker held at …)` once per turn per thread,
    read from the marker actually placed (`heldMarker`).
  - It gives the kind of a mutation: `full→stub`, `stub→full`, `media removed`,
    or `<type> block added/removed`.
- **Census.** `lookback-miss-census.ts` has an uncached-tail section. A cache census reads
  `input_tokens` beside the read/write drops: before 10-15 no detector did, which is how this ran
  a week unseen. The next window (10-16..19) billed $0.03 of uncached input, down from $234
  ([[tool-cache-permission-census-2026-10-19]]).
- **`clip-state`.** The transcript entry is written on every clip and every
  reset (rewind) in the REPL, `-p` and the SDK. The metadata re-append stamps it
  for branches and forks. All four resume paths restore it.
- **Guards.**
  - `imageFrontier.invariant.test.ts`, a required test:floor suite.
  - `scripts/migrations/probes/imageFrontier20261015.json`.
  - A source scan that pairs every `restoreCostStateForResume` with
    `restoreClippedState`.
- **Live check** (Sonnet 5.5, 110 PNGs read 10 per request, then NOTES.md): the
  release sent 12.8k and 35.2k uncached on the two requests after the cap; the
  branch sent 2 on every request. One announced strip rewrite of 15.4k, and no
  strict-mode violations.

**The "mutated at 14" shape — fixed 2026-12-19** (branch `perf/census-12-18-cache-context-tools`, commit 8377afae):
- **Mechanism, reproduced.** A tool_result whose content is an ARRAY (an MCP result) keeps the
  reminders folded behind it as sibling blocks: `normalize.ts` smooshes text only into a STRING
  result. The clip stubs after the fold (`renderMessages.ts`), so the clip turn sent
  `[tool_result(stub) | text | text]`. `settleTurnMessages` then wrote the stub string back into
  the REPL array; the next turn folded the reminders INTO that string, the result no longer read
  as a stub, and the recorded stub replaced it — the reminders vanished and the message 55 back
  re-wrote 437,222 tokens (Mac 71b4a902, 12-16). One reminder gives `text block removed`, the
  81744358 line; that session's bytes were not re-checked.
- **What 10-15 had established on 81744358 (0.46M):** not a lost clip set — every restart came
  after an idle gap over 60 min, so the idle-gap clip re-clipped at turn 1 — but a `nested_memory`
  rule (187 tokens) folded into message 14 that vanished on the first request of the SECOND turn
  after a resume, which is the shape above.
- **Fix.** `keepArrayResults` (`queryMessages.ts`): a result that was an array settles as an array.
- **Guards.** `src/agent/repl/queryMessages.test.ts`; `scripts/bench/ab/prefix-replay.test.ts`
  replays the real records (`A5_REPLAY=<71b4a902….jsonl>`: red on main, green after);
  `scripts/migrations/probes/census1218Cache.json`. The detector now names a change of block
  count (`3 blocks → 1 block`) instead of nothing.
