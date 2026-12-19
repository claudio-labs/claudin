---
name: read-ranges-grep-queries
description: Read file_paths entries take their own ranges, Grep takes queries — ON 2026-12-19, adoption unmeasured
type: project
scope: tools/FileReadTool + tools/GrepTool
impact: functional
paths:
  - "src/tools/FileReadTool/readMulti.ts"
  - "src/tools/FileReadTool/batchRead.ts"
  - "src/tools/GrepTool/grepQueries.ts"
---

**Decision:** two schema additions, on by default (branch `perf/census-12-18-cache-context-tools`):
- **Read:** a `file_paths` entry may end in its own range — `/repo/a.ts:120-180`, or `:120` from
  that line on — and a file may be named again for another range. offset, limit and symbol apply
  to the entries without one. An entry whose literal path exists is that file, never a range. Only
  the parameter text changes; the type stays `string[]`. Killswitch `CLAUDIN_READ_RANGES=0` (off
  under the parked `CLAUDIN_READ_GLOBS`).
- **Grep:** `queries`, 2-20 `{pattern, path?, glob?}` sharing the 20,000 chars one Grep returns;
  the queries past it come back named, to run in another call. Every other parameter applies to
  each, each comes back under its own header, and each is its own hook unit: a hook may change one
  query's pattern, path or glob, and a change one search of several cannot carry is refused.
  `pattern` became optional, validateInput says "pattern or queries". Killswitch
  `CLAUDIN_GREP_QUERIES=0` restores the one-pattern schema byte for byte (pinned against main's).

**Why:** the 12-13..18 census: 51% | 54% of Bash greps joined two or more, and 511 | 367 were
several (pattern, path) pairs one Grep could not take; 163 | 83 Bash reads took per-file ranges a
batch with one offset/limit could not, and 389 | 389 Reads ran as parallel groups. The user chose
both over "no new schema" knowing the trade (2026-12-19). The cap went from 8 to 20 when the user
asked why not more: the shared budget, not the count, is what bounds the result.

**What changes for a teammate:**
- Moving those calls from Bash is 1:1 in calls, not fewer requests: the gain is leaving Bash's cap
  and filter, and a result per search. A parallel group folded into one call saves tool calls
  inside one request, not API requests.
- A Read range is a ranged Read for every gate: permission and validation see the bare path, the
  resume rebuild restores it as a slice, and a hook change to a ranged unit is refused (a batch
  cannot fold a range back into a path list).
- Adoption is unmeasured: an earlier prompt push to move Bash greps got 0 of 17
  ([[tool-result-nudges-benched-zero-adoption]]). The next census counts `queries` and ranged
  entries; if both stay near zero, the schema bytes are the cost to weigh against removing them.

**Rejected:** object entries for Read ranges (a union inside the array item, and Gemini, Mistral
and Ollama acceptance of such shapes was never verified live — [[batch-read-default-on]]); a Grep
`exclude_pattern` for content-level `-v` (79 | 127 uses, offered and not chosen).

**Evidence:** `src/tools/FileReadTool/batch.test.ts` ("an entry with its own line range"),
`src/tools/GrepTool/GrepTool.queries.test.ts`, `scripts/migrations/probes/census1218Tools.json`.
