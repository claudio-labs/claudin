# Worktrees and stacked pull requests

## The session follows its shell

A session works in one checkout. It enters a worktree of its repository when:

- a shell command ends there: `git worktree add ../fix && cd ../fix`, typed by
  you with `!` or run by the model
- `/worktree` or the EnterWorktree tool takes it there

From then on:

- a `cd` to the main checkout lasts one command, and the result says so
- the prompt's badge, the transcript and `/resume` name the worktree and its
  branch
- `claudin -c` and `/resume` go back into it, or say that it is gone
- the directory the session started in stays one it may read and edit
- `.claudin/settings.local.json` is copied in when the worktree has none, so
  the permissions you allowed still hold

To leave, use `/worktree`, `/cd`, or ask the model (ExitWorktree). Removing the
worktree takes the session back to where it started. Worktrees that agents and
workflows make for themselves are never entered this way.

Leaving the CLI only asks about a worktree Claudin created. One that was there
before stays as it is.

`CLAUDIN_BASH_MAINTAIN_PROJECT_WORKING_DIR=1` puts the shell back in the
project directory after every command, so no `cd` enters a worktree.

## What a worktree reads and writes

| | Read from | A new one goes to |
|---|---|---|
| rules, skills, commands, subagents, `AGENTS.md` | the worktree, as its branch has them | the worktree, and the branch's pull request |
| rules, skills, commands and subagents whose directory git ignores | the main checkout, and the worktree for what it adds | the main checkout |
| memory, team memory and subagents' own memory included | the main checkout | the main checkout |

- A skill you edit on a branch is the one that runs there, as soon as the
  session enters the worktree. Subagents (`.claudin/agents/`) are the
  exception: a session keeps the ones it started with.
- What a sparse checkout leaves out is read from the main checkout too. When a
  branch has no commands or no subagents at all, so are those.
- An `AGENTS.md` that git ignores is not read in a worktree.
- A file follows the checkout it is in: a rule or a memory with
  `paths: src/**` applies to `src/` in every worktree.
- Write, Edit and Patch refuse to create a rule or a skill in a worktree when
  git ignores its directory, and name the path in the main checkout. In the
  worktree it would be deleted with it.
- A team memory written from a worktree is in the main checkout's
  `git status`. To send it with the branch, ask for it: it is brought to the
  same path in the worktree, and the main checkout goes back to what git has.
  A change left there blocks the pull that brings the merge. Until then other
  sessions do not have a new memory, and have an edited one as it was.

## /worktree

Lists the repository's worktrees with their branch, uncommitted files, distance
from the remote and any other Claudin session working there.

| Key | |
|---|---|
| Enter | work there |
| N | create one under `.claudin/worktrees/` and enter it |
| Backspace, Del | remove it, after a confirmation; its branch stays |

One with uncommitted files, locked, or in use is refused with the reason.

## Stacked pull requests

Claudin reads [GitHub's stacked pull requests](https://docs.github.com/en/pull-requests/reference/stacked-prs-cli-commands).
The badge shows a pull request's place in its stack, `2/4` with 1 at the bottom,
in the warning colour once the branch below has commits this one lacks.

On a stacked branch, the diff readout and `/code-review` compare with the branch
below instead of the default branch, and the model is told the chain.

`/stack` shows the whole stack. Its actions need the extension:
`gh extension install github/gh-stack`.

| Key | |
|---|---|
| Enter | go to the branch, or to the worktree that has it checked out |
| O | open the pull request |
| R | `gh stack rebase` |
| S | `gh stack sync` |
| P | `gh stack submit --auto` |

The last three say what they do and wait for Enter. A conflict is handed to the
model, which resolves it and does not push.
