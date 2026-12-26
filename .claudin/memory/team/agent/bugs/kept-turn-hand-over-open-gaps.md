---
name: kept-turn-hand-over-open-gaps
description: "Kept-turn gaps after #399 (12-10), open: notice runs a turn in front, wrong label, JSX prompts muted"
type: project
verified: 2026-12-24
paths:
  - src/agent/tasks/LocalMainSessionTask.ts
  - src/agent/repl/controllers/turnHandoff.ts
---

**Symptom:** Left in place by #399 (`fix/keep-running-turn-handoff`), which made the kept turn actually keep running.
The mechanism and what was fixed are in [[keep-running-turn-across-new-resume]].

**Symptom 1 — the completion notice runs a model turn in the session in front.** The kept turn's
"Background session … completed" is a main-thread task-notification, so the front session drains it
and the model answers it (live check: ~$0.10 and an unrelated "the background session completed…"
reply in that session's transcript).

**Symptom 2 — the notice reads `Background session "Background session" completed`.**
`completeMainSessionTask` passes the literal `'Background session'` as the description instead of the
task's (the terminal title). Pinned as current behavior in `LocalMainSessionTask.test.ts`; fixing it
means changing that test on purpose.

**Symptom 3 — an interactive tool prompt drawn through `setToolJSX` never shows after the hand-over.**
`onQueryImpl` mutes the turn's `setToolJSX` once handed over (a kept Bash re-drew its Ctrl+B hint in
front every second). A tool that waits on a JSX prompt — `spawnMultiAgent`'s `It2SetupPrompt` (teammate
spawn in iTerm2 without it2) — would then wait until the task is stopped. Permission prompts are not
affected: they go through `canUseTool`. Found by reading the code, not reproduced.

**Symptom 4 — the kept turn's sidechain transcript splits across session dirs.** Writes follow
`getSessionId()`, so after a `/resume` the early entries stay under the session left and the rest land
under the one switched to. The output link follows the live file since #399 (`relinkRunningAgentOutputs`),
so the result is readable; the early part is not in that file.

**Where:** none recorded.

**Repro:** none recorded.

**Status:** open, 2026-12-10. Symptom 2 re-checked in the code on 2026-12-24: `completeMainSessionTask`
still passes the literal.

**Why not fixed:** offered on 2026-12-10, the user did not pick
it; changing it reopens the #268 decision that a kept turn reports back as a notification.
