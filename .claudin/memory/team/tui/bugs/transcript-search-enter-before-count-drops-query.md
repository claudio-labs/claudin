---
name: transcript-search-enter-before-count-drops-query
description: ctrl+o transcript `/` search — Enter before the match count arrives drops the query; open. The 0-count-over-visible-matches cause is fixed
type: project
paths:
  - src/agent/repl/ui/REPLTranscriptView.tsx
  - src/agent/repl/ui/TranscriptSearchBar.tsx
---

**Symptom:** in the fullscreen ctrl+o transcript, `/` + a query + Enter can close the bar with no badge and no `n/N to navigate`, as if nothing was searched. The query is gone.

**Where:** `onClose` in `REPLTranscriptView.tsx` (~:169-183) keeps the query only when `searchCount > 0` (the "0-match guard"). The count reaches it through an async chain: `TranscriptSearchBar` waits for `warmSearchIndex` to resolve, then its `[query, warmDone]` effect calls `setSearchQuery`, which sets the count. An Enter that lands before that chain finishes reads a count of 0, so the query is treated as junk.

**Repro:** add a 200 ms `await sleep()` at the top of `warmSearchIndex` (`src/terminal/VirtualMessageList.tsx`) and run `REPL.fullscreen.cover.test.tsx -t 'searches, n and N'` without its "matches counted" wait. That reproduced the CI frame exactly on 2026-12-16. In real use: a long transcript (a slow index) and a fast typist.

**Second symptom, FIXED 2026-12-17 (976828de, PR #411):** under load the bar could read `/needle … no matches` with "needle" on screen. This is what failed CI. The transcript renders REPL's `useDeferredValue(messages)` (`REPL.tsx:930`, sliced at `:2097`), and a busy process keeps interrupting the deferred render. A probe logged `messages=5 deferred=0` through the bar's mount and first keystroke. The bar searched only when the query changed, so the count stayed at 0 once the messages landed. It now takes `messageCount` and searches again when it changes. Pinned in `TranscriptSearchBar.test.tsx`.

**Status:** the Enter-before-count race is open in the product as of 2026-12-17. The cover test avoids it: it waits for the bar to show `/needle … N/M` before pressing Enter.

**Why not fixed:** found while unblocking PR #411's CI. A fix would make Enter commit once the count lands, or recount on close, instead of reading a count that is still 0.
