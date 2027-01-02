# Bash Output Filter

Everything a command prints goes into the model's context, and is paid for again on every turn after it. Much of it is there for a person watching a terminal: a line for each package, columns lined up, a file named three times. Claudin takes that out before the model reads the result, and nothing else.

**On by default. No configuration required.**

## The rule

- **The command runs as the model wrote it.** No flag is added to it, no limit, no other format.
- **Only what says nothing about the run leaves**: progress, alignment, a value the output says again.
- **An answer is never reworded.** No verdict stands in for an output: `docker ps -aq` gives the ids.
- **A failure keeps every line**, its progress too.
- If progress is all a command printed, it comes back as printed.

## What leaves

### The progress of a known command

Claudin knows the lines some commands print while they work. Once the command has succeeded, the end of its output says all that they did.

| Commands | Lines that leave |
|---|---|
| `npm`, `pnpm`, `yarn`, `pip`, `uv`, `bundle`, `composer` | one for each package resolved or downloaded, requests for funding, notices of a new version of the tool |
| `cargo`, `go`, `gradle`, `mvn`, `swift`, `xcodebuild`, `pio` | one for each dependency or file compiled, downloads, Gradle tasks already up to date |
| `docker`, `podman`, `terraform`, `tofu` | layers transferred or cached, `Creating` ahead of `Created`, state refreshes |
| `bun test`, `jest`, `vitest`, `mocha`, `playwright test`, `pytest`, `cargo test` | one for each test that passed, when it says how long it took; rows of dots |
| `pre-commit`, `rubocop` | one for each hook that passed, the list of new cops |
| `wget` | name lookups and the dots of the download |

What was skipped or did not run stays, and so does the count at the end. So does what a program itself prints: after `cargo run`, under `docker logs` or `docker run`, from `wget -O-`.

**Before**
```
bun test v1.5.0 (9f27a12)

src/shared/data/hash.test.ts:
✓ hashes a string [0.82ms]
✓ returns consistent results [0.11ms]
✓ handles empty input [0.09ms]
» skips on Windows

 3 pass
 1 skip
 0 fail
Ran 4 tests across 1 file. [48.00ms]
```

**After**
```
src/shared/data/hash.test.ts:
» skips on Windows

 3 pass
 1 skip
 0 fail
Ran 4 tests across 1 file. [48.00ms]
```

In a chain such as `cd app && npm ci && npx jest`, every step has to be in the table or print only a label. Next to any other program the output is left alone, since nothing says which of them printed a line. A test reporter the model asked for (`--verbose`, `--reporter`) is left alone too.

### What `git` and `gh` print for a person

| Printed | What the model reads |
|---|---|
| ` src/api/client.ts                \| 12 ++++++++----` | ` src/api/client.ts \| 12 +-` |
| `   1a2b3c4..5e6f7a8  main       -> origin/main` | `   1a2b3c4..5e6f7a8 main` |
| `lint  pass  41s  https://github.com/acme/app/actions/runs/12/job/34` | `lint  pass  41s  runs/12/job/34` |
| `diff --git a/a.ts b/a.ts`, then `index …`, `--- a/a.ts` and `+++ b/a.ts` | `diff --git a/a.ts b/a.ts` |
| `Updating files:  12% (2715/22627)`, redrawn up to 100% | its last draw |

A check that did not pass keeps its whole link, and a file that was renamed or changed mode keeps its whole header.

### In any output

- Color codes, and blank lines ahead of the first word.
- A line printed many times in a row: it is there once, with `(×N)`.
- The file name on each line of a search: matches are grouped under it, and none is dropped.

## What comes back as printed

- **Reads.** `cat`, `sed -n 10,80p f`, `head -40 f`, `grep -n X a.ts` and chains of them, up to 28,000 characters. A file is given byte for byte.
- **Diffs.** `git diff` and `git show`, up to 28,000 characters, but for the repeated names in each file's header.

## Long output

Up to 15,000 characters a result comes back whole, however many lines it has. Past that, the first 40 lines and the last 60 stay, with the lines around errors and the lines that name a file, and the first cut says where the whole output is:

```
…800 lines omitted… (all 900 in ~/.claudin/projects/…/tool-results/toolu_01.txt)
```

Fewer than 10 lines are never cut, and JSON is not cut at all. Past 30,000 characters a result goes to a file, and the model reads it page by page.

## A command in the background

When a command ends in the background, Claudin tells the model so, and the output comes along when it has up to 2,000 characters, less the same noise. Past that the notice says how large the output is and which file has it. There is no need to send the output to a log.

## A failure behind a pipe

A pipe ends with the status of its last command, so `make test | tail -5` succeeds when the tests fail. Claudin says so under the output:

```
Exit code 2 from `make test`, behind the pipe.
```

A command that ends in the background is judged the same way: it failed, with exit code 2. Nothing is said of a search that found nothing, of a `find` that could not read a directory, or of a program that `head` cut off. A few programs, such as `jq`, then exit with the code they also use for an error, and Claudin cannot tell the two apart.

The line is about the last pipeline that ran: after `make test | tail -5; echo $?`, the number printed is still the one of `tail`.

## Turn it off

In `/config`, **Bash output filter** turns all of it off, and **Bash output line cap** turns off only the cut. Or in `~/.claudin/config.json`:

```json
{
  "bashOutputFilterEnabled": false,
  "bashOutputFilterCapEnabled": false
}
```

Both take effect on the next command. For one session, as environment variables:

| Variable | Effect |
|---|---|
| `CLAUDIN_DISABLE_BASH_OUTPUT_FILTER=1` | All of it is off. |
| `CLAUDIN_DISABLE_BASH_FILTER_CAP=1` | Nothing is cut. |
| `CLAUDIN_BASH_READ_LANE=0` | A long read is cut like any other output. |

## Your own filters

A filter of yours can do what the built-in rules do not: drop lines that matter to others, cut, replace, or answer in place of the output. Create `~/.claudin/bash-filters.json`:

```json
{
  "filters": [
    {
      "name": "my-tool",
      "matchCommand": "^my-tool\\b",
      "stripLinesMatching": ["^Fetching ", "^Resolving "],
      "maxLines": 50
    }
  ]
}
```

| Field | What it does |
|---|---|
| `matchCommand`, `matchCommandReject` | Which commands it is for. Runners and variables in front are left out first: write `^my-tool`, not `^npx my-tool`. |
| `stripAnsi`, `collapseRuns`, `collapseDigitTemplates`, `dedupGlobal` | Drop colors, fold equal lines, fold lines that differ only in numbers, drop lines seen before. |
| `stripLinesMatching`, `keepLinesMatching`, `replace` | Drop lines, keep only some, rewrite text. |
| `truncateLineAt`, `headLines`, `tailLines`, `maxLines` | Cut lines, or the middle of the output. |
| `matchOutput`, `onEmpty` | A message in place of the output, or of an empty one. |

When it shortens an output, the result comes in a tag, `<bash-output-filtered lines="12/340" reduction="88%">`, which tells the model that lines are missing. Your filter takes the place of the table of progress for that command, and applies when the command runs alone or in a chain. Behind a pipe (`my-tool | tail -20`) it does not apply: the pipe already says what to show.

Patterns that could hang on a long line are refused. To keep your filters in the file but off, set `"bashOutputFilterUserEnabled": false`.
