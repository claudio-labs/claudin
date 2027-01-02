---
name: workflow-runs-dir-left-in-every-cwd
description: Every folder a session enters gets an empty .claudin/workflows/.runs; reading creates it; open
type: project
paths:
  - "src/tools/AgentWorkflow/paths.ts"
  - "src/tools/AgentWorkflow/runStore.ts"
  - "src/agent/ui/workflows/WorkflowRunStatusLine.tsx"
---

**Symptom:** once a `cd` has moved the session into a folder, that folder holds an empty `.claudin/workflows/.runs`. One
Mac had ten on 2026-12-30: in `scripts/migrations/probes/`, in the team memory folder, in `src/tools/FileReadTool/` of a
worktree. git lists no empty folder, so nothing shows them, and they land in any repository a user opens. One left in
`src/tools/` turns `moduleBoundaries.test.ts` red in this repository ("every directory under src/tools/ holds a tool"), and
`git status` is clean (2027-01-01): `rmdir` the three levels.

**Where:** `getWorkflowsDir` and `getWorkflowRunsDir` (`src/tools/AgentWorkflow/paths.ts`) answer for the current cwd
and call `mkdirSync` on the way. The footer's `WorkflowRunStatusLine` calls `listRuns()` every second, so the first tick
after a move makes the folders. It also adds `**/.claudin/workflows/.runs/` to the user's global gitignore, once.

**Repro:** in the REPL, run a Bash `cd` into a subfolder and look for `.claudin` there. The ten were found, not made on
purpose; the way from the tick to the `mkdir` is read in the code.

**Status:** open, 2026-12-30.

**Why not fixed:** noticed during memory work. `listRuns` already reads a missing folder as no runs, so creating it can
wait for the first run that is saved.
