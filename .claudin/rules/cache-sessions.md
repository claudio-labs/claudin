---
paths:
  - "src/sessions/pure/attachmentPersistence.ts"
  - "src/sessions/pure/logging.ts"
  - "src/sessions/resume/chain.ts"
  - "src/agent/attachments/renderedSnapshot.ts"
---
# Prompt cache — what a resumed session must re-send (split from cache.md §7)
## 7. A resumed process must re-send the same prefix — the transcript is part of it

`--resume` and `-c` start a new process that rebuilds its requests from the
transcript, and the cache only reads back what that rebuild reproduces byte for
byte. So §1 holds ACROSS processes too: whatever a request rendered, the
transcript must be able to render again.

- Attachments are the usual break. `isLoggableMessage` keeps a type when
  `src/sessions/pure/attachmentPersistence.ts` says `persist` — every type whose
  renderer can produce bytes. Until 2026-09-23 only `deferred_tools_delta` was
  kept: `messages[0]` lost its startup reminders on resume (and the `\n` that
  `joinTextAtSeam` appends moved onto the one block that stayed), so a resume
  read back 40% of the cached prefix (`scripts/bench/ab/session-cache-ab.ts`).
  A new attachment type does not compile until it is classified there; `skip`
  is only for a renderer that returns `[]` for any payload.
- Persisting is not enough when a producer keeps its "already announced" state
  in memory. The delta producers rebuild it from history (agent listing, git
  status, CLAUDE.md, MCP instructions, deferred tools); `skill_listing` and
  `bash_git_instructions` rely on `restoreSkillStateFromMessages`;
  `nested_memory` on its dedup set being seeded from history
  (`extractNestedMemoryPathsFromMessages`, in `QueryEngine` and in the REPL's
  `restoreReadFileState`). A new once-per-session attachment needs one of these.
- Order is part of the bytes. Parallel tool results are written in completion
  order and chained to their own one-block assistants, so the chain walk drops
  all but one and `recoverOrphanedParallelToolResults`
  (`src/sessions/resume/chain.ts`) re-inserts them. A batch of Reads lands in
  the same millisecond, and sorting by timestamp fell back to tool_use order on
  the tie: 2 of 3 resumed sessions re-sent a batch reordered and missed the
  cache from there (2026-09-23). Recovered entries now sort by JSONL write
  order ONLY — keep any new re-linearization keyed to it, never to timestamps
  or tool_use order. The same pass recovers a prompt written beside an aborted
  tool_result (the queue sent it before the Esc'd tool answered), when nothing
  hangs off it; a rewound or edited prompt has its own turn below it and stays
  dropped.
- A tool's run is more than its result. PreToolUse output is written between
  the `tool_use` and the result but chained off the walk; PostToolUse output and
  a tool's extra messages hang off a result the walk may not take (with
  parallel calls only the last-written run survived). Live, all of it was
  folded into the tool_result the model received. Recovery now also takes hook
  attachments by `toolUseID` and everything written after a recovered entry
  through its parent links.
- Output recorded AFTER a finished reply (Stop hooks) must not read as an
  interrupted turn — `detectTurnInterruption` skips hook attachments, or resume
  would append "Continue from where you left off." to a turn that ended.
- A renderer that reads live state (env, model, config, `Date.now()`) cannot
  re-render the bytes a finished turn sent. `plan_mode` and `file` (@-mention,
  post-compact restore) store the text they rendered at creation in
  `rendered` and replay it; a transcript without it renders live, as before.
  That snapshot is the attachment's text a second time, so a size estimate
  that stringifies attachments passes `withoutRenderedSnapshot`
  (`src/agent/attachments/renderedSnapshot.ts`) — /context, the post-compact
  budget and the prompt-hook transcript budget all do. `todo_reminder_delta`
  renders from its own payload and needs nothing.
- The clipped set is part of what a request rendered. It lived only in the
  process that made it, so a resumed process sent every clipped result in
  full again. Every change to a session's set — a clip event, in the REPL,
  `-p` or the SDK, and a reset such as a rewind — writes a `clip-state` entry
  (ids and input fields, last-wins, deduped, cleared by a compact boundary).
  The metadata re-append stamps a set no clip event wrote, which is how a
  branch or `--fork-session` gets one. All four resume paths restore it before
  the first request: the boot's `--resume`/`-c`, the startup picker, `/resume`
  (a `/branch` keeps the set it was cut with), and headless print
  (`restoreClippedState`, which names the session it lands on). The stub
  bytes are rebuilt rather than stored, because `stubOneBlock` is a function
  of the content and the saved copies on disk. A new resume path must call it
  next to `restoreCostStateForResume`. Guards:
  `src/sessions/resumePrefixDeterminism.test.ts` and
  `src/sessions/sessionRestore.clipState.test.ts`, which also pins that
  pairing.
