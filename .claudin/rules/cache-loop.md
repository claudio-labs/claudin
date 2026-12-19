---
paths:
  - "src/agent/cache/**"
  - "src/agent/query/toolResultMessages.ts"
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

