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
