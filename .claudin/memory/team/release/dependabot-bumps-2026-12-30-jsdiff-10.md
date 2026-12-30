---
name: dependabot-bumps-2026-12-30-jsdiff-10
description: "#443 (jsdiff 9 to 10) audited 12-30: no code change, same hunks, big rewrites stop freezing"
type: project
---

#443 takes `diff` (jsdiff) from 9.0.0 to 10.0.1, a major. It needed no code change and was merged on 2026-12-30. #441 and
#442, merged the same day, did need fixes: [[dependabot-bumps-2026-12-30-axios-override]].

**Why:**
- **Its green CI was not about today's main.** It ran on 12-28 over v1.2.11, before #444 changed much of the diff code.
  Merged onto `b6bffba5` in a scratch clone, typecheck, build and `verify:privacy` pass, and the full suite (1,749
  files, on a Mac) shows no failure of its own.
- **Same output.** 7,624 file changes from the last 300 commits and 31,500 random inputs, with the options our call
  sites pass, came out equal in 9 and 10.
- **What it buys.** jsdiff 10 sets aside the lines only one side has before it compares. Re-indenting a 10,000-line
  file used to block for 5 s and come back as an empty patch (`DIFF_TIMEOUT_MS`); now it takes under 10 ms. With the
  diff open in the IDE, accepting such a rewrite was reported as a reject, because `computeEditsFromContents` read the
  empty patch as no edits.
- **With a `comparator` that step is off**, so `src/shared/fs/lineEndings.ts` gains only about 4x. The times in the
  comment over `MAX_DIFF_EDIT_LENGTH` there are jsdiff 9's.
- Most of the changelog is about `applyPatch`, `parsePatch` and `diffJson`, which nothing here calls.

**How to apply:**
- Eight files call jsdiff at run time. The other 35 that import it take only the type `StructuredPatchHunk`.
- For the next major of a pure library: import both versions by path, run them with our own options over the old and
  new blobs of `git log`, and compare by value. `JSON.stringify` alone also reports a change in key order.
- Found on the way and left open: [[edit-approval-diff-differs-from-write]], [[word-diff-freezes-on-minified-lines]].

Previous round: [[dependabot-bumps-2026-12-22-audited]].
