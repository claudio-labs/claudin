---
name: slice-ownership-round-2026-12
description: 2026-12-15 round — shared/ subsystems to owners, dead remote code cut, 10 giants split, 4 guards
type: project
scope: architecture
impact: structural
verified: 2026-12-30
---

**Decision:** Branch `refactor/arch-slice-ownership` (2026-12-14/15). Seventeen subsystem files
left `src/shared/` for the slice that uses them; `tools/REPLTool/`, `tools/SleepTool/`,
`tools/utils.ts` and `mcp/utils.ts` are gone; the `--remote`, `claude connect` and `claude ssh`
clients, which no launcher ever started, were deleted, and the three live remote dialogs joined
`platform/teleport/`; every nested `__tests__/` was colocated; ten hot giants were split by
relocation, byte for byte. `moduleBoundaries.test.ts` gained a guard for each finding: no tool
directory without a `*Tool.ts(x)`, no `utils`/`helpers`/`common`/`misc` file at a slice root, no
nested `__tests__/` or `__test-helpers__/`, and the shared → slice import ceiling fell from 131 to 97.
The review round before the PR also deleted the remote-mode flag nothing ever set
(`getIsRemoteMode()` and its ~35 guards), the `/session` (`/remote`) command it gated, and the
AppState fields only the deleted session client wrote (`remoteSessionUrl`,
`remoteConnectionStatus`, `remoteBackgroundTaskCount`).

**Why:** the boundary test only looked at the top of `src/`. An import-graph audit on 2026-12-14
found 23 single-owner files in `shared/`, two bucket files, 20 suites outside the colocation
convention, and remote-session code bundled behind props nothing set.

**What changes for a teammate:**
- Three new barrels: `tools/Tool.ts` (over `toolUseContext`, `toolResult`, `toolContract`,
  `toolDef`, flat beside it), `agent/tools/collapseReadSearch.ts` and `agent/prompts/prompts.ts`
  (over `sections/`). Edit the sibling; siblings import each other by path, never the barrel.
- These roots are NOT barrels and keep their core: `REPL.tsx` (its hooks in `repl/controllers/`
  and `repl/hooks/`, each called where its block stood), `streaming.ts` (`queryModel`),
  `toolExecution.ts` (`runToolUse` and the permission/call middle), `AgentTool.tsx` (`call()`
  orchestrates), `query.ts` (all of `queryLoop`'s phases), `messagesClient.ts` (the send loop)
  and `Config.tsx` (state, key handlers, JSX).
- What stayed whole, and why: `queryLoop`'s phases share the iteration's locals and leave through
  `continue` sites that build the next State; the openai send loop closes over a dozen
  per-request `let`s; streaming's idle watchdog is reset by the root; Config's key handlers are
  `useCallback`s between keybinding hooks. Splitting any of them is a rewrite, not a move.
- When a guard fails, move the file. The ceiling only goes down.
- There is no remote mode any more: a feature for a remote viewer starts from scratch rather
  than from a `getIsRemoteMode()` check.

**Rejected:** a `src/remote/` slice (16 live remote files, 11 already in `teleport/`); a guard for
"shared file with one owner" (it would refuse every new primitive that starts with one consumer;
measure with an import graph instead); moving FileEdit's quote and whitespace helpers to
`shared/text/` (only FileEdit uses them, so `shared/` would gain a FileEdit subsystem).

**Evidence:** the round's plan (`sprightly-humming-aurora`); every file touched
was covered to ≥70% first, each cover suite with a break-probe spec that goes all red. Open bugs
found on the way: [[slice-ownership-cover-latent-bugs-2026-12-14]]. `shared/errorLogSink.ts`
became single-owner (platform) when `sinks.ts` moved and has no test yet, so it waits for the
follow-up.
