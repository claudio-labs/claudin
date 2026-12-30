---
name: gitdiff-mnemonic-prefix-parse
description: git output that feeds parseGitDiff takes PATCH_FORMAT, or the user's git config breaks /diff
type: project
---

`parseGitDiff` (src/vcs/git/gitDiff.ts) extracts the file path from the `diff --git <src> <dst>` header. Users with `diff.mnemonicPrefix=true` in their git config get `c/path w/path` (commit/working), not the default `a/path b/path`; `diff.noprefix=true` drops prefixes entirely.

**Why:** the original header regex `^a\/(.+?) b\/(.+)$` returned null for `c/…w/…`, so EVERY tracked file produced zero hunks → `gitDiffResultToFiles` flagged all of them `isLargeFile` (its rule is `!fileHunks`) and the `/diff` reviewer showed "Large file" for every modified file. Reported 2026-06-18 from a live `claudindev` session.

**How to apply:** pass `PATCH_FORMAT` (`gitDiff.ts`) to any new git command whose output goes to `parseGitDiff`. Since #444 (2026-12-30) it is one list, shared by the working tree, a commit, a stash and the revert: `a/` and `b/` prefixes, three lines of context, no colour, no external diff, no textconv, short submodules. The parser also takes any one-letter prefix, as a safety net. `gitDiff.test.ts` covers both. The separate parser of the transcript's own diffs, which this note once listed as not audited, is gone.
