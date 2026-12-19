---
paths:
  - "src/agent/cache/**"
  - "src/agent/query/toolResultMessages.ts"
  - "src/agent/promptInputs.ts"
  - "src/agent/repl/queryMessages.ts"
  - "src/agent/repl/whenTurnEnds.ts"
  - "src/agent/repl/controllers/useOnSubmit.ts"
---
# Prompt cache — the query loop and its tail (split from cache.md §1)

## 1. The cross-cutting invariant (never break this)

- **A tail delta must read what is true now, not a session memo.**
  `claude_md_delta` compared the body `getUserContext()` memoized at startup,
  and /cd, /memory, a worktree and a restore only cleared the file cache under
  it: the session was told its new directory and kept the old one's AGENTS.md,
  rules and memory indexes until a compaction (2026-11-11). It reads
  `loadClaudeMd()` now, and `rerootSession` drops the git status memo and
  resets the git file watcher, which had the same disease (the new snapshot
  went out under the old branch). `getUserContext` itself stays memoized: its
  date line is in `messages[0]`, inside the cached prefix. So when something
  re-roots or reloads, clear what feeds a delta and never what feeds the
  prefix; live check with `CLAUDIN_CACHE_STRICT=1` and a `/cd` between two
  turns.
- **The SDK's view of a tool input is not the history's.** query.ts yields
  what the API saw; the fields `backfillObservableInput` adds exist only in
  the SDK output (`withObservableToolInputs`). Until 2026-10-01 every consumer
  stored the backfilled clone, so the turn after a SendMessage re-sent its
  tool_use with three more fields.
- **A cancelled turn is still yielding when the next one starts.** onCancel
  frees the guard at once, but the aborted tool answers on its own schedule,
  and query.ts then yields its tool_result and the interrupt marker. A prompt
  appended first went out against a placeholder result, and the late messages
  landed after it, so the next turn rendered that message differently
  (660bb320, 2026-11-09: 138k rewritten, 7 thinking blocks dropped). `onQuery`
  settles older turns before appending (`cancelledTurn.ts`, ≤5 s, then the
  late messages are dropped). Anything new that starts a turn goes through
  `onQuery`, or settles the same way.
- **Render once: the turn reads what the REPL keeps.** The in-turn request is
  built from `toolResults` (`query.ts`), the next turn's from the REPL array
  and the transcript. Both must hold the same messages, unrendered, because
  `normalizeMessagesForAPI` lays a message out by its neighbors
  (`reorderAttachmentsForAPI` bubbles an attachment into the tool_result).
  Until 2026-10-01 the loop rendered each tool message alone, so a Skill's
  turn-start attachment (task_reconcile, auto_mode) or a PostToolUse hook's
  additional context went out in-turn after the tool_result and from the next
  turn on inside it. Guard: `src/agent/query/toolResultMessages.test.ts`; live:
  `scripts/bench/ab/skill-attachment-cache-probe.ts`.
- Across sessions the same question applies to the system blocks. The cached
  system block must render identically in every session of a project; the
  one per-session element (the scratchpad path, which embeds the session id)
  follows `SYSTEM_PROMPT_SESSION_MARKER` and `splitSysPromptPrefix` sends it as
  a trailing block without `cache_control` — not a breakpoint, so the count
  (capped at 4, see `buildSystemPromptBlocks`) is unchanged. New per-session
  text goes there, never inside a cached block. Guards:
  `src/agent/prompts/sessionElement.test.ts`, the split tests in
  `src/providers/transport/api.test.ts`.
- **What lands beside a running turn waits for its end.** A local command run
  during a turn put its `❯ /cmd` and result lines in the REPL array at once.
  The turn's own requests are built from the loop's messages and never carried
  them, so the next turn found them between what the turn had already sent and
  what it added after (dbda1102, 2026-12-15: one `/remote-control`, 668,236
  tokens). `whenTurnEnds` (`src/agent/repl/whenTurnEnds.ts`) holds them until
  the guard ends the turn, before the queue can start the next one, and they
  land as an append. A new path that writes the REPL array while a turn may be
  running goes through it. Guard: `src/agent/cache/midTurnPrefix.invariant.test.ts`.
- **A compaction in the middle of a turn renders the prompt again.**
  `runPostCompactCleanup` clears the memos the system prompt and `userContext`
  come from, and must: the armed `InstructionsLoaded` hook fires only when the
  next render reaches `getMemoryFiles()`. The loop went on with the prompt its
  turn started with, so the post-compaction request wrote the new prefix under
  the old date and cwd, and the next turn wrote it again under the new ones
  (64b47fe7, 2026-12-13: 330,879 tokens; a Mac session on 12-18, the cwd line,
  190,291). After a main-thread compaction `query.ts` calls
  `params.renderPromptInputs`, which the REPL and the SDK engine build from
  `src/agent/promptInputs.ts`, the one module both render the prompt with. A
  sub-agent passes none, and a render that throws keeps the turn's prompt.
  Guards: `midTurnPrefix.invariant.test.ts`, `src/agent/promptInputs.test.ts`.
- **Settling a turn keeps a result's shape.** `settleTurnMessages` writes the
  stubs the next turn sends, and `normalizeMessagesForAPI` folds the text after
  a tool_result into it only when its content is a string. A stub over an ARRAY
  result (an MCP result is one) went back as a string, so the next turn folded
  the reminders beside it into the stub, and the stub recorded for the id
  replaced them (Mac 71b4a902, 2026-12-16: a message 55 back, 437,222 tokens).
  `keepArrayResults` (`src/agent/repl/queryMessages.ts`) settles an array as an
  array. Guard: `src/agent/repl/queryMessages.test.ts`.
