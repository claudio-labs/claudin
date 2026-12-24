# Topics in `/resume`

`/resume` and `claudin -r` can show your sessions by topic instead of by date.
One subject often takes several branches and pull requests, and a topic keeps
its sessions together.

| Key | |
|---|---|
| Tab | switch between the list and the topic view |
| Ctrl+G | set the topic of the selected session; an empty one removes it |
| Ctrl+S | in the topic view, suggest topics for the sessions that have none |

The current session and the open ones stay on top. Below them, the topic you
worked on last comes first and the sessions without one come last. A topic is
the same whatever its case, and the search finds sessions by it.

## Suggestions

Ctrl+S asks the small model of your provider, in one request, about the 100 most
recent sessions without a topic. It sends the title, branch, pull request and
first prompt of each, and the ones you already sorted, so that it reuses their
topics. With `gh` installed it also sends which
[stack](worktrees-and-stacks.md#stacked-pull-requests) each branch is in, since
the sessions of a stack are usually about one thing.

The screen then shows only the sessions it would change, under the topics it
suggests. Enter saves them all and Esc drops them. To fix one, save and use
Ctrl+G.

Suggestions cover the current project only: with all projects on the list
(Ctrl+A), Ctrl+S does nothing but say so. The project is its folder and its
worktrees. The list can also show sessions of a folder beside it whose name
starts the same, `app-secrets` next to `app`; those are never sent, and Ctrl+G
still names them.

## Where a topic lives

A topic is a `tag` entry in the session's own transcript, so it goes away with
the session. Setting one does not change the session's date or its place in the
list, and a session open in another claudin is left alone.

Naming a session, with a topic or with Ctrl+R, does not count as using it. Old
sessions are still removed `cleanupPeriodDays` after their last use, 30 days
unless you set it.
