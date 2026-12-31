---
name: full-suite-in-ci-portability
description: "CI-only red: triage, leaks (modelStrings, hooks, debug), REPL cwd pin, timing, CodeQL, toolchains"
type: project
---

CI (`.github/workflows/pr-checks.yml`) has run the full `bun test` on every PR and main push
since 2026-07-08.

**Why:** the general rule is in `.claudin/rules/testing.md` § "Process-global state a
test file must put back": what a file must restore, and why a plain local `bun test` cannot
reproduce an ordering leak. This memory keeps what that section does not.

**Since 2026-12-31 every file runs isolated** (`bun run test` is `bun test --isolate`, on Bun 1.5.0),
in the PR, in the release and locally. A leak from one file into another, as in steps 2 and 4 and in
most of the list below, now needs a bare `bun test a b`. What still crosses files is the disk: a
`test:parallel` worker's config dir. Timing, PATH and toolchain causes hold as before.

**How to apply:** triage, cheapest first:
1. Compare the failure names with main's latest run (`gh run list --branch main`). The same
   names mean the failures are pre-existing (09-02: main and the PR had the same 16). If main is
   green on the same base, the PR owns them (11-08: 12 red in CI, 0 locally).
   Locally the same holds: a branch owns only the failure NAMES missing from main's own full run
   (a detached worktree of main, or the branch stashed), diffed as `grep '^(fail)'` name sets.
   On 2026-11-30 clean main itself failed 82 that passed alone, gone the next day with the cause
   never found; the one extra name on the branch was a stale `@aws-sdk` install, so run
   `bun install` after a dependency merge before trusting a full run.
2. Set the leaked global by hand instead of recreating the order.
   `CLAUDIN_SIMPLE=1 bun test <victim>` reproduced kimi's 11 and ProviderManager's 3 by name
   (09-02).
3. Use `CI=1` to see the VCR arm. `src/providers/vcr.ts` throws `Fixture missing` only under CI
   with `VCR_RECORD` unset; locally it records or falls through silently.
4. Replay CI's order once junit shows bun keeps it. On bun 1.3.11 (12-18) the
   `--reporter=junit` order followed the arguments. Passing the release log's first 886 files as
   arguments reproduced all 8 of its failures, and halving them found a 4-file set. On an earlier
   bun (11-08) `bun test a m z` ran `z` first, and a full in-order replay of CI's 1171 files
   reproduced 0 of 12. If junit shows bun reordering, force the precondition instead: a probe
   file named to run first (`zzz…`, beside the suspect in the same directory) that sets the
   shared state, plus a copy of the suspect (`mmm…`) with an appended `afterAll` that prints it.
   Before forcing anything, grep `mock.module(` for every module on the failing path, and read
   the real order from the CI log's `##[group]src/…` lines. Forcing a GUESSED precondition only
   proves the guess: on #396 (12-09) a synthetic policy leak reproduced the symptom, the "fix"
   shipped, and CI stayed red — the cause was the snapshot mock below. Prove the fix by loading
   the real leaker first: a temp test that mocks the same way, then `await import()`s the victim.
5. Check PATH dependence with `env PATH=/usr/bin:/bin $(which bun) test <file>`. BuildTool/detect
   "node wins over go" needed a global `tsc` (a mise shim here, none on the runner); the fixture
   now carries `node_modules/.bin/tsc`.

**Leaks and traps worth knowing:**
- **`STATE.modelStrings`** (`bootstrap/state/cost.ts`) is filled once per process from whichever
  provider is active at the first `getModelStrings()` read, and no config listener resets it.
  `withRetry.loop.test.ts` read it under an OpenAI profile, so `opus` became gpt-4o for every
  later file (#341). A suite that activates a non-Anthropic profile must save it in `beforeAll`
  and restore it in `afterAll` (`setModelStrings` / `resetModelStringsForTestingOnly`). A victim
  that pins `getAPIProvider` with `mock.module` must also clear it in `beforeEach`/`afterAll`,
  because the mock does not reach a table already cached. A later Bedrock writer was never
  identified.
- **mock.module:** restore from a plain snapshot (`{...(await import(x))}`), never from the live
  `import * as` view. When two call sites must agree on a mockable computation, route both
  through one helper (`getSessionSpillDir()`, 07-08). Measured 12-09: on an already-loaded
  module, a factory returning a PLAIN OBJECT replaces its exports in place, named bindings in
  other modules included; a factory returning a module NAMESPACE (`() => freshInstance`) does
  not, so code that already imported it keeps the old functions.
- **`hooksConfigSnapshot` stays mocked after `matching.characterization.test.ts`** (by design,
  never restored): `updateHooksConfigSnapshot` is a no-op and the snapshot reads `{}`. Any later
  suite asserting on hooks through the real snapshot goes red only in CI's order (#396,
  `refresh.test.ts`, 12-09). The fix: a fresh instance via a query specifier
  (`'…/hooksConfigSnapshot.js?x'`, as `foreignConfig/hooks.test.ts` does), swapped in with
  `mock.module(spec, () => ({ ...fresh }))` for the case and the prior snapshot put back after.
- **Two `mock.module` leakers found 2026-12-12:** `imageResizer.test.ts` swapped the image
  processor for one that throws, for the rest of the run — a later suite got `ImageResizeError` on a
  real PNG, and once the resizer refused on a processor failure it turned `PowerShellTool.cover`'s
  data-URI test red only when run after it. Fixed on branch `fix/opencode-tools-mcp-2026-12`
  (`781068a9`): a restorable `spyOn`, and the image suites call `useRealImageProcessor()`
  (`src/terminal/image/__testutils__/imageFixtures.ts`). Still open: `applyPromptFallback.test.ts:12`
  mocks the `providers/shims/claude` module and never restores it (left out of that round by the
  user); it also skews coverage of `WebFetchTool/utils.ts` measured over the whole directory.
- **`user.test.ts` left `execa` mocked** (exit 1, empty stdout) for the rest of the run. It restored
  every other module in `afterAll` but not that one. The new `imagePaste` clipboard suites read an
  empty clipboard, and only the full run showed it. It is fixed in `78f38d9c` with a plain-snapshot
  restore. To find such a leaker, `bun test <suspect> <victim>` with the two files paired reproduced
  all 7 failures at once.
- **Three suites left the debug module (`src/shared/debug.ts`) stubbed (12-15, #407).**
  `taskActions.test.ts` mocked it at load and never restored it, and `openaiShim.diagnostics.test.ts`
  "reset" it after each test with `() => ({})`: an empty plain object replaces nothing, so the last
  test's `debugSpy` stayed. A later `spyOn(debug, 'logForDebugging')` then reports every call that
  mock took since: `warningHandler.cover.test.ts:190` (`not.toHaveBeenCalled()`) saw 239 in CI and
  stayed green locally. `codexCredentials.test.ts` left a plain recording function, which `spyOn`
  wraps afresh, so it broke no assertion. Fixed in `b1538f22`: each re-mocks a plain snapshot of the
  real module. Repro: copies of the victim in a `zzprobe/` dir beside each suspect, run as a pair, so
  the suspect runs first. A victim asserting `String(debug.logForDebugging)` contains
  `getDebugWriter` also catches a stand-in that is not a `mock()`.
- **`getIsGit` is memoized for the process (12-24, #431).** A test that points the STATE cwd at a
  temp repo and calls code gated on it (`fetchDiffStatSummary`) got empty results in CI only,
  because an earlier file in the worker had asked outside a repo. Clear `getIsGit.cache` after
  moving the cwd and again on restore. Repro: a probe file run first that clears the cache and asks
  from `/`.
- **`runAgent` writes the agent metadata without awaiting it (12-24, #431).** A test that reads it
  right after the run sees the old file: `resumeAgent.cover.test.ts` failed 8 of 40 local runs on
  `main` while CI was mostly green. Poll for the field (`metadataOnce` there), never read once.
- **The shared persistent shell is process-wide.** An earlier test left its cwd outside the
  repo and `git log` exited 128; `runShellCommand.test.ts` now `cd`s first.
- **TTY and snapshots:** `process.stdout.isTTY = true` throws on a pipe, so use
  `Object.defineProperty`. `<REPL>` snapshots pin STATE cwd and `process.cwd()` plus
  `CLAUDIN_NERD_FONT=1` (`replTestHarness.ts`).
- **The REPL harness's pinned cwd is missing on the runner (12-15, #407).** `replTestHarness.ts`
  pins the original and STATE cwd to `join(homedir(), 'projects', 'claudin')` so the banner reads
  `~/projects/claudin` everywhere; here that is the checkout, on the runner it does not exist. A
  REPL test that reaches `setCwd(getOriginalCwd())` (`clearConversation`, from `/clear` or a
  `clearContext` initial message) throws `Path "/home/runner/projects/claudin" does not exist`
  (`Shell.ts:472`) in CI only, as `REPL.cover.test.tsx`'s clearContext case did. Repro:
  `HOME=<tmp> bun test src/agent/repl/REPL.cover.test.tsx -t clearContext`. Fixed in `7c4ccb40`:
  that test points the original cwd at a `mkdtemp` dir and restores both cwds in its `finally`.
  The pin stays, so the next REPL test that clears needs the same; the harness comment says so.
- **The runner has `pwsh`; this machine does not.** A test that branches on finding PowerShell
  spawns it for real only in CI. Cold start took 3.9 s in PR Checks and >5 s in the release
  `validate` job of the same SHA (45f3ed94, 12-09), past bun's 5 s default
  (`runners.cover.test.ts`, 30 s since #397). Give any pwsh-spawning test a long timeout.
- **The release run is a second full suite.** `Release (native binaries)` runs `pr-checks.yml` again
  (a serial `bun test` until 2026-12-31) in its `validate` job and can go red on timing alone while PR Checks on the same SHA was green
  (12-09: pwsh above + the useInput race in `.claudin/rules/ink-tui.md` §14). On 12-18 it went
  red on a cross-worker leak instead: 8 tests failed while PR Checks was green on `49f2ebba`.
  `resetGlobalConfigForTests` did not notify the config listeners, so activeProvider kept the
  Antigravity profile that `antigravityCredentials.test.ts` saved. The fix (#415) makes the reset
  notify them ([[pr-ci-test-parallel]]).
- **Timing floors on a loaded runner:** WaitFor "settle" asserts ≥2 polls. One read opens the
  stable window and the next closes it, so 2 is the floor.
- **A scripted-session scenario renders the real prompt every turn (12-19, #417).**
  `midTurnPrefix.invariant.test.ts` runs ~0.4 s a test here and 2.6–5.4 s on the runner under
  `test:parallel`; one went past bun's 5 s default on a push that changed only memory files (the
  run before it, same code, was green). The timed-out session kept running into the next test,
  which then failed too with "scenario did not run as scripted" (2 of 5 requests). Each of its
  tests now takes 30 s. A new `runSession` suite (`src/agent/cache/__testutils__/loopHarness.ts`)
  gives its tests a long timeout from the start; read a "did not run as scripted" that follows a
  timeout as the timeout's.
- **Adding or removing a test file moves the others between workers (12-25, #437).** `test:parallel`
  deals the files round by name, so a PR can land a tight test beside a heavy one and stay red on
  every re-run, with nothing slower in the code. `lazyToolModuleLoad.test.ts` took 1.0-2.3 s in 13
  runs, then 7.4 and 5.5 s once it ran beside `midTurnPrefix.invariant` and `wirePrefix.e2e`. To tell
  that from a slower branch, run the test on both trees in `oven/bun` with `--cpus 4`, idle and beside
  six busy loops: `main` and the branch both took 1.9 and 5.5 s. A test that spawns a process names
  its own limit.
- **A fixed delay racing a threshold (12-12, #402).**
  - `PowerShellTool.cover.test.ts`'s Ctrl+B case fired `backgroundAll` at a fixed 2.6 s. It counted on
    the foreground task registering at the 2 s progress threshold.
  - On the runner the task registered later, so Ctrl+B found nothing and the command ran to its end
    (`backgroundedByUser` undefined). It was green in every local run, the full suite included.
  - How to apply: act once the state shows the registration — poll with an unref'd interval capped at
    the test's own timeout. Never fire at a fixed offset past a threshold.
- **CodeQL fails the PR on test code too (12-12, #402).**
  - The `CodeQL` check went red on two alerts in new test files:
    - a path escaped for spaces but not for backslashes ("incomplete string escaping");
    - a test HTTP server calling `routes[req.url]` (an "unvalidated dynamic method call": `/__proto__`
      reaches `Object.prototype`).
  - `/pre-pr` runs neither. After the first CI run, read
    `gh api 'repos/claudio-labs/claudin/code-scanning/alerts?ref=refs/pull/N/head&state=open'`.
  - Fix: escape both characters, and look the route up with `Object.hasOwn(routes, url)`.
- **Toolchain fixtures: a missing binary and a cold cache (12-13, #404).** Green locally, where
  every toolchain is installed and warm; red on the runner's first run.
  - `Bun.spawnSync` throws for an executable not on PATH instead of returning an exit code. A
    `describe.skipIf(!has('lua'))` probe failed its whole file at load; the runner has no lua. Look
    the binary up with `Bun.which` first (`hasToolchain`, `src/tools/RefactorTool/__testutils__/fixtures.ts`).
  - `go vet` on a fresh `GOCACHE` compiles the standard library first, past the 5 s default on the
    runner. Use the shared cache and give a test that runs a toolchain 120 s.
- **WaitFor poll cadence in CI (12-02):** a poll cycle costs ~630-800 ms on the runner (bash
  spawn plus the 0.2 s interval) and varies by runner: three polls took 1.57 s on PR #384's
  green run and up to 2.4 s on main's push run and the release run of the same SHA. On a slow
  one the third poll starts inside `timeout_s: 2`, exec's own timeout kills it, and the wait
  ends `timeout` with `polls: 3` — the "three identical failures" tests then read "Expected
  failing, Received timeout" at ~2004 ms (12 red on main, 7 in the release `validate`). Every
  WaitFor test that ends on a poll count or a match now gets `timeout_s: 6` (`COUNTED` in
  `WaitForTool.test.ts`); a passing one ends at its count and pays nothing for it, while a test
  that expects `timeout` keeps 2 s because it pays the whole budget. A new count-bound test
  takes the roomy budget too, never the 2 s helper default.
  On 12-23 a poll took ~1.3 s (3 in 3.8 s) and "a connection refused keeps polling", which wanted
  more than 3 polls in 4 s, turned #428 red with no related change. Never assert how many polls fit
  in a budget: let the command count its own runs in a temp file and answer on the Nth (#430).
  On 12-24 two tests with a 1 s budget failed on a docs-only PR (#432) and passed on a re-run:
  `WaitForTool` "the not-busy lookahead still reads the whole output" (1019 ms, `timeout_s: 1` on a case
  that must not match) and `BuildTool` "a build that goes silent is stopped…" (`idleTimeout: 1_000`, no
  last line seen). Likely the first spawn took longer than the budget; not reproduced, not fixed.

**Latent (green now, may resurface when the order shifts):** getProjectTotals "folds last* from
a different session" (`user.test.ts` partial-stubs getSessionId), and ProviderManager
"discovers OpenAI-compatible models" ([[providermanager-tui-tests-fail-non-tty]]). Seen once
each, green on re-run: `SessionsScreen > in the confirmation, B switches and keeps the work
running` timed out in CI ("Timed out waiting for the switch", #396 run 2, 12-09) — probably the
stale useInput handler #397 fixed (a key landing right after a render from an async continuation;
if it recurs after 12-09 it is something else). `loadAgentsDir.cover` got `failedFiles` in
swapped order until #411 (12-16): `markdownConfigLoader.ts`'s `rg --files` walks in parallel and
lists files in no fixed order, so a test over discovered files sorts what it receives.

**History:**
- 07-08: the first full CI run had ~42 red, all pre-existing (checkout path, TERM, an existing
  ~/.claudin, AGENTS.md then gitignored). Green at 03d75a9.
- 09-02: #152 added one test file, and the new order put two latent leakers (cwd, bare mode)
  ahead of their victims. They are now the worked examples in testing.md.
- 11-08: #341 hit the modelStrings leak above.
