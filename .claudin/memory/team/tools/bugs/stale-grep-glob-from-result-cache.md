---
name: stale-grep-glob-from-result-cache
description: A repeated Grep/Glob could answer from before an edit or from another tree; cache removed in #437
type: project
paths:
  - "src/tools/toolDef.ts"
  - "src/tools/GrepTool/GrepTool.ts"
---

**Symptom:** a Grep or Glob repeated word for word within 30 s could answer from before a change, and nothing
said so. Read checked the file's mtime first.

**Where:** `toolResultCache.ts` dropped an entry by the `path` of its input (`pathsFromInput`). What got past:
- a search with no `path`, a relative one or `queries`, after an Edit, Write or Patch: there was no absolute
  path to match;
- any search after a change made by the Git tool (`git checkout`), Refactor or an MCP tool:
  `invalidateCacheForWrite` knew only Edit, Write, NotebookEdit, Patch, the shells and the worktree tools;
- any search after a Bash command that failed: the error path never invalidated (read in the code, not run);
- a sub-agent with a cwd of its own (`runWithCwdOverride`) that asked what the main thread just had. The key
  held no cwd.

**Repro:** the real GrepTool and GlobTool in a `bun test` file, 2026-12-25: search, change the file, call
`invalidateCacheForWrite` as `toolExecution.ts` does, search again. Stale: the pathless, relative and `queries`
searches after an Edit, a Glob after a Write, any search after Git or Refactor, and the two trees. Fresh: an
absolute `path` after an Edit, and any search after a Bash that worked. Patch and MCP are by reading.

**Status:** fixed in #437, merged 2026-12-25 after v1.2.10. The whole cache went, with its three hooks on the
tool contract (user, 2026-12-25), and not only Grep and Glob. It had earned nothing: 0
identical repeats within 30 s in 2,974 Grep and Glob calls (105 sessions on one Mac, 12-08..25), and at most
0.16 ms on each of 41 repeated Reads. `GrepTool.rerun.test.ts` pins it.
