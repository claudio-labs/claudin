---
name: keep-running-turn-across-new-resume
description: 2026-09-29 (#268), mechanism replaced 2026-12-10 — /new and /resume keep a running turn alive by handing the running query itself to a main-session task (turnHandoff.ts); a real multi-session runtime was rejected; the kept turn's output lands in the task's own transcript, not the session's
type: project
scope: sessions, /new, /resume
impact: functional
paths:
  - src/commands/new/newSession.ts
  - src/commands/resume/resume.tsx
  - src/agent/repl/controllers/turnHandoff.ts
---

**Decision:** leaving a session mid-turn no longer has to stop it. `/new` is `immediate` — it
asks at once instead of queueing behind the turn — and offers keep it running in the background /
stop it and keep the session open / stop it and end the session. The `/resume` picker asks
Enter = stop and switch, B = keep it running. "Keep running" goes through `backgroundTurn()`
(`handleBackgroundQuery`), which is awaited before the conversation is cleared or switched.

**Mechanism since 2026-12-10:** the running query itself is handed over. `onQuery` registers each
turn in `foregroundTurn` (`turnHandoff.ts`); the hand-over makes a main-session task on the turn's
own abort controller (`adoptMainSessionTurn`), routes what the query yields from then on to it, and
frees the foreground the way Esc does. Until then the hand-over aborted the turn and started a new
query from its messages (`startBackgroundSession`, deleted): the abort killed the tool in flight,
the new query got `[Tool result missing due to internal error]`, and a kept `sleep 45` "completed"
7 s after the switch. Live check after the fix: a kept `sleep 40` ran its 40 s and its
`FINISHED-BG` reached the task's transcript.

**Why:** the user wanted two sessions to run side by side in one instance without one
interrupting the other. The REPL holds ONE conversation — one message list, one query loop, one
abort controller, the process-wide `getSessionId` — and a background task is the only seam that
survives `clearConversation` and a `/resume` switch.

**What changes for a teammate:**
- A kept turn writes to the task's isolated transcript (`LocalMainSessionTask.ts`), NOT to the
  session it came from: a later `/resume` of that session does not contain what the turn
  produced; the result arrives as a task notification. "The resumed session is missing the
  answer" is this, by design — writing it into the session file would corrupt the post-clear
  conversation (the comment in `LocalMainSessionTask.ts` explains). A `/resume` re-points every
  running agent's output link to the session switched to (`relinkRunningAgentOutputs`), as /clear
  does, or the output file stopped at the switch.
- The kept turn still runs as the main thread: same `toolUseContext`, `canUseTool`, querySource and
  no agent context. A permission prompt it needs shows in whichever session is in front; its
  mid-turn drain takes main-thread notices; its stop hooks run as main's. Only `setToolJSX` is
  muted after the hand-over (a Bash re-drew its Ctrl+B hint every second in the session in front).
  Queued prompts are not carried over.
- A kept turn is that session's own work: a later switch with Enter neither counts nor stops a
  main-session task (`runningSessionAgentIds`, `sessionPresence.ts`). A background agent the kept
  turn launches after the hand-over is still counted as the front session's.
- The hand-over must stay awaited: the task takes the conversation as it is when it starts, and a
  clear that runs first hands it an empty one.

**Rejected:** a real multi-session runtime (each session with its own messages, query loop and
AppState slice) — it touches REPL, AppState, the prompt cache and the process-wide session id;
judged out of scope and not recommended.

**Evidence:** commit 0dc5f216 (#268); branch `fix/keep-running-turn-handoff` (2026-12-10), red
commit d7a51bd4, live tmux repro before and after.
