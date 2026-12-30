---
name: mac-local-test-runs
description: Local test runs on a Mac are red on main too; compare failing names with main, one folder at a time
type: project
---

Seen on one Mac from 2026-12-23 to 12-25, bun 1.3.11 (#429, #431, #433, #437). Linux CI passes the same SHAs.

**Why:** dozens of tests fail there on `main` as well, and no whole-suite run in one process finishes. A red
local run says nothing about the branch until `main` is run beside it.

**How to apply:**
- Run one process per folder, on the branch and in a detached worktree of `main`, and answer only for the
  failing names `main` does not have. Build that worktree first: `loginCommand.e2e` needs a bundle.
- Leave the full run to CI, or cut it into blocks: 40 files a process, three at once, each with a `TMPDIR` and
  a `CLAUDIN_CONFIG_DIR` of its own, end in 4 to 6 min. On 12-25 that gave 92 failures, 90 of them alone on
  `main` too; the other 2 need the neighbours of their block, and fail there on `main` as well.
  On 2026-12-30 both trees at once, four processes each, gave 55 failures on `main` and 56 with the
  change. The names differed by three, and all three were flakes.
- `test:parallel` is killed for memory: it goes by `freemem()`, which on macOS leaves out what can be reclaimed
  (it said 0.5 GB with 41% free). `bun test ./src/tools` in one process segfaults (`src/tools/SendMessageTool`
  alone exits 133, on `main` too).
- One random test that takes 30-80 s and times out, a different one each time, is the Mac going to sleep, not a
  hang: `main` and the branch looping side by side stalled at the same second. Look for Sleep or DarkWake in
  `pmset -g log` before looking for a race. Since #435 (v1.2.10) a Claudin turn keeps the Mac awake; a run
  from a plain terminal does not.
- When a whole file fails with "node is not a valid shim", put a working `node` first on `PATH`.

**What fails there on `main`** (far from complete):
- `loginCommand.e2e.test.ts`, "control: on a terminal it keeps waiting…", always. It runs `script -qfec`,
  which is util-linux syntax; BSD `script` exits 1 with `illegal option -- f`.
- "returns none when no Gemini auth source is configured", "only treats existing ADC paths as valid hints", "a
  socket lost mid-response…" (`responsesSocket/transport.test.ts`) and "a settings file created after start,
  beside a watched one, is reported" (on `main` it passes about 1 time in 5, alone too).
- Nerd Font icon snapshots, JetBrains detection, command-hook environment, `bash provider` pipes, vendored
  ripgrep paths, auto-memory carve-outs.
- In `src/tools`: PowerShellTool (20), GrepTool (5), RefactorTool (3), BashTool, TypecheckTool.
- In `src/agent/repl`: "text already streamed is kept as an assistant message when Esc lands" and "[ dumps to
  scrollback and v renders the transcript…".

**Red now and then when the machine is busy**, on `main` too (2026-12-30, #444). A whole-suite comparison pins one of
these on the branch each time, so rerun the file alone, a few times on both sides, before looking for a cause:
- `batchHooks.test.ts`, "PostToolUse runs once per file shown…": two hook processes append to one log at the same
  moment, their lines mix and `JSON.parse` fails. Alone it passed 4 of 4 on both.
- `loginCommand.e2e.test.ts`, "without a terminal it waits for the browser callback…": it has 6 s to start the bundle
  and register. Alone it passed 5 of 5 on both.
- `LocalShellTask.idleStall.test.ts`, "a backgrounded command busy on CPU with no output gets no notice": red in 4 of
  6 runs, two on each side.
- `ExplorerDialog.test.tsx`, "q asks; esc stays with the edit, n leaves without it": red once in a whole-suite run.
  Alone it passed 5 of 5 on both.

The reverse, red only in CI, is [[full-suite-in-ci-portability]].
