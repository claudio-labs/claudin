---
name: worktree-reads-config-shares-memory
description: A worktree has its branch's rules and skills, and the main checkout's memory (12-30)
type: project
scope: memory (instructions, memdir), skills, sessions, tools/AgentTool
impact: functional
paths:
  - "src/vcs/git/checkouts.ts"
  - "src/vcs/git/ignoredPaths.ts"
  - "src/memory/instructions/worktreeConfig.ts"
  - "src/agent/attachments/memory.ts"
  - "src/skills/skillChangeDetector.ts"
  - "src/tools/AgentTool/agentMemory.ts"
---

**Decision:** (user, 2026-12-30) what git tracks follows the branch, what is learned is shared. In a worktree the
rules, skills, commands and instructions are the worktree's, also when the session entered it with a `cd`. Memory,
team memory and subagents' own memory are the main checkout's, read and written.

**Why:** the user asked whether both hold inside worktrees. Memory was in the right place and did not work there: 113
of this repository's 115 `paths:` memories never attached in a worktree, 0 in 6 sessions against 16 of 16 in the main
checkout. A skill edited on a branch ran as the main checkout had it. A rule with a `**/` glob loaded twice.

**What changes for a teammate:**
- `src/vcs/git/checkouts.ts` answers which checkout a path is in and its place in the main one. Code that joins
  `.claudin/` to a root by hand is how each of these bugs was written. A file in a submodule or a clone inside a
  worktree follows the worktree's rules (`worktreeAround`), but its own config and memory stay its own
  (`linkedWorktreeOf`).
- A file is matched by its path in the checkout it is in, never by its path from the session's directory.
- When git ignores `.claudin/<dir>`, or a sparse checkout left it out, a worktree reads the main checkout's and adds its
  own to it. When git ignores it, Write, Edit and Patch refuse to create a file there and name the main checkout's path
  (`worktreeConfig.ts`). Workflows are not part of it: they are read from the cwd alone.
- What git ignores is read from git's own files (`src/vcs/git/ignoredPaths.ts`), and git is not started for it. Keep it
  so. The loaders run before the trust dialog, and a repository's configuration can name a program for git to start
  (`core.fsmonitor`). A first version asked `git check-ignore`, and a crafted folder ran its program on the first screen.
  The configuration also says where a list is (`core.excludesFile`), so one on another machine is not opened.
- A team memory goes into a branch's PR by bringing it over and leaving the main checkout as git has it. A copy left
  behind blocks the pull that brings the merge, and a plain move takes an edited memory from every session until then.
  Both were tried on real git.
- `memory: project` of a subagent moved to the main checkout with `memory: local`. What an agent had saved in a
  worktree that still exists stays there, unread.

**Rejected:**
- Reading the main checkout's directory whenever the worktree has none, for rules and skills too. A branch that drops
  its rules would get them back, and the first file created in the worktree would hide all the others. Commands and
  subagents have always had this fallback and keep it: `workflow run --worktree` finds a step's agents that way before
  they are committed (`engine.ts`).
- Asking git, but only once the folder is trusted. Trust is given to one folder and git then ran in another,
  `claudin agents | cat` shows no dialog, and `--agent` is resolved before it.
- Telling the REPL of a move in the middle of it. `/cd` adds the directory it left afterwards, so the commands were read
  without its skills and stayed that way.
- Symlinks from the worktree to the main checkout's directories. A pattern that ends in `/` does not ignore a symlink,
  so it shows up in `git status` and in `git add -A`.
- Team memory on the branch. Other sessions would not see it until the merge.
- Moving the custom subagents of a running session too. Nobody asked, and the list is app state the tools that move a
  session cannot reach. A session keeps the ones it started with.

**Evidence:** `scripts/migrations/probes/worktreeConfig.json`, 74 breaks red. `ignoredPaths.test.ts` holds each answer
against git's own, and 86,400 random cases that are not committed had none different. The built CLI against a local mock,
before and after, in tracked and ignored layouts, nested and sibling worktrees; the TUI in a pty for the `/` list. The system
prompt, the tools and every earlier message stay byte-identical across a `cd`. What a Read attaches took 98 ms in a
worktree of this repository and takes 51, as in the main checkout, whose rules are no longer processed as well.
