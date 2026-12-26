---
name: worktree-session-follows-shell
description: A `cd` into a worktree moves the session there; a `cd` to main lasts one command (#431, 12-24)
type: project
scope: vcs/git/worktree, vcs/stack, sessions
impact: functional
paths:
  - "src/vcs/git/worktree/followWorktree.ts"
  - "src/sessions/rerootSession.ts"
  - "src/vcs/stack/**"
---

**Decision:** (user, merged 2026-12-24 in #431) a shell command that ends in another worktree of the
same repository enters it, as EnterWorktree does. From inside one, a `cd` to the main checkout lasts one
command. What a user sees is in `docs/features/worktrees-and-stacks.md`.

**Why:** measured over 216 transcripts on 2026-12-23. 34 sessions worked in a worktree and only 3 had
entered it with the tool; the rest used `git worktree add` and `cd`. 77 times a session slid back to
the main checkout, for a median of 21 entries, and 12 never returned.

**What changes for a teammate:**
- `rerootSession.ts` is the one place that moves a session's directory. It was written in five, each
  clearing a different list of caches. A new way to move goes through it.
- Worktrees made for sub-agents and workflows are never entered this way.
- A worktree the session did not create is never removed on exit, and the exit does not ask about it.
- The stack is read from GitHub, not from the extension's `.git/gh-stack` file, which does not exist
  for a stack made with `gh stack link` or on another machine.
- "Behind the branch below" is only flagged from the second branch of a stack up. The trunk moves all
  day.

**Rejected:** a summary of `gh stack view --json` in the Git tool (`--short` is already compact).
Out of scope: GitLab and Gitea stacks, and `/security-review`, whose base stays `origin/HEAD`.

**Evidence:** PR #431, one branch and one PR for all five parts at the user's request.
