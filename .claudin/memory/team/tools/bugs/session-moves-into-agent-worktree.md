---
name: session-moves-into-agent-worktree
description: "A background agent's own worktree becomes the main session's directory when the agent ends"
type: project
paths:
  - "src/vcs/git/worktree/followWorktree.ts"
  - "src/sessions/rerootSession.ts"
---

**Symptom:** the main session works in a worktree. Each time a background agent launched with `isolation: "worktree"` ends, the
environment notice names the AGENT's worktree as the primary working directory, and every Bash call is reset to it. A `cd`
back lasts one command, and the reset line still says "this session works in the worktree <the old one>", so the two places
disagree. A relative path or a bare `git status` then reads the agent's tree, with its uncommitted prototype.

**Where:** not traced. [[worktree-session-follows-shell]] says the worktrees of sub-agents are never entered this way.

**Repro:** 5 of 5 such agents on 2027-01-01, on the installed v1.2.11, with eight of them running. Not tried on `main`.

**Status:** open, 2027-01-01.

**Why not fixed:** met in the middle of other work. Until then use absolute paths and `git -C <tree>` after such an agent ends.
