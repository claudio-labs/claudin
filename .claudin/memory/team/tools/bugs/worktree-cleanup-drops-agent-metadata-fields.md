---
name: worktree-cleanup-drops-agent-metadata-fields
description: "Open 12-16: unchanged-worktree cleanup rewrites agent metadata without readOnly/effort/toolFilter"
type: project
paths:
  - "src/tools/AgentTool/agentRunPrep.ts"
  - "src/sessions/indexing/agents.ts"
---

**Symptom:** an agent spawned with `isolation: 'worktree'` that leaves its worktree unchanged gets its
metadata rewritten as `{ agentType, description }` only. A resume then reads no `readOnly`, no
`effort` and no `toolFilter`. A `readOnly: true` agent never changes its worktree, so it always takes
this path and comes back from a resume with its write tools.

**Where:** `cleanupWorktreeIfNeeded` in `src/tools/AgentTool/agentRunPrep.ts` (~line 302) writes the
two fields; `runAgent.ts` (~line 894) wrote all of them; `resumeAgent.ts` reads `readOnly` and
`effort` (~line 66, 223) and `toolFilter` (~line 195).

**Repro:** not run. Read from the code on 2026-12-16 while fixing the write-order race (PR #411).
`AgentTool.call.cover.test.ts > worktree isolation > an unchanged worktree…` pins the dropped
`toolFilter`: its `waitFor` uses `!m.toolFilter` to tell the cleanup's write from runAgent's.

**Status:** open. PR #411 made the writes land in call order (`writeAgentMetadata` queues per agent);
the fields are still dropped.

**Why not fixed:** out of the CI-speed PR's scope. The fix is to rewrite the metadata minus
`worktreePath` (read it inside the same queue, or pass the launch fields to the cleanup), and to flip
that test's `toolFilter` pin on purpose.
