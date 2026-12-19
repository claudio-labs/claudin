---
paths:
  - "src/agent/tools/toolResultCache.ts"
  - "src/agent/tools/cacheInvalidation.ts"
---
# Prompt cache — the tool-result cache and the Read gate (split from cache.md §3, §5)

## 3. toolResultCache keys omit cwd — invalidate on any chdir

- **`bypassResultCache` is per-context; the key is process-global.** A tool may
  opt a single call out of the cache before the lookup (`Tool.ts`
  `wrapCallWithCache`) — Read uses it so a clip/clear stand-down stays reachable,
  since a hit short-circuits `call()` for the whole TTL and `noResultCache` can
  only suppress the store of the call that produced it, never an entry an
  EARLIER call left behind. Consequence to keep in mind: two contexts (main
  thread vs sub-agent) can disagree about the same entry, and a bypass steps
  around the entry rather than deleting it, so it goes live again the moment the
  predicate stops firing. Anything that must not survive the TTL needs
  `invalidateForPath`, not a bypass.
- **A cache HIT skips `call()`, and with it every side effect `call()` has.**
  This is not only about the bytes returned: `readDispatch.ts` writes the
  `readFileState` entry *inside* `call()`, so a replayed Read handed the model
  the full body while the read-before-edit gate still said "has not been read
  yet" — measured five times in one session, each cleared only by a second
  identical Read (a REFUSED write does not invalidate, `toolExecution.ts` runs
  `invalidateCacheForWrite` after a successful call; any Bash `invalidateAll`s).
  The window was ordinary: `readFileState` held 100 paths (500 since
  2026-10-12), the result cache 500 for 60 s, and the session touched 219.
  `bypassResultCache` cannot cover it —
  the entry it would key on is exactly the one that went missing, which is
  indistinguishable from a first read. **How to apply:** a cacheable tool whose
  `call()` writes per-context state must implement `onCacheHit`
  (`Tool.ts` → `wrapCallWithCache`) to re-seed that state on replay. Read's
  seeds only when the context has NO entry: a partial view, an outline or a
  sticky stand-down marker is state `call()` owns, and a replayed body must not
  promote it.
  - The predicate itself must answer "is something in flight", never "did this
    ever happen". Read's asks `isPinShielding`, NOT `isPinRegistered`: the wide
    one also answers true for a *spent* id, and ids stay spent while their
    message lives, so keying on it made the path skip the cache permanently
    after one stand-down cycle. A bypass predicate that can latch is a cache
    that quietly turns itself off.
- **The Read stand-down must hold TWO properties at once; every version so far
  has traded one for the other.** (1) No unbounded run of futile full bodies.
  (2) No indefinite refusal for a file readable on disk. The pin cannot deliver
  both alone: it is temporary by construction (`MAX_SHIELDED_PASSES`, the FIFO
  cap, the 8k ceiling) and `retirePinAfterUse` releases it after a single dedup
  hit, while the file is permanent — so pin-plus-re-arm oscillates at two full
  bodies every three reads when the pin cannot protect a round, four when it
  can. A permanently sticky marker fixed (1) and broke (2) harder than the
  version before it. Rules for touching it:
  - `standDownOutline` must stay ON the readFileState entry, never in a
    side-map keyed by path. Living on the entry is what makes a range switch
    and an LRU eviction clear it for free — the side-map was the actual defect
    of the old re-read breaker.
  - It must stay `isPartialView: true` and carry NO `toolUseId`. The first
    keeps Write/NotebookEdit demanding a real Read (the model has seen an
    outline, not the body) and keeps the entry out of the dedup gate; the
    second makes the blind-pointer stub unrepresentable from this state.
    `Patch` (2026-09-24) and `Edit` (2026-10-12) are not refused over it (see
    the invariant below), but their old side still needs the lines, which is
    the read this unblocks.
  - **`STICKY_REPLAY_BUDGET` is load-bearing, not belt-and-braces.** Do not
    "simplify" it away. The other exits cannot cover property (2) on their own:
    Write looks like an exit but is REFUSED while the marker stands, and a
    Patch or an Edit replaces the entry only if the model sends one; and the
    epoch exit does not fire in the regime that creates the marker, because microCompact's whole job is
    to keep the session below the autocompact threshold. Without the budget the
    model can neither read its way to a body nor edit.
  - A registered clip id is NOT evidence of a clip while the pin is shielding.
    microCompact adds candidates without consulting the pin registry and
    `stubOneBlock` then skips the pinned ones, so `getClippedIds()` over-reports;
    `clientClippingDetection` must AND it with `isPinShielding`.
  - **Read-before-edit depends on the kind of write**
    (`shared/readBeforeEditMessages.ts` header). A write that replaces the
    file — `FileWriteTool`, and `NotebookEditTool` for its cells — must reject
    `!entry || entry.isPartialView`, and `file-pipeline.ts`'s already-read
    optimization must require `!isPartialView` too. NotebookEdit and the
    attachment path each checked only presence, which the sticky marker turned
    into a blind-notebook-edit path and a suppressed `@`-mention. An entry
    seeded for an auto-injected CLAUDE.md/rule/MEMORY.md is partial when the
    text shown differs from disk: written back from that view, the file would
    lose its tail.
    **An in-place write — `Patch` since 2026-09-24, `Edit` since 2026-10-12 —
    rejects only `!entry`**: any read counts — an outline, a range, a clipped
    Read, an injected file, a file changed on disk since — because whether its
    old side applies is decided at apply time, against the file as it is then
    (`applyPatch.ts` header, scenarios S19 and S20). A file never read at all is
    written when the old side sits in it exactly once, and the result says it
    was unread. Their partial-view, coverage and stale refusals were answered
    with a Read and, most of the time, the identical write
    (tool-error-census-2026-09-20, edit-write-error-census-2026-10-12). Do not
    bring them back without a measurement that says a refusal buys something.
  - **Presence is not coverage** (2026-08-12). The gate answers "has the model
    seen this file", never "has it seen the lines it is changing": a range Read
    and a `symbol=` Read both write an entry with NO `isPartialView`
    (`FileReadTool.ts`), so eight lines of a 2,200-line file would authorize a
    Write of all of it. `needsWholeFileRead` requires a whole-file entry for a
    write that replaces the file (`FileWriteTool`). In-place writes went
    through a coverage lane of their own — Patch until 2026-09-24, Edit until
    2026-10-12, when it was deleted with the rest of Edit's gate: it also
    refused an `old_string` ending with the newline of the last line read,
    twice in a row on the identical resubmit. Killswitch
    `CLAUDIN_DISABLE_READ_COVERAGE_GATE=1`. Do NOT "simplify" this into marking
    range reads `isPartialView`: a symbol read IS a range read, and
    `makeUnfoldData` (`FileReadTool.ts`) keeps those editable on purpose — that
    is the outline → symbol → edit flow the auto-outline pivot exists to
    enable. NotebookEdit stays out: it addresses cells, not lines.
  - **An entry stands for every read of that file VERSION, not just the last
    one** (2026-08-15). `set` used to replace the entry wholesale, so walking a
    file in slices accumulated no coverage and a narrow Read landing on a full
    one destroyed what the full one proved. Over 683 sessions that was 30 of 40
    `coverage:unseen-region` refusals — hunks whose old side sat verbatim in
    lines the model had already been shown — plus 561 whole-file entries
    clobbered by a later narrower Read. `carrySeenRanges`
    (`shared/fs/fileStateCache.ts`) now carries the previous slice forward and
    `coveredSegments` merges them **by line number**, so two slices join only
    where they touch. Three things hold it together, and all three have tests:
    the list is dropped the moment `timestamp` moves (bytes from an older
    version must never authorize a write); a gap between slices stays a gap (a
    concatenation would invent adjacency and pass a hunk spanning it); and the
    LRU's `sizeCalculation` counts the carried bytes, capped at
    `SEEN_RANGES_MAX_BYTES` (64 KB) — a cap at the per-read ceiling would evict
    by SIZE and trade a coverage refusal for a `never-read` one. The
    accumulation is not per-turn: it lives exactly as long as its entry, and
    compaction clears the whole cache anyway.
  - The obligation above belongs to consumers that read presence as **"the
    model has seen these bytes"** — not to every `readFileState` caller.
    `attachments/memory.ts:94,258,469` gate on `has()` and look like the same
    bug, but are not: that module WRITES `isPartialView` itself (`:110`) to
    mean "I injected a deliberately stripped form", so re-injecting on partial
    would re-inject every turn, forever. Check what presence is being used to
    *conclude* before copying the fix.
  - **The changed-files watcher WRITES to this cache, and used to corrupt it.**
    `getChangedFiles` skips entries with an `offset`, which is often described
    as "every Read-authored entry has one" — false: an outline entry writes
    `offset: undefined` (`outlineView.ts`), so outline entries are walked. What
    it does with them is the part that mattered: it re-read the file through
    FileReadTool with **no `view`**, i.e. as a vanilla Read, which for a code
    file over ~10 KB pivots to an outline and writes `isPartialView: true`. A
    file the model had read in FULL was silently downgraded, its next write
    refused with "only been seen as an outline", and — because an `outline`
    result matches neither the `text` nor the `image` arm — the change
    notification was dropped, so the model was never told the file had moved.
    38 of the 50 partial-view refusals on an already-read path had an
    out-of-band rewrite in between. It now lives in `attachments/changedFile.ts`
    (`services.ts` cannot be imported under `bun test`), reads with
    `view: 'full'`, normalizes the entry it writes back to the whole-file shape
    so the file stays eligible next turn, and evicts on ENOENT or over-cap
    rather than leaving a stale entry to retry every turn. **How to apply:**
    anything that re-reads a file on the model's behalf must pass `view:
    'full'` — a vanilla Read there is a cache write, not a read.
  - **The watcher covers range entries too, and the pass must not touch
    recency** (2026-09-20, tool-error-census-2026-09-20.md). Two defects sat
    in the same loop. It skipped every entry with an `offset` or `limit` — and
    a plain Read stores `offset: 1` — so it only ever watched files the model
    had WRITTEN with a tool; a file only read and then changed by a `sed -i`,
    a build's in-place feature() pass, a sub-agent or a formatter was never
    refreshed, which was every "modified since read" refusal that week (30).
    And it walked `cacheKeys()` calling `get()` on each: lru-cache counts a
    `get` as a use, so each pass reversed the recency order and the file the
    model had just written became the next eviction victim past 100 distinct
    files (16 "has not been read yet" refusals on a just-written file).
    `changedFileCandidates` snapshots `entries()`; a range entry is refreshed
    WITHOUT FileReadTool — the file is read once, its own slice and every
    carried `seenRanges` are compared at their offsets line-by-trimmed-line,
    matching slices keep authorizing, the rest are dropped, and the model gets
    an `edited_text_file` diff of its own slice numbered in file lines (same
    bytes under a new mtime cost only a timestamp). A file over the cap leaves
    a `refreshFailed: 'too-large'` marker (partial, dated to the new mtime) so
    the gate can say "changed on disk, read the lines you are changing" instead
    of "has not been read yet", which sent the model to a `view='full'` that
    fails on the same cap.
  - **`dedupExempt` marks an entry whose bytes were never a Read tool_result**
    (2026-09-20): the watcher's range refresh and a refusal's served region
    both write one. FileReadTool's dedup gate (`FileReadTool.ts`, the
    `rangeMatch` arm) requires `!dedupExempt`, because its `file_unchanged`
    stub says "unchanged since your last read" and the last Read in the
    transcript shows the OLD bytes. Post-write entries need no flag — their
    `offset: undefined` already excludes them. Any new producer that writes a
    range-shaped entry from bytes the model did not receive as a Read result
    must set it.
  - **A refusal may serve the region it refuses over** (`shared/servedRegion.ts`,
    2026-09-20). When every chunk's old side sits in the current file exactly
    and uniquely, the never-read refusal of a `Patch` Update in its
    all-or-nothing mode (`CLAUDIN_PATCH_ALL_OR_NOTHING=1`) appends the lines
    (Read-numbered, ±2 context, merged, ≤200 lines) and register each block via
    `readFileState.set` with `offset`/`limit` — the same shape a Read of it
    leaves, so `carrySeenRanges` keeps the earlier slices and the IDENTICAL
    resubmit passes. Edit served its four refusals this way until 2026-10-12;
    since then the exact, unique match it would have served is simply applied
    (S20). Write's never-read, partial-view, stale and whole-file refusals
    serve the WHOLE file when it has at most 200 lines and 32 KB
    (`serveWholeFile`; the bytes are checked on the stat before any read),
    registered as a whole-file read — no `dedupExempt` needed, Read's dedup
    never matches `offset: undefined` — so the resubmit passes if it still
    applies; the stale refusal asks for a merge instead, since the same Write
    would erase the change it shows (2026-10-12). Never served: an ambiguous or absent old
    side, `Delete File`, a file too large to re-read, and a `standDownOutline`
    marker (its replay budget must not be reopened).
  - **A partial view is never carried as a seen slice** (2026-09-20).
    `carrySeenRanges` took any predecessor with the same mtime, including an
    outline entry whose `content` is the raw source with no offset — carried
    at offset 1 it covered the whole file, and outline → Read(range) → write
    anywhere passed. `prev.isPartialView` now returns "carry nothing".
    Scenario S15 in `src/__tests__/readGateScenarios.test.ts` pins it, and
    S1–S16 pin the rest of this bullet group end to end. Where a scenario is
    about coverage, a partial view or a stale entry, it observes through Write
    (S1, S3, S4, S5, S9, S11, S12, S15, S16), since `Patch` and `Edit` no
    longer look past presence; S6–S8 assert the watcher's refresh on the entry
    itself.

## 5. The `tools` array is part of the prefix — deferred tools included

- A new tool whose result is disposable (read-only, re-runnable) sets
  `clearableResult: true` on the Tool; `clear_tool_inputs` is derived from the
  pool (`clearableToolNamesFromPool`). Don't add names to the fallback
  constant `TOOLS_CLEARABLE_RESULTS` — the flag is the source of truth.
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
  old and the model's next Patch sent the placeholder as its patchText.
