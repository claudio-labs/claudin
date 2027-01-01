---
name: bashfilter-collapseruns-blankstrip-footgun
description: "A run of blank lines folds to one with no (×N): a user filter's blank-strip and onEmpty depend on it"
type: feedback
---

A filter MAY set `collapseRuns: true` alongside a blank-line regex (`/^\s*$/`) in `stripLinesMatching`.

**Why:** `collapseIdenticalRuns` (stage 4 in `pipeline.ts`) used to turn a run of blank lines into a literal ` (×N)` line, which the later blank-strip (stage 7) could not match: it stayed in the result and kept `onEmpty` from firing. Since 2026-06-27 such a run folds to one blank line with no count.

**How to apply:** keep the `line.trim() !== ''` guard on the count in `collapseIdenticalRuns`. Claudin has no such filter of its own since 2027-01-01 ([[bash-filter-only-noise]]); the filters in a user's `bash-filters.json` still depend on it.
