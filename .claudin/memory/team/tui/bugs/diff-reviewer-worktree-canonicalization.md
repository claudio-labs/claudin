---
name: diff-reviewer-worktree-canonicalization
description: "/diff groups a worktree under its main repo; known limitation, deferred 2026-06-18; #341 `x` refuses"
type: project
paths:
  - "src/vcs/diff/revertHunk.ts"
  - "src/vcs/diff/ui/DiffDialog.tsx"
---

**Symptom:** The `/diff` reviewer's multi-repo grouping does NOT treat a git worktree as its own project.

**Where:** Both root-resolution paths — `resolveWorkspaceRoots` (cwd + `/add-dir`) and `findNestedGitRoots` (nested discovery) — pass each root through `findCanonicalGitRoot`/`resolveCanonicalRoot`, which maps a worktree (`.git` is a file → follows `gitdir:`→`commondir`) to the MAIN repo root. So a worktree as cwd/add-dir is diffed via `git -C <mainRepo>` (shows the main checkout's changes, labeled with the main repo's basename), and multiple worktrees of the same repo dedupe into ONE group.

**Repro:** Verified empirically 2026-06-18 (temp repo + `git worktree add`: `canonical(wt-feature) → .../main`).

**Status:** **Write-side consequence (2026-11-08, PR #341):** the deferral stopped being display-only once `/diff` could write. The review's bug agent proved that `x` (hunk revert) started in a worktree session ran `git apply -R` in the MAIN checkout, overwriting another checkout's uncommitted work. The chosen fix was not to un-canonicalize but to refuse: `worktreeShadowedRoots` (`src/vcs/diff/revertHunk.ts`) makes `x` decline inside a worktree, pinned by `revertHunk.worktree.test.ts`. Whoever fixes the grouping should diff and revert against the worktree's own `findGitRoot` and then lift that refusal ([[plandex-ports]]).

Since #444 (2026-12-30) the screen says whose changes it lists: `source: main checkout, not its worktrees`, and `The main checkout is clean`. The refusal of `x` is too wide in one case, on `main` too: a session in the main checkout, with one of its own worktrees added by `/add-dir`, cannot revert its own hunks and reads "not this worktree" (proved by a review of #444).

**Why not fixed:** Canonicalization is intentional for project IDENTITY (shared config/memory/agent state across worktrees) and `resolveCanonicalRoot` carries security validation. The user reviewed the trade-off and chose to leave it as-is for now — independent nested repos (each its own `.git` directory, e.g. the aargau-*/business monorepo) are the real use case and work fully.

**How to apply:** Don't "fix" worktree grouping casually — it's a deliberate deferral, not a bug. If asked to make worktrees distinct groups, use the real worktree path for the diff `git -C` while keeping the canonical root only for identity; preserve `resolveCanonicalRoot`'s security checks.

The visual/UX features layered on top — colored repo square (`entityColorByIndex`), branch glyph, bold `N files changed` meta, and the Log-tab project selector — are entirely group-source-agnostic (they render from `RepoGroup[]`), so they apply to whatever groups exist regardless of origin.
