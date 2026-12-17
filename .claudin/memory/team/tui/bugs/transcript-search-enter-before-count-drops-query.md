---
name: transcript-search-enter-before-count-drops-query
description: ctrl+o transcript `/` search — Enter before the count drops the query, and under load the count can stay 0 with the match on screen; open
type: project
paths:
  - src/agent/repl/ui/REPLTranscriptView.tsx
  - src/agent/repl/ui/TranscriptSearchBar.tsx
---

**Symptom:** in the fullscreen ctrl+o transcript, `/` + a query + Enter can close the bar with no badge and no `n/N to navigate`, as if nothing was searched. The query is gone.

**Where:** `onClose` in `REPLTranscriptView.tsx` (~:169-183) keeps the query only when `searchCount > 0` (the "0-match guard"). The count reaches it through an async chain: `TranscriptSearchBar` waits for `warmSearchIndex` to resolve, then its `[query, warmDone]` effect calls `setSearchQuery`, which sets the count. An Enter that lands before that chain finishes reads a count of 0, so the query is treated as junk.

**Repro:** add a 200 ms `await sleep()` at the top of `warmSearchIndex` (`src/terminal/VirtualMessageList.tsx`) and run `REPL.fullscreen.cover.test.tsx -t 'searches, n and N'` without its "matches counted" wait. That reproduced the CI frame exactly on 2026-12-16. In real use: a long transcript (a slow index) and a fast typist.

**Second symptom, cause unknown:** under full-suite load the bar itself can read `/needle … no matches` while "needle" is on screen in both the prompt and the answer, so the engine count really is 0, not late. Seen in 2 of 10 local `test:parallel` runs on 2026-12-16 (3- and 8-worker splits), never with the worker's slice run alone. The earlier CI failure probably had this cause too: the 200 ms delay reproduced its frame by the Enter-before-count route, which is not proof that it was the cause. Suspects not checked yet: `jumpState.current.messages` stale at search time, or a search-text cache entry stored before the message held its text (`renderableSearchText` assumes messages never change after they are cached).

**Status:** open in the product as of 2026-12-16. PR #411 changed only the test, which now waits for the bar to show `/needle … N/M` before pressing Enter. That removes the Enter race from the test. It does not fix the second symptom: the test now fails with "Timed out waiting for the matches counted" instead of a missing badge.

**Why not fixed:** found while unblocking PR #411's CI, a test-only scope. A fix would make Enter commit once the count lands (or recount on close) instead of reading a count that is still 0.
