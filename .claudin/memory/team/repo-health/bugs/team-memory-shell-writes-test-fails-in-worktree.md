---
name: team-memory-shell-writes-test-fails-in-worktree
description: "Two tests fail in any linked worktree: team dir and agent-memory are the main checkout's; open"
type: project
verified: 2026-12-31
paths:
  - src/tools/BashTool/teamMemoryShellWrites.test.ts
  - src/permissions/filePermissions/internalPaths.test.ts
---

**Symptom:** `a shell write into team memory > the team dir sits inside the working directory, as in a real checkout` fails (expected true, received false), alone and in the full suite.
Since #446 a second one does too: `auto-memory carve-outs > the other internal carve-outs > each writable internal path is allowed under its own reason`.

**Where:** `src/tools/BashTool/teamMemoryShellWrites.test.ts:57` compares `getTeamMemPath()` with `getCwd()`. Memory paths resolve through `findCanonicalGitRoot`, so in a linked worktree the team dir is the main checkout's `.claudin/memory/team`, outside the worktree's cwd.
`internalPaths.test.ts` expects `<cwd>/.claudin/agent-memory` to be the agents' memory, which `getProjectAgentMemoryRoot` now puts in the main checkout.

**Repro:** from `.claudin/worktrees/<name>` (after `bun install` and `bun run build`), `bun test src/tools/BashTool/teamMemoryShellWrites.test.ts`.

**Status:** open, 2026-12-07. A full `bun test` in a fresh worktree off main (22.5k tests) had this as its only failure not caused by the branch under test.
On 2026-12-31 both failed in a detached worktree of `46ef7e2b` with nothing changed in it.

**Why not fixed:** a test-environment assumption, not a product bug; noticed while verifying an unrelated branch. Treat it as expected when comparing worktree failure names against main.
