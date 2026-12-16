---
name: full-suite-flakes-kimi-refresh-loadagents-order
description: "Full-suite-only flake 12-09: two concurrent kimi refreshes reached the mocked fetch twice; open"
type: project
paths:
  - "src/providers/oauth/kimiCredentials.test.ts"
  - "src/tools/AgentTool/loadAgentsDir.cover.test.ts"
---

**Symptom:** a local full `bun test` on 2026-12-09 (branch `fix/use-input-stale-handler`, PR #397, 23,030 tests) showed 3 fails. One was the expected worktree failure ([[team-memory-shell-writes-test-fails-in-worktree]]). The other two came from files the branch did not touch, and both passed when their files were run alone:
- `kimiCredentials.test.ts > concurrent refreshes share a single in-flight request`: `expect(calls).toBe(1)`, received 2. Two parallel `refreshKimiAccessTokenIfNeeded()` calls sometimes both reach the mocked fetch under load.
- `loadAgentsDir.cover.test.ts > getAgentDefinitionsWithOverrides over real .claudin/agents fixtures`: tracked in [[loadagentsdir-cover-failedfiles-order-flake]] (sighting, cause and fix live there).

**Where:** the two test files above. The kimi case may be a real dedup race in the in-flight refresh sharing, not only a test problem. That was not investigated.

**Repro:** a full `bun test` only. Run alone, both files pass.

**Status:** kimi open, not fixed. loadAgentsDir FIXED 2026-12-16 (PR #411), after it reached CI. Neither had shown up in the CI runs on 45f3ed94 (PR Checks green; the release run failed only on SessionsScreen and pwsh, both fixed in #397).

**Why not fixed:** out of scope for #397, which was a CI-unblocking fix. For loadAgentsDir, sorting the received array too is a likely one-line fix.
