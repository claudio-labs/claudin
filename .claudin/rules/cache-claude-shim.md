---
paths:
  - "src/providers/shims/claude/**"
---
# Prompt cache — markers, TTL and tools in the Claude renderer (split from cache.md §2, §4, §5)
## 2. The message marker goes on the last message; deferring it is opt-in

`src/providers/shims/claude/paramBuilders.ts::addCacheBreakpoints` puts the
single message-level `cache_control` marker on `messages[length-1]`, capped at
the clip frontier (§1) — where Claude Code puts it.
`CLAUDIN_DEFER_CACHE_MARKER=<N>` opts back into the deferred placement: walk
backward summing `roughTokenCountEstimationForMessage` and place the marker at
the earliest index whose suffix reaches N tokens. That was the default (2048)
from 2026-06-07 to 2026-09-23.

- **With deferral on, DO NOT "simplify" the `Math.max(i, 0)` head-anchor
  fallback.** Pinning to `messages[0]` when the loop exhausts is intentional;
  an "elegant" fallback to `baseMarkerIndex` (length-1) regressed the old bench
  from r:w 10.48 → 0.78. The comment in `paramBuilders.ts` records it.
- `skipCacheWrite` bypasses the defer logic (preserved). Tests memoize the
  threshold: call `_resetDeferCacheMarkerForTesting()` after flipping the env
  (`src/providers/shims/claude/addCacheBreakpoints.test.ts`).
- **The message marker is not alone: a LAGGING marker rides with it**
  (`src/providers/shims/claude/lagCacheMarker.ts`, on by default,
  `CLAUDIN_DISABLE_LAG_CACHE_MARKER=1` off). The API resolves a breakpoint by
  checking at most **20 positions** behind it (a run of consecutive `tool_use`
  blocks is one position, a `tool_result` run likewise); past that, checking
  resumes at the next explicit breakpoint — the system prompt — and the whole
  history is billed as a write again. A deferred marker that lingers through a
  run of tiny tool calls and then jumps to the end (a pasted screenshot, a Read
  that drags a rule file in) lands further than 20 positions from the last
  write. Session ab1e69e8 (2026-09-13, under the old 2048 default) paid seven
  of those: 3.06M of its 3.80M
  cache-write tokens, every one labeled "likely server-side (prompt unchanged)"
  — which was true. The lag marker sits on the message that carried the
  PREVIOUS request's marker (found by `uuid`, so prepends, stubs and compaction
  need no reset hook; a retry keeps the same tail uuid and does not rotate), so
  the lookback resumes there. It is free — breakpoints on cached bytes cost
  nothing. With the marker on the last message it is usually redundant; it
  still covers the opt-in deferral and a single request that appends 20+
  positions. Budget: system emits ≤2, messages 2 = the API's 4. Never add a
  third message marker. The break detector now names
  the case (`marker advanced N positions past the last write (lookback window
  is 20) — client-side placement`, or `… with the lag marker placed —
  server-side miss`). Probe: `scripts/bench/ab/lookback-miss-probe.ts` (arm A
  reproduces the collapse, arm B keeps the prefix, 3/3 each on Sonnet 5; both
  arms pin `CLAUDIN_DEFER_CACHE_MARKER=2048`, the only placement that misses);
  census over real transcripts: `scripts/bench/tokens/lookback-miss-census.ts`.

## 4. Cache TTL tiers — new query sources default to the expensive 1h

`should1hCacheTTL`/`cacheControl.ts`:
- `agent:*` → 5m (1.25x write) EXCEPT `agent:builtin:fork` (shares the main
  thread's 1h prefix); `SHORT_LIVED_QUERY_SOURCES` (web_search_tool,
  agent_summary, away_summary, hook_prompt, …) → 5m.
- Main-thread / compact / session_memory / speculation / auto_mode → keep 1h
  (they fork the main thread's prefix). `auto_mode` was tried at 5m and REVERTED
  (its classifier caches a session-growing, per-tool-call prefix — a mini main
  thread; >5min pauses would force full rewrites).
## 5. The `tools` array is part of the prefix — deferred tools included

`streaming.ts` sends **every** deferred tool on every request with
`defer_loading: true`. Do not reintroduce a "send only the discovered deferred
tools" filter: adding a deferred tool to the array after a ToolSearch was
measured to grow the cached system+tools block (+93 tokens for two tools) and
rewrite the entire history (50–134k tokens per discovery in real sessions).
The legacy filter lives behind `CLAUDIN_DEFERRED_TOOLS_DISCOVERED_ONLY=1`.
Regression probe: `scripts/bench/ab/tool-search-cache-probe.ts` (exit 1 if the
call after ToolSearch reads fewer cached tokens than the call before it).

