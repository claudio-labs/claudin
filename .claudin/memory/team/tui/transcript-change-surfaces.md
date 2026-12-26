---
name: transcript-change-surfaces
description: Eight views a transcript change breaks unseen, from the sub-agent view to a mid-turn prompt
type: project
paths:
  - "src/agent/ui/messages/**"
  - "src/agent/ui/Messages.tsx"
  - "src/agent/ui/MessageRow.tsx"
  - "src/agent/tools/collapseReadSearch/**"
---

A change to how the transcript draws or folds tool calls has to be checked in these views, not only at the
prompt and under ctrl+o after the call ends:

- **A sub-agent's conversation.** Its results carry no `toolUseResult`, only the result text, and the view gets
  the main thread's in-progress set and loading flag. A renderer that reads only the structured result draws
  nothing, and a call with no result yet reads as done.
- **Verbose and ctrl+o while a call runs.** The output and the clock come from progress messages.
- **A prompt typed mid-turn.** Deferred past the whole group, it lands below the commands that ran after it.
- **A background command.** It has a result at once and is not finished.
- **A wrong-typed input**, such as an array where a string goes. A throw while drawing brings up Ink's error
  screen, which ends the session.
- **A long multi-line command**, such as a 60-line heredoc, wherever the command is shown while it runs.
- **Fullscreen transcript search.** A folded group returns no text to it.
- **A result that is no error and still means failure**: a Git watch that stalled, a wait cut short.

**Why:** PR #438 (fold Bash, Git and WaitFor inline) had green CI, 43 break-probes, a replay of 243 transcripts
and a live check of the prompt and ctrl+o. On 2026-12-25 two independent reviews still found every one of these
broken. Each lives outside the code being changed, and the author's tests covered the view the author had in mind.
All were fixed before the merge.

**How to apply:** add the change to `src/agent/ui/Messages.toolRows.test.tsx`, which draws a whole transcript for
most of these views. For a wide change, render `<Messages>` from the base and from the branch with the same
messages, once per view above, and compare the text.

Related: [[collapse-standard]], [[tool-row-drawn-in-two-places]]
