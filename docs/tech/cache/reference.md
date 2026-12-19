# Prompt cache — measurements and history (moved out of .claudin/rules/cache.md)

What the rule keeps is the instruction; this is the evidence behind it, kept for the next person who doubts one. Section headings are the rule's own, so a pointer there finds its text here.

## 1. The cross-cutting invariant (never break this)

- The billing header (system block 0) is not cached by the API — a request
  with another fingerprint read the whole prefix back (2026-10-01) — so the
  detector and the wire suite leave it out. A string `content` and its one text
  block are the same prompt (count_tokens); comparisons use
  `canonicalWireMessage`.

## 2. The message marker goes on the last message; deferring it is opt-in

- **Why the default is 0:** the deferral rested on "the API discards writes
  under ~1024 tokens", and its only evidence was `cache-ab-bench.ts` (§6). The
  graded session bench (`scripts/bench/ab/session-cache-ab.ts`, 2026-09-23, N=3
  per arm) found the tail billed as uncached input on every turn and then
  written anyway, while Claude Code's 555–774-token writes were read back.
  0 against 2048: Opus 5.5 $1.80 vs $1.88 (−4%) and Sonnet 5 $1.83 vs $2.17
  (−15%), both with non-overlapping ranges; Opus 5.5 at 5m TTL $1.40 vs $1.67
  (−17%, overlapping). Uncached input went to ~0 in all three and cache writes
  moved by at most 3%. Re-measure there before bringing deferral back.

## 5. The `tools` array is part of the prefix — deferred tools included

- The detector ALSO hashes every rendered message per request
  (`recordRenderedMessages`, called right after `addCacheBreakpoints` in
  `streaming.ts`): the first index whose hash differs inside the previous
  request's length is named in the reason (`messages mutated at 17/230
  (user: tool_result) — client-side prefix rewrite`) and that message's
  before/after lands in a `cache-break-*.diff` under `getClaudeTempDir()`.
  Before 2026-09-09 only `system` + `tools` were hashed, so a byte mutated
  in history read as "prompt unchanged" — two 180k/250k rewrites in one
  session went by under a `[Cache: 27.5m read • hit 96%]` line. The reason
  now also reaches that line (`cache break: …`, via `recordCacheBreak` in
  `cacheStatsTracker.ts`), which `useOnQuery` persists to the transcript —
  so a rewrite is attributable after the fact without `--debug`. Headless
  `-p` has no `[Cache:]` line; `scripts/bench/ab/cache-break-attribution-probe.ts`
  checks the debug log + diff file instead, and the REPL line is the live gate.
  It has to see each request ONCE: until 2026-10-01 `streaming.ts` rendered
  every request twice (a second `paramsFromContext` for a debug line), the
  second render compared the request with itself and erased the mutation, and
  no live `messages mutated` line ever existed. A re-render with the same
  hashes (a retry) keeps the verdict.
- When the server says `messages changed` and every client hash matched, the
  detector cannot say why. `CLAUDIN_CACHE_BREAK_DUMP=1` (or `=<dir>`) keeps the
  last two wire bodies per tracked key and writes both, gzipped, on every
  detected break (`cache-break-dumps/index.jsonl` in the Claude temp dir) —
  diff them, or replay them through `scripts/bench/ab/wire-proxy.ts`.
  The response also names the thinking the server dropped
  (`message_start.message.input_transformations`, `readThinkingDrops`); the
  line says `server dropped N thinking blocks from messages.K`, and the bytes
  that changed sit just before message K — only new drops are named, since the
  server drops them again on every later request.
- A mutation the detector names says what happened when the shape is known:
  in the first changed tool_result, `full→stub`, `stub→full` (a process that
  lost its clipped set) or `media removed`; or one block that appeared or
  disappeared with the rest unchanged (`text block removed`).
- `CLAUDIN_DISABLE_EXPERIMENTAL_BETAS=1` (the default) silently turns off
  the retain profile's server-side `clear_tool_uses`. Since 2026-09-22 the
  `context-management` header still goes out on the real first-party
  endpoint, but its body is only `clear_thinking` with `keep: "all"`, which
  clears nothing. `getAPIContextManagement`'s `serverEdits` is the switch's
  inverse. Check the env before attributing a context drop to the server;
  `docs/tech/cache/context-relief-policy.md` has the full map of the client
  mechanisms that fire instead.

## 6. Running cache perf experiments

- **`scripts/bench/ab/cache-ab-bench.ts` is unreliable for head-to-head
  numbers**: `extractTimeline` rows are cumulative not delta, run-to-run
  variance is ~5×, and the `claude` binary exits 1 under the harness. The
  deferred-marker default rested on it for three months (§2). Long sessions
  with pauses are exercised by neither bench.

## 7. A resumed process must re-send the same prefix — the transcript is part of it

- Still not byte-stable: `currentDate`, memoized per process, changes across
  days (only a resume after midnight inside the TTL pays). Known, not fixed.
  (Streaming tool execution, which could write a result before a later
  `tool_use` block of the same response, was removed with its off gate.)
- Guards: `src/sessions/resumePrefixDeterminism.test.ts` (render, transcript
  round trip with parents linked as `insertMessageChain` writes them, render
  again, byte-compared — hook output, plan_mode and @-mentions included) and
  `src/sessions/resume/chain.test.ts` (write order, hook runs). End to end at
  zero API cost: `bun scripts/bench/ab/resume-wire-probe.ts` (`--bin=claude` is
  the reference; `--settings=<file>` adds hooks, `--env=NAME=VALUE` a variant)
  — one round of four parallel Reads. For a longer session, diff the sessions
  a `session-cache-ab.ts` run recorded:
  `RESUME_DIFF_RUN=<run dir> bun test scripts/bench/ab/resume-transcript-diff.test.ts`.

