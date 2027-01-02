---
name: mac-local-test-runs
description: Local test runs on a Mac are red on main too; compare the failing names with main, never the count
type: project
---

Seen on one Mac from 2026-12-23 to 12-31, bun 1.3.11 (#429, #431, #433, #437, #445, #447). Linux CI passes the same
SHAs.

**Why:** 55 to 90 tests fail there on `main` as well, and no whole-suite run in one process finishes. The number moves
with how the run is cut: 73 in 29 files at `643df365` (2026-12-25), 55 at `b6bffba5` and 70 at `fa7f8b65` (2026-12-30).
A red local run says nothing about the branch until `main` is run beside it, and it can hide a real break: a change to
the collapsed badge broke two snapshots that were red already, and only Linux CI would have shown it.

**How to apply:**
- Answer only for the failing NAMES `main` does not have, never for the count. Run `main` at the same time and with the
  same `PATH`: a base log from earlier in the day put two failures on a change that `main` had by then too (2026-12-27).
  Rerun a name only the branch has, alone, five times in each tree before looking for a cause.
- Count the files that did not load too, by `Unhandled error between tests` in the logs. Such a file prints no `(fail)` line,
  so a comparison of names passes over it. `tsc` does not read `scripts/`, so nothing else tells of a bench that imports a
  name you removed: `measure-bash-filter-replay.test.ts` was broken behind a clean comparison (2027-01-01, #457).
- The cheapest comparison (2026-12-31, #447): the branch alone, 40 files a process, one batch at a time, about 14
  minutes; then only the files with a red test on `main`, three times; then `comm` on the two lists of names. It gave 64
  names in 25 files, none from the change. Keep bun's `src/….test.ts:` header lines in the log, or nothing says which
  file a name is in.
- Both trees at once, in blocks of 40 files, three or four processes each, every one with a `TMPDIR` and a
  `CLAUDIN_CONFIG_DIR` of its own, end in 4 to 7 minutes. On 12-25 that gave 92 failures, 90 of them alone on `main`
  too; the other 2 need the neighbours of their block, and fail there on `main` as well. On 2026-12-30 it gave 55 on
  `main` and 56 with one change, 70 and 57 with another (#445), and every name that differed was a flake. After #448
  (`288b3ba8`, 2026-12-31), with Bun 1.5.0 and `--isolate`, it took 5 minutes and gave 46 on `main`; the branch had the
  same 46 and one flake of the list below.
- The copy of `main` is a detached worktree or a clone with its own `bun run build`, or every suite that starts the
  bundle (`loginCommand.e2e`) fails there and nowhere else. For typecheck, single suites and break-probe, `node_modules`
  linked from the main checkout is enough.
- To see what Linux would say of the files that are red here, run them on both trees with a preload of
  `Object.defineProperty(process, 'platform', { value: 'linux' })`, passed before `src/stubs/test-preload.ts`. macOS
  draws `●` as `⏺`, which is most of the snapshots (`nerdFontFallback.test.tsx`). Give it only suites that draw: with it
  the app looks for the Linux ripgrep, and `glob.test.ts`, `glob.walk.test.ts`, `missingPath.test.ts` and
  `readGlobs.test.ts` showed 62 false reds (2026-12-31, #453). Without the preload those four pass here.
- In a linked worktree two more tests fail ([[team-memory-shell-writes-test-fails-in-worktree]]).
- `TMPDIR` decides some of it (2026-12-31, #448). The default `/var/folders/…` is a symlink and turns three tests on the
  environment of a command hook red (`runners.cover.test.ts`); a real path clears them. A long path turns about ten of
  `src/permissions/ui` red, because the dialogs cut it; the default clears those. One under `/private/tmp` turns "a Patch
  that also touches a source file stays a file write" red (`collapseReadSearch.test.ts`), because it compares sorted
  paths with `/repo/a.ts` first; the default clears it too (2027-01-01, on `main` as well).
- break-probe refuses a spec whose suites are red here: run a scratch copy of the spec with only the green ones. Run it
  from a detached worktree, since it changes the source of the tree it starts in, and after the full suite, since a test
  that times out under load counts as a caught break ([[break-probe-harness]]). On APFS `cp -Rc` clones a tree at no
  cost, so each probe can have a copy of its own with `node_modules` linked: 59 breaks over eight suites, six at a time,
  ended in under ten minutes with the live tree untouched (2026-12-31, #449).
- `Bun.which` ignores a `PATH` changed inside the process here, so a fake `gh` or `git` put first on it is never found
  (`prStack.test.ts` fails on `main` for that). For git, set `gitExe.cache` instead.
- `test:parallel` is killed for memory: it goes by `freemem()`, which on macOS leaves out what can be reclaimed
  (it said 0.5 GB with 41% free). In a throwaway clone, make `availableMemoryMb()` in
  `scripts/verify/test-parallel.ts` return 15000: `bun run test:parallel --jobs 3` then ends the whole suite in 6
  minutes, the cheapest full run so far (2026-12-31, #448: 55 failing names on `main`, 46 on the branch).
- `bun test ./src/tools` in one process segfaults (`src/tools/SendMessageTool` alone exits 133, on `main` too): leave
  `SendMessageTool.peers.test.ts` out, or the rest of its block goes uncounted.
- On Bun 1.5.0 with every file isolated, which #448 brings, the `peer inbox` and `socket paths` tests and "a socket lost
  mid-response…", red here on 1.3.11, pass.
- One random test that takes 30-80 s and times out, a different one each time, is the Mac going to sleep, not a
  hang: `main` and the branch looping side by side stalled at the same second. Look for Sleep or DarkWake in
  `pmset -g log` before looking for a race. Since #435 (v1.2.10) a Claudin turn keeps the Mac awake; a run
  from a plain terminal does not. With the lid closed it sleeps all the same, `caffeinate` or not (5 s awake, 26
  asleep, stops of 16 minutes): on 2026-12-31 that gave 133 failures on `main` and 124 on the branch, each `timed out
  after 5000ms` with a duration near 25 s. CI is the full suite that counts then.
- When a whole file fails with "node is not a valid shim", put a working `node` first on `PATH`.

**What fails there on `main`** (far from complete):
- `loginCommand.e2e.test.ts`, "control: on a terminal it keeps waiting…", always. It runs `script -qfec`,
  which is util-linux syntax; BSD `script` exits 1 with `illegal option -- f`.
- "returns none when no Gemini auth source is configured", "only treats existing ADC paths as valid hints"
  (`geminiAuth.test.ts`), "a socket lost mid-response…" (`responsesSocket/transport.test.ts`) and "a settings file
  created after start, beside a watched one, is reported" (`changeDetector.cover.test.ts`; on `main` it passes 1 or 2
  times in 5, alone too).
- `changeDetector.cover.test.ts` as a whole: alone, red in 31 to 38 runs of 40, on `main` and on a branch, on both Buns
  (2026-12-31, #448). "ConfigChange hooks > run with the source name…" is another of its tests: it gets one change twice.
- Nerd Font icon snapshots, JetBrains detection, command-hook environment, `bash provider` pipes, vendored
  ripgrep paths, auto-memory carve-outs (`src/permissions/filePermissions/internalPaths.test.ts`: 2 to 9 of its tests, a
  different set with each `TMPDIR`).
- In `src/tools`: PowerShellTool (20), GrepTool (5; `GrepTool.queries.test.ts` about 1 run in 4, by the order ripgrep
  gives the files in, and in Linux CI too: [[full-suite-in-ci-portability]]), RefactorTool (3), BashTool, TypecheckTool.
- In `src/agent/repl`: "text already streamed is kept as an assistant message when Esc lands" and "[ dumps to
  scrollback and v renders the transcript…".
- The scripted end-to-end runs: 6 checks of `scripts/bench/ab/response-chain-e2e.ts` and 12 of `read-credit-e2e.ts`
  (2026-12-31, the scripts of #449). Pass the launcher of a built `main` with `--bin=` and compare the `FAIL` lines.

**Red now and then when the machine is busy**, on `main` too (2026-12-30, #444). A whole-suite comparison pins one of
these on the branch each time, so rerun the file alone, a few times on both sides, before looking for a cause:
- `batchHooks.test.ts`, "PostToolUse runs once per file shown…" and "a stubbed, absent or unshown file gets no
  PostToolUse…": two hook processes append to one log at the same moment, their lines mix and `JSON.parse` fails. Alone
  the file is red in 3 to 7 runs of 40, on both trees and both Buns (2026-12-31, #448).
- `loginCommand.e2e.test.ts`, "without a terminal it waits for the browser callback…": it has 6 s to start the bundle
  and register. Alone it passed 5 of 5 on both.
- `LocalShellTask.idleStall.test.ts`, "a backgrounded command busy on CPU with no output gets no notice": red in 4 of
  6 runs, two on each side.
- `ExplorerDialog.test.tsx`, "q asks; esc stays with the edit, n leaves without it": red once in a whole-suite run.
  Alone it passed 5 of 5 on both.
- `kimiDeviceHeaders.test.ts`, "getKimiDeviceHeaders resolves a device id…": with an empty `HOME` it runs past bun's 5 s.
  Alone it was red in 3 of 5 runs on 1.3.11 and 1 of 5 on 1.5.0. "requestDeviceCode posts client_id…" went red in the
  same whole-suite run (2026-12-31, #448).

The reverse, red only in CI, is [[full-suite-in-ci-portability]].
