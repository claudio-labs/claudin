# Testing — reference and incident history (moved out of .claudin/rules/testing.md)

What the rule keeps is the instruction; this is the evidence behind it, kept for the next person who doubts one. Section headings are the rule's own, so a pointer there finds its text here.

## Mocking — Boundary Only
### Cross-file mock leaks (critical)

- **A new suite for a module some harness stubs fails only in the full run.**
  `replTestHarness` put back 3 of the 29 modules it stubs, so after any REPL suite
  the notification hooks were no-ops; their first cover suites (2026-12-15)
  passed alone and in their directory, then timed out in the full run waiting for
  a re-render. `matching.characterization` did the same to the hooks config, and
  no settings hook ran after it. Before covering a module, grep
  `mock.module('<its path>'` and check the stubbing file puts it back;
  `replTestHarness.test.ts` now enforces that for the REPL harness.
- **`src/providers/model/model.js` leaks too.** A dozen suites mock it, and under
  the full run something leaves `getMainLoopModel()` ignoring
  `setMainLoopModelOverride` — a test that set `'gpt-5'` passed alone and failed
  in the suite; the leaking file was never found. Test through a pure seam that
  takes the model or family as an argument (`isV2PromptFamily(family)` in
  `toolPromptTier.ts`) and pin the wiring on the source; to render what a family
  receives, `_setToolPromptFamilyForTesting` there stands in for the model.
- Bisecting a leak: halve the file list with the victim run last; some leaks are
  2-file (a loader + a re-eval trigger).
### A reset that clears a signal disarms production wiring for the rest of the run

`resetStateForTests()` used to end with `sessionSwitched.clear()`. Every
subscriber of that signal — `stableStubState`'s clipped-id map, `loopSentinels`,
`concurrentSessions`' PID file — subscribes ONCE at module load and never
re-subscribes, so one call unsubscribed all three for the remainder of the
process. Nothing failed at the call site; five eviction tests failed ~400 files
later, reading like a bug in the eviction logic.

The tell is that it splits on **import order, not file order**: the reset only
disarms a module that was already loaded when it ran, so replaying the runner's
exact file order locally stays green while CI is red (the four callers sit at
positions 79-82, the victim at 474). Don't bisect that by file list alone.

- A shared `Signal`'s `clear()` is not a reset — it destroys subscriptions the
  clearing module does not own. If a subscriber can register more than once, it
  keeps its own unsubscribe and drops the previous listener (`registerSession`
  does this); the global reset stays out of it.
- Pin it where the damage is. A wiring test in the victim file only fires when
  the poisoning file happens to run first, so the load-bearing guard is
  `state.sessionSwitch.test.ts`, next to the reset itself.

### A leaked stdlib mock, and the timer that outlives it

Both of these came out of one test file (`useReplExit.test.tsx`) and cost a day
during the `platform/` reorg. Neither announces itself as a mocking problem.

- **Leaking a stdlib module hits files that import nothing of yours.** That file
  mocked `child_process` with `spawnSync: () => ({ status: 0 })` and never
  re-installed the real one, so every later file got a `spawnSync` that returns
  instantly with no `stdout`. The victim was `bootSnapshot.test.ts`, which does
  `res.stdout + ''` — `String(undefined)` is `"undefined"`, which it then diffed
  against a 400-line help snapshot and reported as *the entire help text
  changed*. **When a subprocess-based test suddenly disagrees with a snapshot
  wholesale, check `status` first**: an exit 0 that produced no output in well
  under a millisecond did not run. Make the assertion say so rather than letting
  the diff misattribute it.
- **A timer armed under a stub fires after you restore the real thing.**
  `useReplExit`'s `handleExit()` arms a 10s failsafe that calls
  `process.kill(process.pid, 'SIGKILL')` and deliberately does not `unref` it;
  several of its branches return with the timer still running. The test stubbed
  `process.kill`, asserted, and handed the real one back in `afterAll` — so ten
  seconds later the bomb went off inside whatever file bun had reached by then
  and killed the run with **exit 137 and no output at all**. There is no failing
  test to point at, and the log simply stops.
- **Exit 137 from `bun test` is not automatically OOM.** Confirm before you go
  hunting for memory: sample `free -m` across the run and check
  `journalctl -k | grep -i oom`. Here peak use was 14 GB of 46 GB with no kernel
  OOM entry, which is what redirected the search to a self-inflicted SIGKILL.
  Bisect it by moving the suspected file out of the tree and re-running — a
  green suite minus one file localizes it in a single run.

## Coverage Targets

### The test floor (`bun run test:floor`)

A ratchet, not a target. `test-floor.json` records the test-to-source LOC ratio
(19.43% as of 2026-08-15, over `src/` and `scripts/`) and the check fails when
it drops more than 0.5pp, or when one of the named invariant suites disappears:

```
src/agent/compact/requestDeterminism.invariant.test.ts
src/agent/compact/stableStubState.stub-byte-stability.test.ts
src/tools/shared/outputFilter/Bash/reductionFloors.test.ts
scripts/build/feature-flags-source-guard.test.ts
scripts/bench/tokens/measure-tool-schemas.test.ts
src/__tests__/upstreamCodename.test.ts
scripts/verify/pr-intent-scan.test.ts
src/agent/query/toolResultMessages.test.ts
src/agent/cache/loopPrefix.invariant.test.ts
src/agent/cache/wirePrefix.e2e.test.ts
src/agent/cache/imageFrontier.invariant.test.ts
src/agent/attachments/renderStability.invariant.test.ts
src/tools/toolSchemaStability.invariant.test.ts
src/agent/prompts/systemPromptStability.invariant.test.ts
src/providers/shims/codex/providerNeutrality.invariant.test.ts
```

Both trees are walked because the first version was not: it measured `src/`
only, so deleting all four `scripts/` invariant suites left it green, reporting
"3/3 invariant suites present" while three of the four it should have been
counting no longer existed.

### Dead code (`bun run deadcode`, gated by `deadcode:ci` + `:prod` + `:exports`)

`knip`, configured in `knip.json`, in four forms — the first three run in
`pr-checks.yml` and none of them needs a build:

- `bun run deadcode:ci` — the **gate**, in the Pre-PR checklist. Covers unused
  FILES and declared dependencies nothing imports, and **nothing else** —
  `--include` is an ALLOWLIST, so it has never looked at an export. Both were cleared on
  2026-08-07 — three dependencies (`code-excerpt`, `stack-utils`, `tsx`) and
  nineteen files — so the gate starts from zero and any new finding is yours.
- `bun run deadcode:prod` — the **second** gate, `knip --production`. Default
  mode treats every `*.test.ts` as an entry, so a module whose only importer is
  its own test counts as USED; that blind spot is how `thinkingTokenExtractor`,
  `tokenAnalytics`, `modelCache`, `clamp` and `smartModelRouting` survived until
  PR #211 found them by hand. Production mode keeps only the entry patterns
  ending in `!` and *negates* project patterns lacking one, so **the `!`
  suffixes in `knip.json` are load-bearing**: without them this run analyzes
  zero files and reports all 57 dependencies unused. Default mode strips the
  suffixes (`removeProductionSuffix`), so `deadcode:ci` is unaffected by them.
- `bun run deadcode:exports` — the **third** gate, and the only one that sees
  exports and exported types. Because turning them on starts at four figures
  (1334 on 2026-09-18), this one is a **ratchet** against `knip-baseline.json`
  rather than a hard zero: it fails a PR only for findings it ADDS, exactly as
  `typecheck:ci` does, and shares that script's multiset comparison. Identity is
  `<kind> <file>#<name>` with line and column excluded, so moving a declaration
  is not a new finding; refresh with `bun run deadcode:baseline` when a change
  legitimately moves existing ones. Verified by probe: two new unused exports
  fail it by name, while a comment inserted above a baselined export does not.
  Note knip's view is partial — it reports nothing for some heavily-imported
  modules (`src/shared/envUtils.ts` has zero entries) — so a green run is not
  proof that a new export is reachable.
- `bun run deadcode` — the wider report, which additionally surfaces
  `unlisted`/`unresolved`.

One of the twenty "unused" files was not dead: `migrateFennecToOpus` was the
only one of eleven startup migrations never wired into `lifecycle.ts`. Treat a
knip file finding as a question, not a verdict — "nothing imports this" and
"this should not exist" are different claims.

The production gate needs three `ignore` entries it would otherwise drown in:
`**/__testutils__/**`, `**/__fixtures__/**` and `src/stubs/test-preload.ts`
are test infrastructure with no production importer, and 22 of the run's 24
findings were exactly those (a second harness name, `__test-helpers__`, had
its own entry until the 2026-12 round renamed both to `__testutils__`). The fourth,
`src/shared/types/typeAssertions.ts`, is a **permanent** false positive —
`Equal`/`Expect` exist only for the `*.types.test.ts` files (see above), so it
is ignored by name rather than re-litigated each round. With those, the gate
sits at zero and any finding is real.

`unlisted` and `unresolved` are deliberately outside the gate. This fork
resolves ~30 module names to stubs in `scripts/build/build.ts` and carries 138 imports
of files the fork never received, so in this repo "undeclared" is overwhelmingly
the intended state; gating on it would mean 30 hand-maintained ignores that
silently drift from build.ts. One narrower blind spot IS configured around: the
external CLI tools the code shells out to (`rec`, `wslpath`, `secret-tool`, …)
are in `ignoreBinaries`, and a file referenced by PATH rather than imported
needs the same treatment in `ignore` — `src/shared/constants/keys.ts` is read as
a fixture by the cache benches, and knip calls it unused. knip does not read
`bunfig.toml` either, but the `[alias]` target
(`src/stubs/sandbox-runtime-stub.ts`) needs no entry: two benches import it
directly (`scripts/bench/perf/turn-cpu-bench.ts`, `streaming-bench.ts`), which
is what makes it reachable.

## Verifying attachments/system-reminders at runtime

**The session `.jsonl` holds only the attachment types marked `persist`.**
`isLoggableMessage` (`src/sessions/pure/logging.ts`) writes an attachment only
when `shouldPersistAttachment` (`src/sessions/pure/attachmentPersistence.ts`)
says so for its type. For any other type, absence in the log is not evidence
the attachment was skipped, and reading it that way produces a confident false
negative (it did, while verifying the task reminder on 2026-07-26).

The observation channel that works is a temporary `appendFileSync` to `/tmp`,
at BOTH ends: the producer (`getTaskReminderAttachments` and friends in
`src/agent/attachments/lifecycle.ts`) to see the gate decisions and turn
counters, and the renderer (`normalizeAttachmentForAPI` in
`src/agent/messages/attachments.ts`) to capture the literal text the model
receives. Log the bail reason per branch, not just the success case — that is
what tells you *which* gate closed. There is no `logEvent` to reach for: the
analytics sink was removed from this fork entirely.

Drive it under tmux with `claudindev` (see the mouse-verification note for the
session recipe); a turn's worth of counters lands in the file in seconds.
Remember the instrumentation lives on top of committed code, so
`git checkout -- <files>` is the clean revert — and rebuild after, since the
launcher runs the bundle.

## Known full-suite flakes & the typecheck baseline

> **The "2 fails in a real checkout" entry was wrong and is retired
> (2026-08-14).** `ProviderModelIndicator.test.ts > readSnapshot` was never a
> parallelism race — bun runs test files in ONE process, so there is no
> parallelism to race. `modelOptions.github.test.ts` captured `providers.js` as
> the live `await import` namespace and "restored" that in `afterAll`, which
> re-installed its own `getAPIProvider: () => 'github'` stub for the rest of the
> run. `renderModelName` then stopped mapping Claude ids. Fixed by taking a
> plain-object copy; the suite is **0 fail** in a real checkout. Treat any
> revival of those two names as a real leak, not as this flake.
> They revived on 2026-11-23 (#362) through a second leak: `activeProvider.ts`
> caches what `tryGetActiveProvider()` resolved, so a non-Anthropic profile an
> earlier file left cached beat the Anthropic one the suite mocks. The suite
> now calls `invalidateActiveProviderCache()` after each profile mock.

In a **git worktree with symlinked `node_modules`** (e.g. `/tmp/...` review
  worktrees): 9 fails — the effort-cycling batch ("Opus 4.8 steps xhigh →
  max", "non-xhigh model… wraps", "numeric session effort…"),
  `deserializeMessagesWithInterruptDetection strips thinking blocks…`, and the
  `main.tsx — boot characterization (Fase 0)` --help snapshots.

**Genuinely flaky, confirmed 2026-09-20:** `ProviderManager manual model step
starts empty from a preset, keeps the value when editing`. It failed four times
running and then passed thirteen, in isolation and under concurrent load, on an
unchanged tree. What settles it as pre-existing rather than a regression is that
it also went red under a break-probe mutation that provably cannot reach it —
an `azureResource` trim on a path that never sets `azureResource`. Re-run it;
do not bisect it.

### Break-and-restore, run as a batch

`bun run scripts/migrations/break-probe.ts <spec.json>` proves a new test fails
when the line it guards is broken, in one pass: each probe is a
`{name, find, replace}` that mutates ONE exact string,
runs the suite, records which tests went red, and restores in a `finally`. It
refuses a `find` matching more than once (mutating a same-looking line elsewhere
is the classic way to certify an untested line), and it FAILS the run if any
probe turned nothing red — that is the finding, not a pass.

The specs in `scripts/migrations/probes/` are committed as the evidence for the
suites they name, and stay re-runnable: after moving code, repoint each probe's
`source` and they must all still go red. That is what proves a relocation
preserved behaviour, and it is stronger than any diff of the move.

Two spec options: `"build": true` rebuilds before every suite run, for suites
that drive `dist/` (`cachePrefixGuardsE2E.json`, ~15 min); a probe with
`"expect": "green"` is a control — a change the suite must accept (new prompt
text, a stable new attachment), so going red is its finding. A guard with no
control can be red for any change at all, which is a test nobody keeps.

**A SIGKILLed run leaves the mutation in the working tree:** the restore is a
`finally` plus a SIGINT/SIGTERM handler, and SIGKILL reaches neither.
The OOM killer is the usual sender: a mutation that leaves a loop allocating
without end grows `bun test` until the OS kills the whole terminal, this script
included. break-probe kills the suite first at 8 GB of RSS (or half the
machine's RAM) and counts it red, with a `killed:` line naming the size.

**A mutation can send a flow to the real browser.** A suite that drives an OAuth
screen sets `process.env.BROWSER = 'true'` by default (and restores the real one),
not only in the tests that expect a launch. On 2026-11-30 two runs of an
OAuthSetup spec opened 14 `auth.openai.com` tabs in the developer's browser: the
mutations "CLI login never offered" and "chooser rows swapped" sent tests that never
set BROWSER into `openBrowser`.

Three outcomes it produced on `refactor/split-remaining-giants` that hand-checking
had missed, all of them a green test guarding nothing: a fixture that could not
reach the branch it claimed (an empty string exits on an earlier guard), a guard
whose deletion changes no observable value (two `return`s producing the same
three fields), and a branch gated on config that is off under `bun test`. The
first was fixed, the second documented in place, the third deleted rather than
left as false coverage.

So before blaming your change: run the same full suite on **main in the same
directory** and compare failure NAMES. Only a name not in main's set is a
regression signal. (Older list — `ProviderManager.test.tsx` Ollama/Vertex TTY
timeouts, `memory-turn-by-turn-bench` RSS flake — no longer reproduces on
2026-07 main; keep it in mind if they resurface.) **Neither of those was the
flake it looked like.** The ProviderManager half was never a TTY timeout — see
the next section; it resurfaced in 2026-09 and the cause was a leaked env var.
The bench half was a broken assertion: `no late-session RSS blow-up` compared
`second.slope < first.slope * 5` but gated the fallback on
`Math.abs(first.slope)`, so a *negative* first-half slope — exactly what
process-wide GC reclamation inside the shared worker produces — turned that
ceiling into a lower bound and demanded the second half shrink five times
faster than the first. It broke the release run on 2026-09-04 with
`Expected: < -643993`. Fixed by gating on the signed slope, so a non-growing
first half falls back to the absolute 1 MB/turn bound. **A ratio threshold
needs a sign check**: any `toBeLessThan(y * k)` where `y` is measured rather
than chosen inverts the moment `y` goes negative.

### Parallel runs (`bun run test:parallel`)

PR CI runs the suite through `scripts/verify/test-parallel.ts`: the tracked
test files, dealt round robin into `bun test` workers. The release workflows
keep the serial `bun test`. Three things a serial run never showed:

- **A worker's TMPDIR is `/tmp/claudin-test-wN-…`, a level deeper than
  `/tmp`.** A test that counts `..` up from `tmpdir()` breaks there, and on
  macOS (`/var/folders/…/T`) too. `pathValidation.test.ts` hard-coded four and
  resolved `/tmp/etc/passwd`; derive the count from the dir's depth. Each
  worker also has its own `CLAUDIN_CONFIG_DIR`.
- **A failure seen in only one worker is usually an order-dependent leak**
  that the file's new neighbours exposed, as in the sections below. `split()`
  is deterministic, so the worker's slice reproduces it alone (`bun test`
  with the slice's files and the same two env vars), and halving it bisects.
  That is how `rerootSession.test.ts` traced back to the error-paging suite
  leaving `getProjectDir` memoized under its temp config dir. When neither
  half reproduces it alone, drop one file at a time: the REPL fullscreen
  failure needed `forkBench.test.ts` plus any later file that loads config.
- **Memory, not cores, sizes the run.** One `bun test` holds ~1 GB and peaks
  at ~2.6 GB, whatever the file count, so N workers cost N processes'
  worth. On the 48 GB desktop, twelve workers beside another session pushed
  RAM and swap past systemd-oomd's 90%, and oomd killed the whole terminal
  tab, Claudin included. The runner therefore takes the smaller of 80% of
  the cores and half the available memory at 2 GB a worker, and its watchdog
  kills a worker past 4 GB (or the largest past 75% of the free memory). A
  run that ends in `killed:` hit that watchdog. Note that `/tmp` is tmpfs
  there: what tests leave in it is RAM, which is why the workers' temp dirs
  are removed when they end.

### Process-global state a test file must put back

`bun test` runs every file in ONE process, in an order that shifts whenever a
test file is added or renamed. So a file that sets process-global state and
does not restore it owns that state for the rest of the run, and the failures
land in whatever happens to sort after it — never in the file that caused them.
Two of these went red on main in 2026-09 (#153) after #152 added one file:

- **The cwd (`setCwdState`).** `LSPTool.readonly.regression.test.ts` pointed it
  at a temp dir and deleted the dir in `afterAll` without restoring, so every
  later file resolving a repo-relative path got a dead directory:
  `Fixture missing: /tmp/lsp-regression-XXXX/src/providers/__fixtures__/vcr/…`
  from `FileReadTool`, and `Path "/tmp/lsp-regression-XXXX" does not exist`
  from `worktree.test.ts`.
- **`CLAUDIN_SIMPLE` (bare mode).** `FileReadTool.test.ts` and
  `autoOutlineOnElision.test.ts` set it at module load to skip skill discovery
  and never restored it. Under bare mode `saveKimiCredentials` short-circuits
  to `{success:false}` *before* it reaches the storage a test mocked — 11 kimi
  assertions failed on `undefined` while the mock was working perfectly — and
  ProviderManager's OAuth/preset flows never render, which is what the "TTY
  timeout" above actually was. That file is now the worked example of the fix:
  it was split into eight topic suites, and the pair it owned (`CLAUDIN_SIMPLE`
  plus `CLAUDIN_DISABLE_TOOL_RESULT_CACHE`) moved behind `useFileReadEnv()` in
  `src/tools/FileReadTool/__testutils__/fileReadHarness.ts`, which each suite
  calls at its own top level so the hooks register in THAT file's scope.
  Splitting a file that sets a global makes this mandatory rather than merely
  tidy: left at module scope in eight files, the first suite to finish runs the
  one `afterAll` and hands the tool-result cache back to the other seven, which
  then short-circuit `call()` on identical inputs and silently stop exercising
  the dedup paths they exist to test.
- **A config key `DEFAULT_GLOBAL_CONFIG` lacks.** Under `bun test`,
  `saveGlobalConfig` merges into one in-memory object, and
  `resetGlobalConfigForTests()` re-assigns only the default keys, so an
  optional key survives it. The Gemini picker tests (#327) left the legacy
  `openaiAdditionalModelOptionsCache` set; the reset empties the by-profile
  map, `getActiveOpenAIModelOptionsCache` falls back to the legacy key, and
  `providerNeutrality.invariant.test.ts` found Gemini models in the OpenAI
  picker. Clear such a key yourself before the reset
  (`clearActiveOpenAIModelOptionsCache()`).
To reproduce an order-dependent failure locally, take CI's file order from
`gh run view --log` — the local discovery order differs, so a plain `bun test`
will not show it. On bun 1.3.11 passing the files as arguments in that order
works: the junit order follows the arguments, and replaying the release run's
first 886 files that way reproduced its 8 failures (2026-12-18), which
then halved down to a 4-file set. #327 stayed green both ways on an earlier
1.3, so check the junit order first; if it does not follow the arguments,
copy the victim to a path that sorts after the leaker
(`src/…/zz/victim.test.ts`) and run the pair. CI's order is not stable even
for an unchanged file set — two #362 runs over the same 1214 files ordered
them differently — so a leak that predates a PR can go red on it. The console
prints only files with output; `--reporter=junit --reporter-outfile=<f>` shows
the order bun actually used. The order also follows the filesystem: a copy of
the tree under `/tmp` ran a pair the other way round from the checkout on
btrfs, so a leak a new suite brought (the streaming cover harness left the
legacy OpenAI options cache set, 2026-12-15) failed in the checkout only and
passed in the copy. A copy that passes does not make the failure the
machine's until the two junit orders agree.

That comparison has to be **in the same directory**, and it has to be the full
suite, because a third class of failure hides between the two: a test that reads
ambient state resolved from the *developer's own* `~/.claudin/settings.json`.
`apiMicrocompact.test.ts` asserted profile-gated behaviour without pinning the
profile, so `getCacheProfile()` ran in `auto` mode and went through
`tryGetActiveProvider()` — passing or failing on whether some earlier file in
the run had loaded a real provider. Six scripts under `scripts/bench/tokens/`
do exactly that. It reproduced as a **pair** (`bun test <one of them>
<the victim>`) on main as well, so it was never a regression; what changed was
the file order, when the 2026-08-16 `scripts/` reorg moved those files into
subdirectories. CI never saw any of it, having no settings file to load.

**Typecheck baseline:** `main` reaches **zero** `error TS` since #87, which
retired the fork's ~107 `TS2307` by adding a `.d.ts` next to each absent module
— see [build-system.md](build-system.md) for the import trap that creates. The
backlog used to be thousands deep (4624 on 2026-08-03). The gate is
`bun run typecheck:ci`, which fails only on errors a change adds against the
committed `typecheck-baseline.json`.

