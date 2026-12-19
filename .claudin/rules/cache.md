---
paths:
  - "src/agent/cache/**"
  - "src/providers/shims/claude/**"
  - "src/agent/tools/toolResultCache.ts"
  - "src/agent/tools/cacheInvalidation.ts"
  - "src/sessions/pure/attachmentPersistence.ts"
  - "src/sessions/pure/logging.ts"
  - "src/sessions/resume/chain.ts"
  - "src/agent/attachments/renderedSnapshot.ts"
  - "src/agent/query/toolResultMessages.ts"
---
# Prompt Cache & Tool-Result Cache — Claudin Development Rules

Architecture: `src/agent/cache/README.md` + `docs/tech/cache/clip-frontier-breakpoint.md`.
This rule captures the **invariants** that are easy to break silently — verify
file:line against current code.

Scoped companions — each loads on its own paths, beside this core: `cache-loop.md` (`src/agent/cache/**`, `src/agent/query/toolResultMessages.ts`, `src/agent/promptInputs.ts`, `src/agent/repl/queryMessages.ts`, `src/agent/repl/whenTurnEnds.ts`, `src/agent/repl/controllers/useOnSubmit.ts`); `cache-claude-shim.md` (`src/providers/shims/claude/**`); `cache-read-gate.md` (`src/agent/tools/toolResultCache.ts`, `src/agent/tools/cacheInvalidation.ts`); `cache-relief.md` (`src/agent/cache/**`); `cache-subagents.md` (`src/agent/cache/**`); `cache-sessions.md` (`src/sessions/pure/attachmentPersistence.ts`, `src/sessions/pure/logging.ts`, `src/sessions/resume/chain.ts`, `src/agent/attachments/renderedSnapshot.ts`).

## 1. The cross-cutting invariant (never break this)

Any new marker, stub, injection, or attachment MUST sit **behind the clip
frontier** and must not mutate bytes behind the message-level `cache_control`
marker. Formally: **turn N's full render must be a byte-identical prefix of turn
N+1's** (with `cache_control` stripped). A single mutated byte behind the marker
invalidates the whole prefix and silently rebills `cache_creation`.

- Regression guard: `requestDeterminism.invariant.test.ts` (break-and-restore).
- When adding anything to the request, ask "does this change a byte before the
  marker on a later turn?" If yes, it belongs after the frontier or not at all.
- **Who guards the prefix** (all in `bun test`, all in `test-floor`'s required
  suites; break-probed by `scripts/migrations/probes/cachePrefixGuards.json`,
  `cachePrefixGuardsE2E.json` and `census1218Cache.json`, which also carry
  controls that must stay green):
  | you add / change | guard |
  |---|---|
  | a message the loop yields, a tool's `newMessages`, the REPL's append rules | `src/agent/cache/loopPrefix.invariant.test.ts` — the real `query()` with a scripted model, next turn via REPL array, transcript and raw history |
  | when a turn's messages land relative to the next turn's (Esc, the queue, a resubmit) | the same suite's "a turn cancelled mid-tool" scenarios (`runCancelledTurnSession`), `src/agent/repl/controllers/cancelledTurn.test.ts`, and `useOnQuery.wiring.test.ts` for the hook's calls |
  | what a turn renders its prompt from, or anything that resets it or writes the REPL array while a turn runs (a compaction, a local command) | `src/agent/cache/midTurnPrefix.invariant.test.ts` — the real loop, `runPostCompactCleanup`, `getSystemPrompt` and `getUserContext`, against the next turn's first request; `src/agent/promptInputs.test.ts` for what the REPL and the SDK each render |
  | an attachment type | `src/agent/attachments/__testutils__/attachmentFixtures.ts` won't compile without a payload; `renderStability.invariant.test.ts` + the loop suite then check it |
  | a tool, or a tool description | `src/tools/toolSchemaStability.invariant.test.ts` — same pool and text in every permission mode |
  | a system prompt section, or a call to `clearSystemPromptSections()` | `src/agent/prompts/systemPromptStability.invariant.test.ts` — callers limited to /compact and /resume; the bundle's prompt equal in every mode |
  | anything else that reaches the wire (betas, thinking, `context_management`, a whole new feature) | `src/agent/cache/wirePrefix.e2e.test.ts` — the built CLI against a mock API, 10 scenarios; add one for a new feature |
  | where the message marker lands: the clip frontier, or anything that makes a block count as mutable | `src/agent/cache/imageFrontier.invariant.test.ts` — requests built as the shim builds them (`wireRequest`), marker index asserted |

  `CLAUDIN_CACHE_STRICT=1` makes the break detector print `[PROMPT CACHE
  STRICT]` for any unannounced change it sees (the e2e suite and the bundle e2es
  in `scripts/bench/ab/` turn it on); try it on a `claudindev` session when a
  feature has no scenario. A failure names the request pair, the message and
  the bytes around the change — read it before touching the test: a scenario
  that "did not run" is a harness problem, not a cache verdict.
- **What changes mid-session goes to the tail.** The system prompt's sections
  are frozen once rendered; only a session boundary (/compact, /resume) may
  clear them. A change the model must learn of (the working directory, a
  worktree, an added directory) is an attachment at the tail — `env_delta`
  (`src/agent/prompts/envDelta.ts`), the way `git_status_delta` and
  `claude_md_delta` work. Until 2026-10-01 EnterWorktree, ExitWorktree,
  /add-dir and /cd each cleared the sections and the next request rewrote
  everything.

> Moved to `docs/tech/cache/reference.md` — "1. The cross-cutting invariant (never break this)": the measurements and history behind this section.

- **A mid-turn byte change costs more than its cache tail.** Opus 5.5 binds
  every thinking block to the exact bytes of system + tools + the messages
  before it (`cache_control`, effort, display, betas and `context_management`
  are not part of it — count_tokens probe, 2026-10-01). Change a byte behind a
  block, even one the cache absorbed, and the server drops that block and
  every later one (`input_transformations: thinking_dropped,
  prefix_binding_mismatch`): the prompt shrinks and everything from there is
  written again. count_tokens is a free oracle for a body:
  `input_tokens < context_management.original_input_tokens` means drops.

## 2. The message marker goes on the last message; deferring it is opt-in

In `cache-claude-shim.md`, which loads on `src/providers/shims/claude/**`; why the deferral defaults to 0 is in `docs/tech/cache/reference.md`.

## 3. toolResultCache keys omit cwd — invalidate on any chdir

`src/agent/tools/toolResultCache.ts` keys entries as
`tool::stableStringify(input)` — **no cwd component**. A relative-path arg maps to
the same key before and after `process.chdir()`, serving a stale hit against the
wrong directory. The Read mtime guard is NOT a backstop; Glob/Grep/LSP have none.

- Any mid-session `process.chdir()` MUST call `invalidateAll()` after the chdir.
  Existing homes: worktree enter/exit (`cacheInvalidation.ts`), `WorktreeExitDialog`
  (`recordWorktreeExit()`), `/resume` slash command (`sessionRestore.ts`).
- **The `/resume` slash command is NOT a session boundary** — it reuses the warm
  process, so it must invalidate. EXEMPT only: true boundaries where the cache is
  still empty (`setup.ts` startup, the `--resume`/`--continue` CLI flag in
  `resume.ts`). Encoding cwd into the key was deliberately NOT done (broad
  semantic change).

## 4. Cache TTL tiers — new query sources default to the expensive 1h

In `cache-claude-shim.md` (the tiers), `cache-subagents.md` (the classifier's stable cut, the 5m keep-alive, slim sub-agents) and `cache-relief.md` (a new querySource, forks that skip the cache write).

## 5. The `tools` array is part of the prefix — deferred tools included

- The break detector hashes deferred tools by `{name, defer_loading}` — never
  drop them from `toolsForCacheDetection` again; that is how this break hid as
  "likely server-side (prompt unchanged)" for weeks.

> Moved to `docs/tech/cache/reference.md` — "5. The `tools` array is part of the prefix — deferred tools included": the measurements and history behind this section.

- Anything that removes or rewrites messages behind the marker must call
  `notifyCacheDeletion(source, agentId, reason)` **with a reason** and
  `recordPrefixRewrite(reason)` (the relief clip in `microCompact.ts` does),
  so the rewrite shows on the `[Cache: …]` line instead of surfacing as a
  mystery dip.

## 6. Running cache perf experiments

- Prototype as a `CLAUDIN_*` env toggle → A/B with
  `scripts/bench/ab/session-cache-ab.ts --variant=<label>:<ENV>=<value>` (a graded
  two-prompt session with a `--resume`, N≥3, per-turn cache columns) → promote
  to default only on a measured win.

> Moved to `docs/tech/cache/reference.md` — "6. Running cache perf experiments": the measurements and history behind this section.

## 7. A resumed process must re-send the same prefix — the transcript is part of it

In `cache-sessions.md`, which loads on the persistence and resume files; what is still not byte-stable, and the guards, are in `docs/tech/cache/reference.md`.