---
name: team-memory-shell-writes-test-fails-in-worktree
description: teamMemoryShellWrites.test.ts "the team dir sits inside the working directory" fails in any linked git worktree (.claudin/worktrees/<name>) because team memory resolves to the canonical checkout, not the cwd — the only full-suite fail in a fresh worktree on 2026-12-07
type: project
paths:
  - src/tools/BashTool/teamMemoryShellWrites.test.ts
---

**Symptom:** `a shell write into team memory > the team dir sits inside the working directory, as in a real checkout` fails (expected true, received false), alone and in the full suite.

**Where:** `src/tools/BashTool/teamMemoryShellWrites.test.ts:57` compares `getTeamMemPath()` with `getCwd()`. Memory paths resolve through `findCanonicalGitRoot`, so in a linked worktree the team dir is the main checkout's `.claudin/memory/team`, outside the worktree's cwd.

**Repro:** from `.claudin/worktrees/<name>` (after `bun install` and `bun run build`), `bun test src/tools/BashTool/teamMemoryShellWrites.test.ts`.

**Status:** open, 2026-12-07. A full `bun test` in a fresh worktree off main (22.5k tests) had this as its only failure not caused by the branch under test.

**Why not fixed:** a test-environment assumption, not a product bug; noticed while verifying an unrelated branch. Treat it as expected when comparing worktree failure names against main.
