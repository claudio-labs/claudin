---
name: bash-filter-only-noise
description: Since 2027-01-01 Bash runs as written and loses only noise; a table of 21 rows replaced 106 filters and the tags
type: project
scope: tools/bash/output-filter
impact: functional
paths:
  - "src/tools/shared/outputFilter/Bash/progress.ts"
  - "src/tools/shared/outputFilter/Bash/noise.ts"
  - "src/tools/shared/outputFilter/Bash/index.ts"
  - "src/tools/BashTool/runShellCommand.tsx"
  - "src/platform/tmpdir.ts"
---

**Decision:** (user, 2027-01-01) save tokens by taking out what is verbose and says nothing to the model, and cut no
information. The command runs as the model wrote it. The 106 filters, each free to run another command, cut, reword or
answer in place of the output, became a table: a command and the lines it prints while it works (`progress.ts`).

**Why:** run on the output of real commands, the filters gave false or empty answers. `noiseOnly.test.ts` pins them: `docker
ps -aq` with three containers said there were none, and a `make test` that ran nothing said `ok`. In 25 days (17,394 Bash
calls) a `git diff` came back as a table of counts 65 times and the model asked again after 50, which lost $3.51. A pipe hid
409 failures, 134 of them with no sign in the text.

The money was in what Claudin itself repeats, at Opus 5.6's list price over the same 25 days:

| What the model no longer reads | $ |
|---|---|
| a scratchpad path of 105 characters, now 47 | 20.0 |
| the tags on results | 3.5 |
| the bars and columns of a diffstat | 2.2 |
| the links of checks that passed | 1.8 |
| a diff's header, which names its file three times | 0.8 |
| the refs of a fetch, each named twice | 0.7 |

What came back costs about $2. All of it is under 1% of the spend: some 85% of Bash output is files, diffs and searches
the model asked for. The table itself speaks for 13 of the 17,394 commands, since a model pipes its runs.

**What changes for a teammate:**
- A row can only name lines to leave out. What the end of the output does not say again is an answer: what was skipped, a
  warning, where a build put its output. How to add one: `docs/tech/bash-output-filter/README.md`.
- No result has a tag, a filter of the user's own aside. A cut says so where it fell, and its first marker names the file with the
  whole output: `…73 lines omitted… (all 172 in /path)`. `linesOfCut` (`scripts/bench/tokens/transcriptCorpus.ts`)
  reads that and the tag of older transcripts. In a census the tags end on this date.
- A failure behind a pipe is said under the output: ``Exit code 2 from `make big`, behind the pipe.``
- A user's filter keeps every power it had, but no longer speaks for `cmd | tail -N` or `cmd | cat`.
- Temp paths are `/private/tmp/claude-<uid>/<project, up to 24>-<6 of its hash>/<8 of the session id>`, the outputs of tasks in
  `<that>-tasks`. A session resumed from before names its old scratchpad, where a write asks again.
- Beside progress, the hashes of a diff's `index` line are the one thing left out that the output does not say again.

**Rejected:**
- Fixing the filters one by one: each answer they lost was one the type allowed them to lose.
- A `| cat` or `full: true` hint on a shortened diff: Bash took the `| cat` off and gave the same table again.
- Leaving out text the conversation already showed, about $47 in those 25 days and the largest saving left. The model asked
  for it again, so it is another problem. Not started.

**Evidence:** `noiseOnly.test.ts` and `BashTool.asWritten.test.ts` (red on `main` first), `progress.test.ts`,
`reductionFloors.test.ts`: over some thirty captures the table takes 46% of the characters, the filters took 57%, and the
difference was answers. Break-probes in `noiseOnly.json`.

**Supersedes in part:** [[bash-filter-shape-wontfix]] (there are no specs left to add), [[bash-output-noise]] (`noise.ts` has more
rules) and [[bash-read-lane]] (no `<bash-output-read>`, and any diff with hunks is a read).
