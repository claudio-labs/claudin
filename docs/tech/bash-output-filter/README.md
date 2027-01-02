# Bash output filter: the design

**Status:** current since 2027-01-01. What a user sees is in [`docs/features/bash-output-filter.md`](../../features/bash-output-filter.md).
**Scope:** `src/tools/shared/outputFilter/Bash/`, called by the Bash, Git and Container tools, by TaskOutput, and by the notice that a background run ended.

The model reads the output of the command it wrote, less what says nothing about the run. Nothing here may change a command, reword an output or answer in its place, and the one thing that removes an answer, the cut, says so and names the file that has it all.

## What it replaced

106 filters, one per command, written between May and December 2026 ([their plan](../../archive/plans/bash-output-filter/README.md)). Each was free to run another command, cut, reword, or print a verdict. Asked with the output of real commands, they lost answers:

- `docker ps -aq` with three containers gave `No matching containers.`, and a `make test` that ran nothing gave `make: ok`.
- A `git diff` past 6,000 characters came back as a table of counts. In 25 days that happened 65 times, and the model asked for the diff again after 50 of them.
- A failing run behind `| tail -5` read as a success. In the same 25 days a pipe hid 409 failures, and 134 of them had no sign in the text.

On 35 captures of real runs the old filters took 56% of the characters, answers included, and the table takes 46%.

## The way of a result

```
the command, as written
  │
  ├─ it failed ────────── equal lines folded, the rest as printed
  ├─ it is a read ─────── as printed (a diff names each file once, matches are grouped by file)
  └─ any other
       progress of a known command    progress.ts   or the user's own filter
       what git and gh say twice      noise.ts
       colors, equal lines, matches   floor.ts
       one cut, past 15,000 chars     cutShape.ts   → the whole output saved, its path in the first marker
```

| Module | What it answers |
|---|---|
| `index.ts` | The order above. Any exception gives the raw output back. |
| `readLane.ts` | Did the command only show what the model asked to read? Over `fileReadShape.ts` (files, diffs) and `lineBound.ts` (slices the command sized). |
| `progress.ts` | Which lines of a known command are progress. |
| `noise.ts` | What any output says twice, and the texts known word for word. |
| `floor.ts`, `cutShape.ts`, `pipeline.ts` | What is safe on output nobody has looked at, and where the cut falls. |
| `registry.ts`, `userFilters.ts`, `markers.ts` | The filters of the user's own, and the tag their result comes in. |

Three things around it belong to the Bash tool: `runShellCommand.tsx` saves the output that was cut, `commandSemantics.ts` (`hiddenPipeExit`) finds the failure a pipe hid, and `shellToolResultMappers.ts` says it. For a run that ended in the background `LocalShellTask.tsx` asks the same, and puts the output in the notice when it is short (`describeOutput`). What a program prints goes there escaped: the notice reaches the model inside a system reminder, and `-p` reads its fields by their tags.

## Adding a row to the table

A row is a command and the patterns of its progress lines. It has no way to do anything else, which is the point.

1. Take a capture of a real run into `__fixtures__/samples/`.
2. A line is progress when the end of the output says all that it did. These are not: an answer (what `rsync` sent), what was skipped or not run, a warning, where a build put its output, what a program prints once it runs (`cargo run`, `docker logs`).
3. Add the capture to `reductionFloors.test.ts` with the lines that have to stay, and what looks most like progress but is not to `progress.test.ts`.
4. `scripts/verify/regex-redos-scan.test.ts` times every pattern on a long line.

Before adding one, count what it would save: `scripts/bench/tokens/extract-bash-corpus.ts` collects the outputs of your own sessions. Of 17,394 commands in 25 days of one contributor's, 13 were a plain run of a program in the table, since a model pipes its runs into `tail`. Some 85% of the characters came from commands that read files, diffs and searches, which no row may touch.
