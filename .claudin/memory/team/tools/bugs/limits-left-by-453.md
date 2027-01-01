---
name: limits-left-by-453
description: "Left open by #453: partial patch counted whole, `then` that never started, CPU of huge turns"
type: project
paths:
  - "src/agent/tools/collapseReadSearch/lanes.ts"
  - "src/agent/tools/quietFailure.ts"
  - "src/tools/shared/editThen/editThen.ts"
  - "src/tools/shared/editThen/ThenRuns.tsx"
---

**Symptom:** five limits of the collapsed line that the reviews of #453 found and that stayed ([[collapse-standard]] has
the rules of that line).
1. After a patch that landed in part, the finished line counts every file the patch named: `Updated 2 files · 1 failed`
   when one was written. `main` counted them that way before the PR too.
2. A `then` command that could not even start reads `did not finish` in the detail, with no reason, and the line does not
   count it as a failure.
3. While the `then` of an edit runs, the line says `Editing …` and not which command runs.
4. In a session saved before #453, a call the user interrupted while it ran can count as `failed` when it is drawn again.
   So can a refusal from before 2026-10-21.
5. A turn of 1,000 to 1,200 calls with no text between them, one in ten failing, took 10 to 28% more CPU than on `main`.
   Up to about 400 calls the gap is small, and without failures there is none.

**Where:** 1: `add` of `writeLane` (`lanes.ts`) records the files the input names before the result says which landed. The
open group is right, because `fileWrittenBy` reads the result. 2: `runWithBash` (`editThen.ts`) gives `exitCode: null` to
any error that is no `ShellError`, the same value as for a command interrupted or sent to the background, and
`quietFailure.ts` and `ThenRuns.tsx` cannot tell them apart. 3: an edit reports no progress. 4: the result message has no
`interrupted` and no permission record. 5: not found; one big group takes the place of many small ones.

**Repro:** 1: a Patch of two files where the lines of the second are not in it. 2: an edit with a `then` after the current
and the original working directory are both gone.

**Status:** open, 2026-12-31, listed in the text of #453 (merged 2027-01-01).

**Why not fixed:** 1 was there before. 2 is rare. 3 was offered to the user, with no answer. 4 has nothing to read it from.
5 was measured on the built app before the review fixes, on a busy machine, and not again. Drawn under `bun test`, 600
such calls cost less than on `main` (about 4 s of CPU against 7 to 8), so only the built app shows it.
