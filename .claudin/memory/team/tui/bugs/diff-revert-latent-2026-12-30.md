---
name: diff-revert-latent-2026-12-30
description: "/diff `x`: refuses hunks with a blank line under diff.suppressBlankEmpty; CRLF files come back LF"
type: project
paths:
  - "src/vcs/diff/revertHunk.ts"
---

**Symptom:** two things `x` (revert a hunk) in `/diff` still gets wrong, on `main` (v1.2.11) as well.
1. Under `diff.suppressBlankEmpty=true` it refuses a hunk with an empty line in it and says "the file changed since
   the diff was taken". Nothing had changed. Nothing is written either.
2. Under `core.autocrlf=input`, or `eol=lf` in the attributes, a file with CRLF line ends on disk has LF ones after the
   revert, all over and not only in the hunk. The text is right.

**Where:** `src/vcs/diff/revertHunk.ts`. For 1, probably `HUNK_LINE_RE`, which takes no empty line, so the hunk ends at
the first one (inferred from the code). For 2, `git apply` writes the file through git's own line-end conversion.

**Repro:** 1: `git config diff.suppressBlankEmpty true`, change a line next to an empty one, then `x` and `y`. 2: `git
config core.autocrlf input`, commit a file, give it CRLF line ends and one changed line, then `x` and `y`. Both came
out of 1,650 random repos run through `revertHunk` on Node and compared with git: 17 of the first, 27 of the second, and
no wrong text in any.

**Status:** open, 2026-12-30. Both are listed in the text of #444.

**Why not fixed:** 1 fails safe, under a setting few people have, and needs the parser to count lines by the hunk header.
2 is what git does whenever it writes a file under those settings.

Related: [[diff-revert-mid-merge-after-reset]]
