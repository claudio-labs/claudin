---
paths:
  - "src/agent/cache/**"
---
# Prompt cache — clipping and context relief (split from cache.md §3, §4, §5)

## 3. A pinned result and the clip frontier

- **A pinned tool_result stalls the clip frontier by design.** `pinShieldsBlock`
  exempts a block from the clip paths, but `isToolResultBlockMutable` still
  counts it as mutable, so the `cache_control` marker cannot advance past it.
  Under `retain` this costs nothing (`agePruneActive` is false and the check
  short-circuits); under `aggressive` nothing past the static head is cached
  anyway. Do NOT "optimise" by making a pinned block immutable — the marker
  would then sit in front of bytes the clip paths are still entitled to rewrite
  the moment the pin expires.

## 4. Cache TTL tiers — new query sources default to the expensive 1h

- **How to apply:** a new one-shot utility querySource must be added to
  `SHORT_LIVED_QUERY_SOURCES` or it silently pays the 1h tier; anything that
  re-sends the main thread's prefix must NOT be added.
- A fork whose one answer is read and never continued also passes
  `skipCacheWrite`, or it writes a tail nobody reads: compact, side questions,
  prompt suggestions and both agent-summary forks (`summaryForkParams`, since
  2026-09-23 — the progress one runs every ~30s per background agent). Never
  on a multi-turn fork: the flag applies to every request of its loop and
  moves the marker back one message, so its second request would write the
  prompt the first sent uncached.

## 5. The `tools` array is part of the prefix — deferred tools included

- A new tool whose result is disposable (read-only, re-runnable) sets
  `clearableResult: true` on the Tool; `clear_tool_inputs` is derived from the
  pool (`clearableToolNamesFromPool`). Don't add names to the fallback
  constant `TOOLS_CLEARABLE_RESULTS` — the flag is the source of truth. The
  client-side clips keep their own list, `COMPACTABLE_TOOLS` in
  `microCompact.ts`. Reading the flag there was tried and undone (2026-12-25):
  it answers for a tool, not for a call, so a clip took the only record of a
  commit or a `gh pr create`, and Git's delta pointed at hunks that were gone.
- A tool whose INPUT carries a body the model never re-reads (a patch, a
  file's content, a sub-agent brief) sets `clearableInputFields: ['…']`;
  `applyStableInputStubs` (`stableStubState/applyInputStubs.ts`) rewrites
  those fields at the wire, byte-stable under `${id}#${field}` in the same
  first-write-wins registry. It is WIRE-ONLY — never substitute it into
  `QueryEngine.mutableMessages` (the TUI, the plan dossier and persistence
  keep the full call), and an input-only id never enters the result set,
  which stubs whatever it is given. Added 2026-09-20 after a 958k session
  whose transcript was 40% tool_use inputs no clip could reach. "Never
  re-reads" stops at the tail (2026-10-19): an input is no candidate while
  its result is among the 10 newest user messages (`KEEP_RECENT_INPUT_RESULTS`,
  `clipFrontier.ts`). With the result window of 2, a clip stubbed patches 30 s
  old and the model's next Patch sent the placeholder as its patchText. No
  window ends inside what follows the newest response of the model
  (`isAnswerOfModel`: an API error is none): each result of a batch of parallel
  calls is a user message of its own, and by the count alone a clip took
  results no request had carried yet.
- **What rides inside a tool_result goes with it.** Text the app sends behind
  a result is joined to the end of its string (`mergeUserContentBlocks`), and
  a clip keeps the head of a long result and nothing of a short one. What the
  user typed meanwhile, and what the main thread is told once and then counts
  as told (CLAUDE.md, the instructions of an MCP server), stays beside the
  result: a new attachment of that kind sets `outlivesClip` where it is
  announced. Keep those rare: a text beside every result teaches the model to
  end its turn with nothing.
- **Context relief is ONE decision, and it never drops a message.**
  `src/agent/compact/reliefPolicy.ts` (`decideRelief`, window + rss lanes)
  is the only thing that decides to clip; it runs pre-request from
  `microcompactMessages` on REAL usage (`tokenCountWithEstimation` over the
  stubbed view), and the only action is `addClippedIds` (plus
  `addClippedInputs` for the input side; both ride one clip event). Do not add a new
  post-turn pass that rewrites or evicts from the REPL's message array —
  that array seeds the next request, so every such pass was a prefix
  rewrite (`evictToMaxSize`, `evictOldStubbedMessages` and the post-turn
  byte-guard were deleted for exactly that; the display cap is a render
  slice in `REPL.tsx`). A new bound belongs as a lane in `decideRelief`, and
  a new clearable-result rule belongs in `collectClearableCandidates`.
  `docs/tech/cache/context-relief-policy.md` has the measurements and the
  cost model (`B* ≈ 60k` on a 200k window; the band grows to 15% of the
  trigger past ~400k because on 1M the fixed 60k spaced full-prefix
  rewrites one request apart; dropping content costs re-reads). An event
  must free one band (`reliefEventFloor`: `trigger − target`, never under
  4k); less, or nothing clearable at all, adds no ids and lands as `relief
  starved (~Nk short, window lane)` on the `[Cache:]` line — a session
  whose floor (stub heads + protected turns) sits above the target. The
  flat 4k floor it replaced let ~4k clips rewrite ~800k prefixes on 1M (19
  in one session, 2026-10). A starved window lane then compacts on that same
  request (`MicrocompactResult.reliefStarved` → `shouldAutoCompact`;
  `CLAUDIN_RELIEF_STARVED_COMPACT=0` turns it off) instead of waiting for
  967k. `CLAUDIN_DISABLE_RELIEF_POLICY=1` turns off the window lane only.
- **Only the thread that owns a prefix may clip it.** `microcompactMessages`
  runs relief for the main thread, `sdk` and fresh `agent:*` only
  (`ownsItsPrefix`). A fork — `agent:builtin:fork` or any `runForkedAgent`
  utility (`extract_memories`, `auto_dream`, `speculation` …) — replays the
  parent's history to read its cache, and the clipped-id registry cannot
  tell it from the parent (`currentKey()`, `pinRegistry.ts` caveat): its
  clip landed in the main thread's set unannounced and main's next request
  fell to the floor (three ~700k rewrites after `extract_memories`,
  2026-10). A new fork source is excluded by default — keep it that way.
- **A block the frontier calls mutable must be one a rewriter WILL change.**
  The marker stops before it, and everything after the marker goes out as
  uncached input on every request, with no read drop for the detector to see.
  Two image rules broke this for a week, $243 in total (2026-10-15). A clipped
  screenshot waited for a stub `stubOneBlock` never writes. Media past the
  100-item cap all counted as mutable, so 81744358 sent ~470k uncached on each
  of 230 calls. `isStubbableResult` is now the one predicate the stubber, the
  frontier, the relief candidates and the idle-gap clip share. It refuses any
  media, documents included: the cap counts media before the stubs run, so a
  stub that removed a document would make the cap drop an image for nothing.
  The idle-gap clip also skips pinned results, which `stubOneBlock` leaves as
  they are. The media strip runs before the stubs and is announced
  (`media cap (N oldest dropped)`, folded per turn); a compaction's render does
  not count as the main thread's. The `[Cache:]` line names a held marker with
  a large uncached input (`uncached tail Nk (marker held at messages.K/N: …)`),
  once per turn per tracked thread. `heldMarker` reads the marker from the
  request as rendered, so the opt-in deferral or caching off is never blamed on
  the frontier. A new rule that makes the frontier stop needs a rewriter that
  actually fires, and a case in the marker suite above.
