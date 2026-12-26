---
name: collapse-standard
description: Every folding tool has a lane, a part, a phrase and a /config box; failures never fold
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
replaces "Collapse edits". Three rules hold for every kind:
- **While a call runs, the group shows that call**: `Running the test suite · 12s`,
  its command under it, then the last line it printed. Between calls, and once
  finished, the group says what was done: `Read 2 files, ran 3 shell commands`.
- **What the folded line would hide keeps its row**: a failed call, whatever its
  tool; a wait or a Git watch that gave up or was stopped; a command sent to the
  background.
- **A call that draws nothing does not split a group** (`SILENT_TOOLS`: the Task*
  tools, ToolSearch, ListWorkflows). It is not in the group's messages either.

`verbose` and ctrl+o fold nothing, and a group opened by a click draws the messages
it folded with `<Message>`. There is no second drawing of a tool call to keep in step.

**Why:** the user's call (2026-12-25), from a screenshot of a running Bash row. Bash
already folded, but only under fullscreen, so an inline user never saw it; each
tool had its own exception about failures, with no reason recorded for Bash's.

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
- **The clock starts at the call's first tick, not at its row.** A call can sit there
  waiting for permission, and it is not running yet.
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
- **A failure count on the group's line** (`Ran 4 shell commands, 1 failed`). The error
  would still be a ctrl+o away, and 2.7% of Bash calls fail, so groups rarely split.
- **A per-lane `breaksOutOnError`.** It existed; one rule for all replaced it.

**Evidence:** probes `collapseLive.json`, `agentViewTranscript.json`, `collapseTools.json` and
`gitToolCollapse.json`
in `scripts/migrations/probes/`; a scripted session watched live in both renderers.

Details per lane: [[git-tool-collapse]], [[mcp-calls-collapse-with-clock]],
[[collapsed-writes-one-line]].
