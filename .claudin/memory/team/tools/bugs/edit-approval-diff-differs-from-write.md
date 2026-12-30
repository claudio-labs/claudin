---
name: edit-approval-diff-differs-from-write
description: The diff shown to approve an Edit can differ from what it writes; open, fix prototyped 12-30
type: project
paths:
  - "src/vcs/git/diff.ts"
  - "src/tools/FileEditTool/ui/FileEditToolDiff.tsx"
---

**Symptom:** the diff in the permission prompt of an Edit is not always the change the Edit makes. The file comes out
right; what the person approves is wrong. Three cases, on `main` at `b6bffba5`:
1. **`old_string` is a piece of an internal marker.** In a file with `&&` or `${`, changing `>>` to `>>>` shows
   `a &>& b` on another line, and a `replace_all` of `_` shows `<<:AMPERSAND-TOKEN:>>`.
2. **`old_string` starts with a tab in the middle of a line** (`\tbar` in `foo\tbar`): the diff is empty.
3. **A whole line is deleted**, with no newline in `old_string`: the diff leaves a blank line that will not be there.

**Where:** `getPatchForDisplay` in `src/vcs/git/diff.ts`. It swaps `&` and `$` for tokens and leading tabs for spaces,
and only then looks for `old_string`, with a replace of its own. The writing side runs `applyEditToFile` on the raw text.
A Write and a notebook cell replace the whole text, so they are not hit.

**Repro:** give the same edit to `getPatchForDisplay` and to `getPatchForEdit` and compare the hunks. Of the seven
edits tried on 2026-12-30, five differed.

**Status:** open, 2026-12-30. Tried in a scratch copy: drop the tokens and build the new text with `applyEditToFile`.
All seven then match, and 345 test files around diffs give the same result as before.
- The tokens do nothing any more: over 7,624 changed files of this repo, jsdiff 10 gives the same hunks without them.
- `applyEditToFile` lives in `FileEditTool/utils.ts`, which imports `diff.ts`. Give it a module of its own, or the two
  import each other.

**Why not fixed:** found while auditing the jsdiff bump ([[dependabot-bumps-2026-12-30-jsdiff-10]]), which does not
cause it. A PR for it was offered to the user that day.
