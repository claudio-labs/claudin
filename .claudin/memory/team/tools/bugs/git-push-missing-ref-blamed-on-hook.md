---
name: git-push-missing-ref-blamed-on-hook
description: "Git tool blames a `pre-push` hook when the pushed branch does not exist; open, seen 12-31"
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

**Status:** open, seen on 2026-12-31 in the built app.

**Why not fixed:** found while checking a change to the transcript. The user was told and has not decided.
