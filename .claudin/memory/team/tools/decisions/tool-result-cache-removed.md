---
name: tool-result-cache-removed
description: Read, Grep, Glob and LSP run every time; their short result cache went in #437, saved nothing
type: project
scope: tools (toolDef), agent/tools
impact: structural
paths:
  - "src/tools/toolDef.ts"
  - "src/tools/GrepTool/GrepTool.ts"
---

**Decision:** (user, 2026-12-25; #437, after v1.2.10) no tool result is cached. `toolResultCache.ts`,
`cacheInvalidation.ts`, the wrapper in `buildTool`, its three hooks on the tool contract and
`CLAUDIN_DISABLE_TOOL_RESULT_CACHE` are gone.

**Why:** it could answer with an old result, and it saved nothing.
- A search repeated word for word within 30 s could answer from before a change, and nothing said so. An entry was
  dropped by the `path` of its input. That missed a search with no `path`, a relative one or `queries` after an edit,
  any search after the Git tool or Refactor changed files, and a sub-agent with a cwd of its own that asked what the
  main thread just had. Read checked the file's mtime first.
- One Mac's 105 sessions (12-08..25) held 0 identical repeats within 30 s in 2,974 Grep and Glob calls, and at most
  0.16 ms to gain on each of 41 repeated Reads.

**What changes for a teammate:** `call()` runs every time, in tests and benches too. A build from before #437 in one arm
of a bench still needs the variable ([[token-bench-measurement-traps]]). Before caching a search again, show the repeats
in the transcripts first.

**Rejected:** dropping it for Grep, Glob and LSP alone.

**Evidence:** #437; `GrepTool.rerun.test.ts` pins it. The stale answers were reproduced on 2026-12-25 with the real
GrepTool and GlobTool: search, change the file, search again.
