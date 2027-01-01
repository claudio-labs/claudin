---
name: git-push-missing-ref-blamed-on-hook
description: "Git tool blames a hook for a push of a missing branch or a commit stopped with Esc; open, 12-31"
type: project
paths:
  - src/tools/GitTool/errors.ts
---

**Symptom:** when the pushed ref does not exist locally, git prints `error: src refspec <name> does not match any` and
`error: failed to push some refs to 'origin'`. The Git tool puts this line before them: "The push failed before reaching
the remote — a local `pre-push` hook rejected it. Its output is above." No hook ran, and the repository had none. It is the
first thing the model reads, and it points at the wrong cause.

**Where:** `src/tools/GitTool/errors.ts`, the return with that sentence (line 336 at `288b3ba8`). Which condition lets
this case through was not traced.

**Repro:** in a repository with no hooks, `Git({"commands": ["git push origin nowhere"]})`.

**Same family:** a commit stopped with Esc is explained by a hook too. Its result opens with "The commit was rejected, most
likely by a git hook — the output below is the hook's own. Fix what it reports, then commit again.", and only after that
says "Command was aborted before completion". So the model reads an order to commit again right after the user stopped it.
Seen with a slow hook still running; `Git({"commands": ["git commit --allow-empty -m x", "git status"]})` and Esc repeats it.

**Status:** both open, seen on 2026-12-31 in the built app.

**Why not fixed:** found while checking a change to the transcript (#453). The user was told of the push and has not
decided. The commit was noticed later and not told.
