---
name: paste-and-question-dialog-open-items-2026-12-30
description: "Open after #445: image links after /resume, ctrl+g hint, 34 columns, pastes, repeated ids, teammates, ctrl+u"
type: project
paths:
  - "src/terminal/hooks/usePasteHandler.ts"
  - "src/terminal/image/imageStore.ts"
  - "src/permissions/ui/AskUserQuestionPermissionRequest/PreviewBox.tsx"
  - "src/permissions/ui/AskUserQuestionPermissionRequest/PreviewQuestionView.tsx"
  - "src/permissions/ui/AskUserQuestionPermissionRequest/QuestionView.tsx"
  - "src/permissions/toolPermission/PermissionContext.ts"
  - "src/agent/coordinator/useInboxPoller.ts"
  - "src/terminal/input/Cursor.ts"
---

Seven defects that are on main and that #445 leaves as they are.

1. **Symptom:** after a `/resume` inside the app, `[Image #1]` of the resumed conversation opens the file of the
   session before it. **Where:** `storedImagePaths` in `imageStore.ts` is keyed by the image's number alone, and that
   resume does not clear it. **Repro:** paste an image, then `/resume` a session that has one too (built CLI, on Node).
2. **Symptom:** while a note or Other is typed, the footer of a question says `ctrl+g to edit in <editor>`. ctrl+g
   belongs to `/diff` (`chat:openDiff`); the editor is on `ctrl+x ctrl+e`. **Where:** a literal in `QuestionView.tsx`
   and another in `PreviewQuestionView.tsx`.
3. **Symptom:** a question with previews crashes on a terminal of 34 columns and draws from 40 on. **Where:**
   `PreviewBox.tsx:133`. **Repro:** `mountAskDialog` with `columns: 34`.
4. **Where:** `usePasteHandler.ts`, which the prompt and Other paste through. **Symptoms:**
   - A pasted text that ends in `[I` loses those two characters, cut as a stray focus sequence.
   - Of several images dropped together, the path of one that cannot be read goes away without a word.
   - A key pressed just as the paste is written can overwrite it, because the input keeps its own copy of the text
     (ink-tui.md, section 7). Typing 90 to 160 ms after a paste lost all of it in 3 of 96 runs.

   **Repro:** proved on the note input of #445 while it still pasted through this hook. It no longer does. The prompt
   and Other share the code, but were not run.

5. **Symptom:** when a provider repeats the ids of its calls between agents (some number them from 0), withdrawing
   the permission request of one agent also drops the other's, which then waits for good, and the second dialog
   opens with what was left in the first. **Where:** `remove` and `update` of `createPermissionQueueOps`
   (`PermissionContext.ts`) go by `toolUseID`, and so does the `key` of `<PermissionRequest>` in `REPL.tsx`. #445 only
   fixed the way out of a dialog that was answered. **Repro:** none, by reading.
6. **Symptom:** a teammate in another process (tmux) gets the answer to its question without the images pasted in it,
   on Other or in a note. The path of a dropped file does reach it, in the note's marker. **Where:** `onAllow` in
   `useInboxPoller.ts` takes no `contentBlocks`, and the mailbox message has no field for them. **Repro:** none, by
   reading.
7. **Symptom:** ctrl+u or ctrl+k on an `[Image #N]` that wraps over two lines cuts it in half, and the image is not
   sent. The prompt, Other and the notes share the code. **Where:** `deleteToLineStart` and `deleteToLineEnd` in
   `Cursor.ts` go by the wrapped line and do not keep a marker whole, as `deleteWordBefore` does. **Repro:**
   `Cursor.fromText(text, 60, offset)` with the marker on the wrap.

**Status:** open, 2026-12-30.

**Why not fixed:** found by the reviews of #445, outside what that PR is about. Related:
[[ask-user-question-option-notes]]
