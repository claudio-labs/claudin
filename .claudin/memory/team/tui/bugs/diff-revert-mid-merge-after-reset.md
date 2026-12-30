---
name: diff-revert-mid-merge-after-reset
description: "/diff `x` drops their side of a merge once the conflicted file is unstaged; open since #444"
type: project
paths:
  - "src/vcs/diff/revertHunk.ts"
---

**Symptom:** in a merge stopped on a conflict, `x` on a conflicted file that was taken out of the index with
`git reset` puts HEAD back on disk. Only our side is left, and git still says a merge is in progress.

**Where:** `indexBlocker` in `src/vcs/diff/revertHunk.ts`. It refuses by the letters `git status` gives the file, and
after the reset those are an ordinary ` M`.

**Repro:** stop a merge on a conflict in `a.txt`, run `git reset a.txt`, open `/diff`, press `x` on the hunk and then
`y`. It says the hunk was reverted, and `.git/MERGE_HEAD` is still there. Proved by a review of #444.

**Status:** open, 2026-12-30. #444 made it reachable, since `/diff` listed nothing during a merge before. It also
stopped the refusal of a conflicted file from saying "unstage it first", the advice that led straight into this.

**Why not fixed:** the user reset the file and answered `y` on a hunk that shows both sides, so it does what was asked.
Refusing every revert during a merge would also block files that have nothing to do with the conflict.
