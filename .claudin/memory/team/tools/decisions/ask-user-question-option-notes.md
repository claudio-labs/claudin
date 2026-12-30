---
name: ask-user-question-option-notes
description: AskUserQuestion takes a note on ANY option via `n`, images included; not a `type:'input'` row
type: project
scope: AskUserQuestion (permissions/ui + tools/AskUserQuestionTool)
impact: functional
paths:
  - "src/permissions/ui/AskUserQuestionPermissionRequest/**"
  - "src/tools/AskUserQuestionTool/**"
---

**Decision:** every AskUserQuestion option can carry its own note. `n` on the focused option opens a
`Note on "<label>":` line between the list and the footer (Enter/Esc save, ctrl+x ctrl+e editor); the note
shows as `⎿ <note>` under the option's description, in the Review (Submit) tab and in the transcript.
Preview questions switched too: their notes are per design now, no longer one per question.

**Why:** the user asked on 2026-11-01 to comment while picking options ("adicionar comentário em
qualquer opção"); before, only preview questions had notes. In plan mode they picked, all as
recommended: per option incl. preview, `⎿` under the description (from an ASCII-preview mockup of
their own screenshot), notes in Review + transcript, and the two Other bugs fixed in the same PR.

**What changes for a teammate:**
- `QuestionState.notes` is `Record<label, string>`; `textInputValue` is the Other text only, never a
  note. The wire format lives in `src/tools/AskUserQuestionTool/optionNotes.ts` — one
  `"<label>": <note>` line per commented option, in option order, whitespace collapsed.
- A note on an unpicked option is sent too, and a question with notes but no answer reaches the
  model as `"Q"=(no answer) user notes: …`.
- No schema change: `annotations[q].notes` already existed and is model-facing.
- `scripts/migrations/probes/askUserQuestionDialog.json` (37 probes) and the keystroke harness
  `__testutils__/askDialogHarness.tsx` pin the dialog; before this there were no dialog tests.
  The harness marks the shared highlighter promise fulfilled (the dialog's `use()` suspends once
  on an untracked promise, and a key sent to the Suspense fallback is lost) and waits 50 ms after
  the first frame (the Select reports its initial focus from a passive effect).

**Images in a note (2026-12-30).** The user asked for them ("às vezes quero adicionar uma nota e uma
imagem de exemplo"):
- A pasted or dropped image is in the note's text at once as `[Image #N]`, and is read behind it. The
  answer waits for the images its notes still name, so deleting the marker leaves the image out. Both
  views type notes in `NoteInput.tsx`, which owns the cursor, the external editor and Esc.
- The path of a dropped file goes to the model inside the marker, `[Image #1: /a/b.png]`; the review and
  the transcript show `[Image #1]`. With no image there, the marker goes back to what was typed.
- N also names the image's file, so every paste takes it from one count, `takePasteId` (`imageStore.ts`),
  with the numbers of the transcript and of the prompt's own text as the floor. The dialogs used to count
  on their own: this one from 1 and the plan review from 0, both over the session's `[Image #1]`. A new
  dialog that takes images uses `permissions/ui/pastedImages.ts`, as these two do.
- The API block cannot carry N, so `agent/messages/imagePasteIds.ts` keeps it in a WeakMap for
  `toolExecution`. Numbered by position, a deleted image shifted the labels and the transcript drew the
  wrong file.
- "Chat about this" and "Skip interview" send no notes, so no note images either.
- Enter closes the dialog at once, and its request is answered when the images are read
  (`closeAndAnswer.ts`). Until then the turn waits under the usual "Asking you…", and Esc stops it. A dialog
  has to close on the key that answers it: the keys after that go to the request behind it, and a "2" typed
  in a note approved another agent's command.
- The dialog on screen takes only its own request off the REPL's queue, told apart by its `onAllow`.
  `onDone` used to take the first one, so two Enters closed two dialogs, and the request behind the second
  was never answered.
- Left as they are:
  - The request is only claimed when the answer goes. A PermissionRequest hook that allows the question while the
    images are read wins, and the answer is lost. Of two answers sent in one read of the keyboard, either can win.
    Claiming at Enter needs a new step in `interactiveHandler.ts`, which every tool shares, for a gap that only
    lasts while an image is read.
  - Nothing stops that wait for a teammate in another process, if the clipboard never answers.
  - With the cursor at the start of a marker, backspace takes the image out, as in the prompt. The prompt shows the
    marker selected there; a note does not.
- Probes: `askUserQuestionImages.json` for the notes, `pasteNumbers.json` for the count.

**Rejected:**
- A per-question "Notes:" line (the old preview shape) — the user wanted it per option.
- Bash's "Tab to amend" — Tab and ←/→ already switch questions in this dialog.
- Turning the option into a `type:'input'` row like "Yes, and tell Claude…" — in `SelectMulti` Esc
  inside an input cancels the whole dialog, and typing/clearing toggles the option's checkbox.
- A new `annotations.optionNotes` field — it grows the model-facing schema and diverges from upstream.
- An attachment row under the note, like Other's: it cannot say which option the image belongs to.
- Asking the image store which numbers are free: it forgets paths past 200, and a recalled prompt can name
  an image it never had.
- Putting the image in the text once it was read, as the prompt does (#445 began so). A slow file wiped the
  note of another option, and Enter right after ctrl+v lost the image. Pasted text went through `onPaste`,
  which lost letters typed in the next 100 ms.
- Taking a closed dialog off the REPL's queue by its `toolUseID`. Some providers number the calls of each
  agent from 0, so answering one agent dropped the request of another.
- A dialog that waits for its images, in the three shapes #445 tried. Replaced by a line: Esc fell to
  `CancelRequestHandler`, which empties the whole queue, and ctrl+o lost the answer. Left up: it closed under
  whatever was typed next. Left up, with any key taking the answer back: the external editor's chord never
  reached the listener, so the text from before the edit was sent, and one notch of the wheel took the
  answer back in silence.

**Evidence:** session 2026-11-01 (plan `iterative-mixing-pudding`). Fixed alongside, own commits:
the Other text was sent twice (as answer and again as `user notes`), and a multi-select Other
answer lost its last keystroke ("foo" → "fo") because SelectMulti reports the selection in the
same tick as the keystroke, before `questionStates` re-renders.
