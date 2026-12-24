# Plan: group `/resume` by topic

Line numbers refer to `main` at cd18f56b.

## Why

`/resume` orders sessions by status and recency, so sessions about one subject end up scattered.
Grouping by branch or pull request is not enough: one subject often takes several of each. The list
should show sessions by topic, and suggest the topics so nobody has to label sessions by hand.

## What the user gets

`/resume` and `claudin -r` share one screen, so both get all of it.

| Key | |
|---|---|
| Tab | switch between the current list and the topic view |
| Ctrl+G | set the topic of the focused session; empty removes it |
| Ctrl+S | suggest topics for the sessions that have none |

In the topic view, the current session and the open ones stay on top. Below them comes one header per
topic, most recent first, and "No topic" last. The arrows move over sessions only.

A suggestion is never saved unseen. The list shows the sessions that got a proposal under the proposed
headers; Enter saves them all, Esc drops them. Later fixes go through Ctrl+G.

## Decisions

- **A topic is the transcript's existing `tag` entry**, one per session. `saveTag`
  (`src/sessions/persistence/metadata.ts:86`) has no caller in production today, but the tag is already
  re-appended at exit, restored on resume and covered by the list's search.
- **Suggestions take one small-model call** (`queryHaiku`, on the active provider) for up to 100
  sessions. Each line has the title, branch, pull request, stack and first prompt. Sessions that already
  have a topic go in as examples, so names are reused.
- **A stack is a hint, not a rule.** The model is told that sessions of one stack usually share a topic.
  The review covers the cases where they do not.
- **Only inactive sessions of the current repository** are sent. With all projects shown, the suggester
  refuses, so one project's prompts never reach the account used for another.
- **It degrades quietly.** Without `gh`, a network or stack support, it suggests without that signal. If
  the model fails, the screen says so and nothing changes.
- Topic names match regardless of case, in the spelling of the most recent session.

## Traps found on the way

- **mtime** decides the "When" column, the order (`liteMetadata.ts:1037`) and which session `claudin -c`
  opens (`conversationRecovery.ts:562`). Writing to a session that is not the current one has to restore
  it. Renaming from the list has this problem today, so one helper serves both.
- **The `tag` read scans raw text** (`liteMetadata.ts:909`), so a `"tag":"v1.2"` in a tool's input would
  become a topic. Read only lines that start with `{"type":"tag"`, as `project.ts:453` does.
- **`/resume` stops at 50 sessions**: `resume.tsx:192` passes no `onLoadMore`. Groups and search would be
  partial.
- **A failed title generation is saved as "Claudin"** (`sessionTitle.ts:121`). Treat it as no title.
- **The list's `firstPrompt` is really the last prompt** (`liteMetadata.ts:893`). Read the first one from
  the head of the file.
- **A session open in another claudin** must not be written to. Check again when saving, as delete does.

## Rejected

- **Joining sessions by stack, pull request and branch in code before the model call.** It adds a concept
  for what a line in the prompt and the review already handle.
- **Finding the stack through the session's `pr-link`.** Only `gh pr create` writes one
  (`src/tools/shared/gitOperationTracking.ts:225`), so sessions that used `gh stack submit` would be
  missed. One query for the repository's recent pull requests, matched by branch, covers both.
- **Topics saved automatically with the title.** Each session would name its topic without seeing the
  others, which breeds near-duplicates.
- **A sidecar file for topics.** The tag already persists, restores and is searched.

## Steps

One pull request, one commit per step.

1. Read the tag from entry lines only.
2. Keep the mtime when a tag or title is written to another session.
3. Move progressive loading into a hook used by `/resume` and `claudin -r`.
4. Topic view on Tab.
5. Edit a topic with Ctrl+G.
6. Read the repository's stacks in one request.
7. The suggester.
8. Review and save suggestions with Ctrl+S.
9. User documentation in `docs/features/`.

## How it will be checked

- Unit tests for each trap above, plus: an unknown id in the model's answer is ignored, Esc in the review
  writes nothing, and a session opened elsewhere between the suggestion and Enter is not written to.
- Live with `scripts/dev/tui-probe.ts`, on a scratch config directory with more than 50 made-up sessions:
  every key above, in `/resume` and in `claudin -r`, and the same recency order before and after.
- The suggester against a real provider, named in the pull request.
