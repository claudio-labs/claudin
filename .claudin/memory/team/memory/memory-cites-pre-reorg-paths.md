---
name: memory-cites-pre-reorg-paths
description: "A pre-reorg path in a memory is a stale label: find the file by name and fix it in place, no new memory"
type: project
verified: 2026-12-25
---

The 2026-08 reorg moved the source tree and never touched the memories, which are not source. The citations
that say where the code is today were fixed in place on 2026-09-21. What still names an old path is history,
and correct as written.

**Why:** on 2026-09-10, 23 of the 135 team memories cited a directory that no longer existed. Two of the three
duplicate pairs merged that day came from it: a later session met a stale path, wrote a new memory instead of
fixing the old one, and left both to be read.

**How to apply:**
- Look for the file by its name before calling anything gone. `scripts/migrations/reorg/manifest.ts` holds
  every destination, and `git log --follow` works across the move.
- Fix the path in the memory that has it. Two memories that differ only in their paths are one fact: keep the
  one whose paths resolve today, whichever file is newer.
- Read the sentence first. The old path is the point in [[reorg-catch-all-dirs-retired]],
  [[typecheck-backlog-shape]], [[mechanical-rewrites-skip-producers]], [[memory-delta-removed-double-send]] and
  [[worktree-agent-edits-leak-to-main-checkout]]. In [[openclaude-sibling-fork-reference]] and
  [[openclaude-audit-history]] the paths are of their tree, not ours.
- Some memories cite `agent-safety.md`, a rule deleted on 2026-09-24 ([[dogfood-without-repo-steering]]). Its
  break-and-restore method is in `docs/tech/testing/reference.md` and [[break-probe-harness]]; the shared-tree
  and worktree sections are in no rule now.
