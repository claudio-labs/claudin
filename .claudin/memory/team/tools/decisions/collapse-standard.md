---
name: collapse-standard
description: Every folding tool has a lane, a part, a phrase and a /config box; a failure folds, counted in red
type: project
scope: agent/tools (collapsed group), agent/ui/messages
impact: functional
paths:
  - "src/agent/tools/collapseReadSearch/**"
  - "src/agent/tools/collapseTools.ts"
  - "src/agent/ui/messages/collapsedParts.ts"
  - "src/agent/ui/messages/liveCall.ts"
  - "src/agent/ui/messages/LiveCallBlock.tsx"
  - "src/agent/ui/messages/CollapsedReadSearchContent.tsx"
  - "src/agent/ui/Message.tsx"
  - "src/platform/settings/ui/CollapseToolsPicker.tsx"
---

**Decision:** Bash, Git and WaitFor fold by default in both renderers, like reads
and edits. `/config` → "Collapse tools" has one checkbox per kind of action and
replaces "Collapse edits". Four rules hold for every kind:
- **An open group shows one call**: the one that runs (`Running the test suite · 12s`,
  its command under it, then the last line it printed) or, until the model starts
  another, the last that ended: the same block, dim, with how it ended (`· 45s · done`,
  `· failed` in red). What was done, `Read 2 files, ran 3 shell commands`, waits for the
  group to finish.
- **A failed call folds, and the line ends with how many did** (2026-12-31), in red:
  `Searched for 1 pattern, ran 2 shell commands · 1 failed`. The error is a ctrl+o away.
- **What the folded line would hide keeps its row**: a call the user refused or
  interrupted, or that a rule, a hook or the classifier did not let run; a wait or a Git
  watch that gave up or was stopped; a command sent to the background.
- **A call that draws nothing does not split a group** (`SILENT_TOOLS`: the Task*
  tools, ToolSearch, ListWorkflows). It is not in the group's messages either.

`verbose` and ctrl+o fold nothing, and a group opened by a click draws the messages
it folded with `<Message>`. There is no second drawing of a tool call to keep in step.

**Why:** the user's call (2026-12-25), from a screenshot of a running Bash row. Bash
already folded, but only under fullscreen, so an inline user never saw it; each
tool had its own exception about failures, with no reason recorded for Bash's.
Until 2026-12-31 a failed call kept its row, so that its error showed. The user asked for
the count instead, from a screenshot.
Until that same day the counts also showed between calls, with the last command under them.
The user read `Ran 2 shell commands… ⎿ $ npm test` as a command still running, and most
of a turn is spent there, with the model thinking.

**What changes for a teammate.** To make a tool fold, add four things:
1. its id and an example in `COLLAPSE_TOOLS` (`collapseTools.ts`);
2. a lane in `collapseReadSearch/lanes.ts`: how a call counts, its ⎿ hint, what its
   result adds;
3. a part in `collapsedParts.ts`: what the finished line says;
4. `getActivityDescription` on the tool, an -ing phrase. If a call can take long, also
   a progress tick, read in `liveCall.ts`.

`collapseReadSearch.test.ts` ("the standard every kind follows") keys its sample calls
by those ids, so tsc fails until a new kind has one, and the suite then checks the
rules for it.
- **The left of the line is what was tried, the right is what went wrong.** A failed call
  is in both. An edit's part says which files were written, so a failed one is only on the
  right. The failures are one count, the user's pick over one per kind: `2 failed`. It says
  `1 edit failed` when edits are all that failed, or it would blame what is on the left.
- **Not every `is_error` is a failure** (`endingOf` in `messageGuards.ts`). In 30 days of
  one user's sessions, 708 results were errors: 64 refused by a rule, a hook or the
  classifier, 79 stopped by the user, and 74 calls that never ran because an earlier one of
  their response failed. Those, and what a Git batch never got to, are `skipped`: counted
  as failures, one red test before two commits read as three.
- **What stopped a call is recorded on its result message.** The text does not tell: each
  tool puts an abort in words of its own (an MCP call says `user-cancel`), so `runToolUse`
  sets `interrupted` for all of them. A tool that refuses a call itself, before the
  permission step, has to say it was a rule, or the refusal counts as a failure:
  `deniedBy` from `validateInput` (Read, Edit, Write), `denied` from `resolveInput` (Git's
  `checks`).
- **And not every failure is an `is_error`** (`quietFailure.ts`): a command whose exit code
  a pipe hid, an edit whose `then` did not pass, a patch that landed in part. They count as
  `failed` too. In those 30 days a pipe hid 316 failures of Bash, next to the 340 that
  came back as errors, and 141 of 592 `then` came back red.
  A `then` with no exit code was interrupted or went to the background, where it can still
  pass: it stops the response chain and is no failure here.
- **A call the model is still writing is not shown.** Its input is `{}` until it is whole, so
  all there would be to say is "Running command"; the spinner names the tool meanwhile.
- **The clock starts at the call's first tick, not at its row.** A call can sit there
  waiting for permission, and it is not running yet. It stops at the result, not at the
  last tick, or it would go back a second as the call ends.
- **A lane gets the input as the model wrote it.** It can be half-streamed, or of the
  wrong type until validation refuses it. A throw there takes the whole transcript
  down: `WaitFor({"command": ["gh", "pr"]})` did, before the merge.
- **A sub-agent's messages carry no `toolUseResult`** (`toolExecution.ts`), only the
  text the model read. `ToolOutcome` has both; a rule that reads only the first one is
  blind in an agent's view. `waitEnding`, `ranInBackground` and `gitGaveUp` read either,
  each beside the tool that writes the text. `renderToolResultText` draws such a result
  when the text itself is too much (a Read).
- **`laneFor` says what a call is; the setting is asked once, in
  `collapseReadSearchGroups`.** A sub-agent's progress line uses the first, so it does
  not change with `/config`.
- **A prompt typed mid-turn ends the group before it.** Behind the group it would read
  as if it came after the commands that answered it.
- **The config stores what is left OUT** (`uncollapsedTools`), so a kind added later
  folds for everyone. `collapseEditTools` and `collapseFileWritesEnabled` are read until
  the picker's first save drops them.
- **A memory write folds when the tool that makes it does** (the user's call, 2027-01-01). It
  has a lane of its own, because it counts memories and not files, and it takes the checkbox
  of Edit, Write or Patch. Before, it had none: with Patch unchecked, a Patch to four memories
  still read `Wrote 4 private memories`, with no file named and no diff.
- **Edits sent in one response fold together, each in its own lane.** With the first one's
  lane for all, a memory at the front of the batch hid the source file edited after it.
- **Bash asks the model for its `description` in the -ing form**, because the TUI shows
  it as written. WaitFor asks for 3 to 5 words that read after "Waiting for".
- `/export` folds nothing (`foldTools={false}`): a file has no ctrl+o.
- **Ctrl+O in an agent's view shows that agent's conversation**, not the main one.
- **Spelled out, a group still counts as one row of the inline list's 200**, up to 1,000
  rows in all (`computeSliceStartOf`). Counted by call, ctrl+o then ctrl+e reached half
  of a long session; with no bound, a run of 2,000 calls took 700 ms to redraw under
  `verbose`.
- **A tick replaces the last one of its call wherever messages are kept**
  (`appendMessage`): the REPL's array, an agent's task, a teammate's list of 50, which
  a minute of ticks used to empty.

**Rejected:**
- **Conjugating the old descriptions** ("Show" → "Showing") with a verb table. It covers
  only the verbs in it, and the model can write the form itself.
- **A per-lane `breaksOutOnError`.** It existed; one rule for all replaced it.

**Evidence:** probes `collapseLive.json`, `collapseFailures.json`, `agentViewTranscript.json`,
`collapseTools.json` and `gitToolCollapse.json`
in `scripts/migrations/probes/`; a scripted session watched live in both renderers.

Details per lane: [[git-tool-collapse]], [[mcp-calls-collapse-with-clock]],
[[collapsed-writes-one-line]].
