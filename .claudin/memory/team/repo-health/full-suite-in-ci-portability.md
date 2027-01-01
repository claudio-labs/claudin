---
name: full-suite-in-ci-portability
description: "Red only in CI: triage in five steps, then the leaks and timing traps that caused it before"
type: project
---

CI (`.github/workflows/pr-checks.yml`) has run the full `bun test` on every PR and main push since 2026-07-08, and the
release run repeats it in its `validate` job (the same workflow since 2026-12-31, a serial `bun test` before).

**Since 2026-12-31 every file runs isolated** (`bun run test` is `bun test --isolate`, on Bun 1.5.0), in the PR, in the
release and locally. A leak from one file into another, as in steps 2 and 4 and in most of the list below, now needs a
bare `bun test a b`. What still crosses files is the disk: a `test:parallel` worker's config dir. Timing, PATH and
toolchain causes hold as before.

**Why:** a test red only there is nearly always one of three things: state a neighbour left behind, a time budget the
runner does not meet, or a tool that only one of the two machines has. The general rule is in
`.claudin/rules/testing.md` § "Process-global state a test file must put back". Each case so far, with its repro and its
fix, is in [[full-suite-in-ci-history]].

**How to apply:** triage, cheapest first:
1. Compare the failing names with main's latest run (`gh run list --branch main`). The same names are main's; if main is
   green on the same base, the PR owns them. Run `bun install` after a dependency merge before trusting a local full run.
2. Set the leaked global by hand instead of recreating the order: `CLAUDIN_SIMPLE=1 bun test <victim>` reproduced 14
   failures by name (2026-09-02).
3. `CI=1` shows the VCR arm: `src/providers/vcr.ts` throws `Fixture missing` only there.
4. Replay CI's order: read it from the log's `##[group]src/…` lines, pass the files in that order (bun 1.3.11 keeps it),
   then halve them. Grep `mock.module(` for every module on the failing path first. A guessed precondition only proves
   the guess (#396): prove the fix by loading the real leaker before the victim.
5. `env PATH=/usr/bin:/bin $(which bun) test <file>` shows a dependence on a tool only you have.

**Leaks seen:** `STATE.modelStrings` filled under another provider; `hooksConfigSnapshot`, `execa`, the image processor
and `src/shared/debug.ts` left mocked; `getIsGit` memoized outside a repo; the shared persistent shell's cwd; config
listeners a reset did not notify. Restore a `mock.module` from a plain snapshot, never from the live `import * as` view.

**Timing seen:**
- A new test file moves the others between workers, so a tight test can land beside a heavy one and stay red on every
  re-run (#437).
- Never assert how many polls fit in a budget, and never act at a fixed delay past a threshold: poll for the state.
- A test that spawns a process, a toolchain, `pwsh` or a scripted session names its own long timeout.

**Order seen, still open (2026-12-31):** `src/tools/GrepTool/GrepTool.queries.test.ts`, "each query is the Grep it
stands for, under its own header", compares the text of two ripgrep runs, and ripgrep gives the files in no fixed order.
It was the one red test of the whole suite on #449, which touches no Grep file: same lines, two files swapped. On a Mac
it fails about 1 run in 4. Re-run the job; the fix is for the test to compare the lines sorted.

**Only on the runner:** it has `pwsh` and no `lua`; `~/projects/claudin`, which the REPL harness pins as cwd, does not
exist there; a fresh `GOCACHE` compiles the standard library first. CodeQL fails a PR on test code too:
`gh api 'repos/claudio-labs/claudin/code-scanning/alerts?ref=refs/pull/N/head&state=open'`.

CodeQL fails a PR on workflows as well, and there it goes by names. A reusable workflow that checked out
`${{ inputs.ref }}` got one "cache poisoning" alert per later step (14 on #448, 2026-12-31): the rule takes any field with
`ref`, `head` or `branch` in its name for code from outside. Only someone with write access can start those workflows, so
it was a false alarm. Naming the input `tag`, which is what a release passes, ended it, and the bot closed its comments.

Linux refuses a single argument of 128 KB or more, and macOS takes it. A test that gave `bash -c` a script of 800
generated commands was red only there (2026-12-31): every case wrong at once, in 54 ms, because the shell never started
and `spawnSync` does not throw. Put such a script in a file.

The reverse, red only on a Mac, is [[mac-local-test-runs]].
