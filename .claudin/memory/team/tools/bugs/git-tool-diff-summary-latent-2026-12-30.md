---
name: git-tool-diff-summary-latent-2026-12-30
description: "Git tool: a shortened diff leaves out a file in conflict and miscounts lines that start with `--`"
type: project
paths:
  - "src/tools/GitTool/parsers/diff.ts"
---

**Symptom:** when the Git tool shortens a `git diff`, the model gets a wrong summary in three cases.
1. In a merge, a file in conflict is not in it at all: neither its name nor its lines.
2. A removed line that starts with `--`, as an SQL comment does, is not counted. A file with only such lines shows
   `+0/-0`. An added line that starts with `++` has the same problem.
3. In `git format-patch` output (`git format-patch --stdout`, `gh pr diff --patch`) the last file has one removed line
   too many: the `-- ` above git's version at the end is counted. jsdiff fixed the same mistake in 10.0.0 (its #729).

**Where:** `src/tools/GitTool/parsers/diff.ts`. For 1, `FILE_SPLIT_RE` splits on `diff --git `, and git writes a file
in conflict under `diff --cc `. For 2, `summarizeSection` skips every line that starts with `---` or `+++` as a file
header, also inside a hunk, where `--- drop a` is the removed line `-- drop a`.

**Repro:** `renderDiff` on a diff over 6,000 characters whose first section is `diff --cc both.txt`: the summary does
not name `both.txt`. `summarizeDiffFiles` on a hunk with the line `--- drop a` returns 0 added and 0 removed. Both seen
on 2026-12-30, on `main` (v1.2.11) and on #444.
For 3, `git format-patch -1 --stdout da38d2be` gives +62/-59 for `rowLines.ts`, where `--numstat` says 62 and 58.

**Status:** open, 2026-12-30.

**Why not fixed:** found by a review of #444, which is about `/diff` and `/explorer`. The `/diff` panel has neither:
it takes its counts from `git diff --numstat` and lists a file in conflict.
