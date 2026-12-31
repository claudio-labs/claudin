---
name: word-diff-freezes-on-minified-lines
description: "A changed minified line freezes /diff and Edit diffs: the word diff has no limit; open 12-30"
type: project
paths:
  - "src/native-ts/color-diff/index.ts"
  - "src/vcs/diff/structured/Fallback.tsx"
---

**Symptom:** the diff of a file that is one very long line, such as a rebuilt `app.min.js`, blocks the app while it is
drawn, in `/diff` and in the diff of an Edit.

**Where:** `wordDiffStrings` in `src/native-ts/color-diff/index.ts` compares the words of the two lines with jsdiff's
`diffArrays` and sets no limit. `gitDiff.ts` lets a file through up to 1 MB. `Fallback.tsx` makes the same kind of call.

**Repro:** jsdiff's own minified bundle (`diff.min.js` in its npm package), 9.0.0 against 10.0.1, repeated up to the size
wanted, through `parseGitDiff` and `ColorDiff.render` at 120 columns. One Mac, Bun 1.3.11, 2026-12-30:

| Line | jsdiff 9 | jsdiff 10 | jsdiff 10, limited |
|---|---|---|---|
| 39 KB | 1.0 s | 0.17 s | 0.06 s |
| 118 KB | 9.7 s | 1.3 s | 0.08 s |
| 315 KB | not run | 8.4 s | 0.22 s |

The 315 KB line takes 0.22 s with the word diff off, so nothing else on that path is slow.

**Status:** open, 2026-12-30. The bump to jsdiff 10 (#443) makes it about eight times faster and does not end it. Tried
in a scratch copy: `maxEditLength: 2000` on that call, and no ranges when it gives up. Such a line keeps its red and
green and loses only the marked words.

**Why not fixed:** found while auditing #443 ([[dependabot-bumps-2026-12-30-jsdiff-10]]). It was offered to the user in
the same PR as [[edit-approval-diff-differs-from-write]].
