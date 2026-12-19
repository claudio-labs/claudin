---
paths:
  - "**/*.test.ts"
  - "**/*.test.tsx"
---
# Testing Strategy — Claudin Development Rules

Testing rules for Claudin's Bun-based test suite.


```bash
bun test                                   # full suite (608 files, ~9000 tests)
bun test src/path/to/file.test.ts          # single file
bun run test:parallel                      # full suite in parallel workers (what PR CI runs)
bun run test:coverage                      # lcov + heatmap at coverage/index.html
bun run test:provider                      # focused: providers/ + agent/context

# Always run before any PR touching src/providers/ or provider logic:
bun run test:provider

# Always run before any PR touching build system, telemetry, or network:
bun run verify:privacy
```

### The suite is the only gate that reads a path inside a string

A module path is rewritten by a codemod — and checked by tsc, and by the build's
pre-scan — only where a parser can recognise it as one: `from '…'`, `import('…')`,
`require('…')`, `mock.module('…')`. Tests name modules from plenty of other
places, and every one of those is invisible to all three gates:

- a repo-relative string handed to Bun's `file()`, e.g. `file('utils/sandbox/…')`
- a plain string ARRAY of specifiers, imported later in a loop
- `join(import.meta.dir, '…')` to read a source file and assert on its text
- a directory path passed to the tool under test
- a template literal building a cache-busting dynamic import (`?t=${Date.now()}`),
  which an alias codemod skips on purpose — a computed specifier cannot be
  rewritten safely without reading it

Eight files in `src/` do one of these (found by PR #88, which moved 708 files).
Each stayed green under tsc and under `bun run build:strict` while naming a path
that no longer existed; the only thing that reports it is the assertion that
depends on it running.

> **`bun test` exiting 1 with `0 fail` is a real failure, not a glitch.** A module
> that cannot be loaded is reported as `# Unhandled error between tests`, with the
> file name on the line above it and outside the pass/fail counts — so the summary
> reads `8922 pass / 0 fail` and the suite still exits non-zero. Read the tail of
> the output, not only the counts.

## Test File Structure

```typescript
import { describe, expect, test, beforeEach } from 'bun:test'

describe('MyModule', () => {
  // Arrange — shared setup
  let subject: MyClass

  beforeEach(() => {
    subject = new MyClass({ /* minimal config */ })
  })

  test('does the thing', () => {
    // Arrange
    const input = 'test input'
    // Act
    const result = subject.process(input)
    // Assert
    expect(result).toBe('expected output')
  })

  test('falls back on invalid input', () => {
    // Fallback pattern — never throw, return best-effort
    const result = subject.process('')
    expect(result).not.toBeNull()
  })
})
```

## Snapshot Testing

Use Bun's built-in `toMatchSnapshot()` for output format validation:

```typescript
test('formats provider list', () => {
  const output = formatProviderList(mockProviders)
  expect(output).toMatchSnapshot()
})
```

After changing output format:
```bash
bun test --update-snapshots src/path/to/file.test.ts
# Review diffs in .snap files before committing
```

## Provider Tests — Special Rules

Any change to `src/providers/*` or `src/agent/context/*` must run `test:provider` —
those are the two trees the script actually covers (see `package.json`):

```typescript
// src/providers/presets/myFeature.test.ts
import { describe, expect, test } from 'bun:test'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'

test('resolves provider from config', () => {
  // Use real config resolution, not mocked provider
  const provider = tryGetActiveProvider()
  expect(provider).toBeDefined()
})
```

**Never mock `tryGetActiveProvider()` in provider tests** — that defeats the purpose. Mock the config source instead.

### Provider-private block state goes through the whole render

A field a shim keeps on an Anthropic block for its own wire (Gemini's `extra_content`,
the Codex `codex` item state) breaks in two places no shim-only test reaches:

- `normalizeMessagesForAPI` rebuilds every `tool_use` from its standard fields
  (`src/agent/messages/normalize.ts`). A new field needs a carve-out beside the two that
  exist, or it is gone before the shim sees it: the Codex replay sent 0 of 10 calls under
  the backend's id until a live capture caught it.
- A redaction that runs after `normalizeMessagesForAPI` comes after its whitespace filter,
  so removing a block can leave a turn of blank text the Anthropic API rejects;
  `renderMessagesForAPI` re-runs the filter after `stripCodexItems`.

Pin both by rendering a history that carries the field through `renderMessagesForAPI`,
under the provider that keeps it and under one that must not see it
(`src/providers/shims/claude/renderMessages.test.ts`).

A live provider-switch check against a local mock: an Anthropic profile's `baseUrl` is not
what the SDK calls. Set `ANTHROPIC_BASE_URL` to the mock and run `claudindev --bare` (which
reads the profile's `apiKey`), or the request reaches the real API.

## Build-System Invariant Tests

These tests in `scripts/` enforce build correctness — always run when touching `scripts/build/build.ts`:

```bash
bun test scripts/build/feature-flags-source-guard.test.ts    # feature() flag consistency
bun test scripts/bench/tokens/measure-tool-schemas.test.ts   # tool schema size
bun test src/__tests__/upstreamCodename.test.ts              # upstream codename stays gone
bun test scripts/verify/pr-intent-scan.test.ts               # PR security scan
```

### A bench script cannot import `modelCost.ts`

A bare `bun scripts/…` run has no config loaded, and `getModelCosts` reads it
(the Opus 5.5 fast-mode check), so it throws `Config accessed before allowed`.
Bench price tables are local mirrors on purpose; each one's test compares its
Claude rows with `getModelCosts` under `bun test`, where the config loads
(`session-census.test.ts`, `forkBench.test.ts`, `relief-ceiling-sim.test.ts`).
A new mirror gets the same test.

### A fake binary on PATH needs `CLAUDIN_ENV_FILE`, not `process.env.PATH`

Setting `process.env.PATH` does NOT put a stand-in `gh`/`git` in front of the
real one for anything that goes through `exec()`. The bash provider writes an
environment snapshot on the process's FIRST `exec()` and every later command
runs `source <snapshot> && …`, re-exporting the PATH captured at that moment —
which under `bun test` usually belongs to a different test file. The lever that
works is `CLAUDIN_ENV_FILE` pointing at a script that prepends the directory,
plus `invalidateSessionEnvCache()`; `installFakeGh` in
`src/tools/GitTool/__fixtures__/fakeGh.ts` is the worked example.

The failure mode is what makes this worth a rule: the test does not error, it
silently runs the REAL binary. A `gh pr checks 1 --watch` written for a fake
answered with this repository's actual PR #1 and the suite stayed green in
isolation (where the file did happen to create the shell first) while failing
in a full run.

## Mocking — Boundary Only

```typescript
// ✅ Correct — mock at the network boundary
import { mock } from 'bun:test'

mock.module('src/providers/transport/client.js', () => ({
  createClient: () => ({ messages: { create: mock(() => Promise.resolve(mockResponse)) } })
}))

// ❌ Wrong — mocking internal logic hides real bugs
mock.module('src/shared/errors.js', () => ({
  isAbortError: () => false  // this hides real abort-handling bugs
}))
```

**A fixture that calls `mock.module` must not spell it.** `src/__tests__/mockModuleTargets.test.ts`
reads every `mock.module('…'` in test source as that suite's own mock and fails on a
target that does not resolve — a fixture string included (a tool that rewrites mocks
has to be tested on one). Build the call from a constant: `MOCK_MODULE` in
`src/tools/RefactorTool/__testutils__/fixtures.ts`.

### Cross-file mock leaks (critical)

`mock.restore()` resets `mock()`/`spyOn` spies but does NOT revert `mock.module()`.
Worse, Bun pre-applies every `mock.module()` specifier override for the WHOLE
`bun test` run — a mock in file B's `beforeEach` is active while file A runs, even
when A executes first, regardless of `--max-concurrency=1`.

- **Don't** write a test asserting on the REAL exports of a module any sibling file
  `mock.module`s (`src/platform/config/config.js` is the known case — mocked by
  `startupUpdateCheck.test.ts`). Extract the logic under test into a module nobody
  mocks (e.g. `privacyLevel.ts`) and test that.
- **Canonical teardown when you must mock a module:** snapshot the reals BEFORE
  mocking as a plain-object copy — `const real = { ...(await import('./x.js')) }`,
  never the live `import * as` namespace (it re-applies the stub) — then in
  `afterAll`/`afterEach` re-mock every module you mocked, both the relative form the
  file uses AND the `src/...` alias. Mocking a dep of a singleton (bootstrap/state)
  re-evaluates it → duplicate instances, so restore fully.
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
- **Do not observe behaviour through an event.** Analytics is gone from this
  fork, and the flake it used to cause is the reason to keep the lesson: a
  mocked `logEvent` collected the WHOLE process, so asserting `toEqual([...])`
  over the captured list passed only while no other module logged inside that
  window — and several logged fire-and-forget from a promise nobody awaited.
  Adding tests anywhere upstream was enough to move the timing and break a file
  that had not changed.

  The deeper problem outlived the flake. A test asserting on a captured event is
  observing a channel that exists **only because the test mocked it** — in the
  binary that call reached an empty function. Delete the event and the assertion
  does not go red, it goes vacuous. When a test needs to see an internal
  decision, give the code a decision record and read that:
  `getLastSummaryDecision()` in `toolResultSummarizer/decisionRecord.ts` is the
  worked example,
  and converting it kept two facts the event had flattened (a field stays
  *absent* rather than false where the concept does not apply; a count stays a
  count).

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
- **How to apply:** when a test drives production code that arms timers, record
  them and clear them at teardown *before* restoring the global they would call
  — wrap `globalThis.setTimeout` in `beforeAll`, collect the handles, and
  `clearTimeout` each one in `afterAll`. Restoring a dangerous global while a
  caller of it is still scheduled is the bug.

### A test that runs a real toolchain passes its own timeout

`cargo check` or `go vet` over a fresh fixture (cold target dir, cold build
cache) can run past bun's 5 s default on a CI runner. Past it, bun kills the
child (`killed 1 dangling process`, then `exitCode` is `null` with an empty
stderr) and runs `afterEach`, which deletes the fixture dir under the test's
still-running async call. A second, misleading error follows: the Refactor
suites reported "there is nothing to move", and the pair turned `main` red on
2026-12-15. Give such a test an explicit timeout (`}, 120_000)`, as the Go and
Rust tests in `RefactorTool.edgeCases.test.ts` do), and read a `null` exit code
beside "timed out" as this, not as a toolchain crash.

### Ink/React components load under `bun test`

They used not to: a chain reaching `src/terminal/ink.js` died on
`Cannot find module '@growthbook/growthbook'`, a package that existed only as a
build-time stub. Nothing imports it any more, and components are rendered in
tests through `renderToString` (`src/terminal/render/staticRender.tsx`) —
`src/agent/ui/messages/CollapsedReadSearchContent.test.tsx` is a worked example.
Pure logic (tree building, parsing, formatting, selection math) still tests
more cheaply in its own module re-exported from the `.tsx` (e.g.
`src/vcs/diff/ui/fileTree.ts` split out of `DiffFileList.tsx`).

> **`bun -e "import(...)"` is a FALSE NEGATIVE for importability** — it skips
> bunfig's `[test]` preload (`src/stubs/test-preload.ts`), so it can fail on
> modules `bun test` loads fine. Verify importability with an actual `bun test`,
> never `bun -e`.

### A branch that only runs on Node is tested under node

`bin/claudin` runs on Node; `bun test` runs everything on Bun, so a
`typeof Bun === 'undefined'` branch never executes there, and no stand-in
inside Bun replaces it for WebSockets: the name `ws` resolves to Bun's own shim
(it calls send callbacks but emits neither `upgrade` nor
`unexpected-response`), and the real package fails inside Bun ("Unexpected
server response: 101"). Until 2026-10-17 every Node WebSocket branch in the
tree was untested, and one had been dead for a whole `ws` major
(`ws.upgradeReq`, gone in ws 8: the headless transport never replayed its
buffer on Node).

- Bundle a driver with the CLI — `bun build <driver.ts> --target=node
  --outdir <tmp>` from `Bun.spawnSync([process.execPath, 'build', …])` — run it
  with `node`, and assert on the JSON line it prints. In-process `Bun.build`
  under `bun test` fails to resolve some `src/…` aliases the CLI resolves.
- Worked examples: `src/providers/transport/webSocket.node.test.ts` (the
  opener's Node branch against a real `WebSocketServer`) and
  `src/platform/headless/transports/WebSocketTransport.node.test.ts`.
- Bun's coverage does not count lines that ran in the subprocess; the node test
  is the proof for that branch, not the percentage.
- New WebSocket code goes through `openWebSocket`
  (`src/providers/transport/webSocket.ts`): the split is tested there once,
  and a caller that only hands over handlers is testable on Bun.

`src/stubs/test-preload.ts` also sets `CLAUDIN_CODEX_WEBSOCKET=0` for the run:
suites stub `fetch` to see what a Codex-backend request sends, and with the
socket on (its runtime default) that request would open a real connection to
chatgpt.com. A test of the socket path sets it to `1` itself.

## Coverage Targets

| Area | Target | Notes |
|------|--------|-------|
| `src/providers/*` | 80%+ | Provider abstraction is critical |
| `src/tools/*` | 70%+ | Each tool needs at least happy + error path |
| `src/shared/*` | 75%+ | Cross-cutting primitives used everywhere |
| Build scripts | 60%+ | Invariants via the guard tests |

**A cache-busting import hides coverage.** A suite that loads its subject as
`import(\`./x.js?t=${Date.now()}\`)` gets a fresh module instance per test, and the text
report does not add the instances up. `useCodexOAuthFlow.ts` read 78.9% under its whole
suite and 95.6% with only two of its tests run (`-t`) (2026-11-24).
Before you write a test for lines that read as uncovered in a file tested this way,
measure the suspect tests alone with `-t`.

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

Do **not** chase the percentage. It cannot tell a real assertion from
`expect(true).toBe(true)`, and the fifteen suites above are worth more than any
number it could report — they pin request-byte determinism (the prompt cache
stops hitting the moment it breaks — seven of them, from `toolResultMessages` to
`systemPromptStability`, are the prefix and marker guards mapped in cache.md §1),
per-filter reduction, the build-system invariants, and that a change scoped to
the Codex backend leaves every other provider's request alone. What
the ratio is good for is noticing a *loss*: a refactor that
deletes a suite along with the code it covered. Re-record deliberately with
`bun run test:floor:update`.

Both trees are walked because the first version was not: it measured `src/`
only, so deleting all four `scripts/` invariant suites left it green, reporting
"3/3 invariant suites present" while three of the four it should have been
counting no longer existed.

### Type-level tests (`*.types.test.ts`)

Compile-time assertions using `Expect<Equal<…>>` from
`src/shared/types/typeAssertions.ts`. They are enforced by `tsc` — that is, by
`bun run typecheck:ci` — not by the runner, so a broken invariant shows up as a
new diagnostic on the `Expect<…>` line. Each file also carries a `test()` or
two pinning the runtime half of the same invariant.

They exist where a type is load-bearing and documented only in prose:
`src/shared/types/utils.types.test.ts` (the three `DeepImmutable` carve-outs),
`src/platform/entrypoints/sdk/sdkUtilityTypes.types.test.ts` (`NonNullableUsage`'s
deviation from the SDK shape) and `src/tools/Tool.types.test.ts` (`BuiltTool<D>`
versus what `buildTool` actually spreads, including the fail-closed defaults).

Writing them is what surfaced two defects worth more than the assertions: the
`speed` intersection on `NonNullableUsage` was inert and justified by a false
claim about the SDK's `BetaUsage`, and `fingerprintDiagnostic` reported phantom
new errors whenever a file was added. Both are fixed. Watch for the tautology
trap in a new one — an assertion pinning "not null" against a field that was
never nullable passes with the whole mapping deleted, which is how three of the
first five in `sdkUtilityTypes.types.test.ts` shipped guarding nothing. Break
the production line and watch the assertion fail before believing it.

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

## What NOT to Test

- `dist/cli.mjs` — it's generated, test the source. The exception is what only
  the bundle shows (every `feature()` reads false under `bun test`): the system
  prompt characterization and `src/agent/cache/wirePrefix.e2e.test.ts`, which
  need `bun run build` first and say so when `dist/` is missing.
- `MACRO.*` constants — they're inlined at build time
- Provider presets in `providerConfig.ts` — covered by smoke test
- Feature flags set to `false` — dead code paths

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
- **Put back the `CLAUDIN_CONFIG_DIR` you found; don't delete it.** Deleting
  is harmless when it was unset, as in a plain `bun test`. Each worker sets
  it, though, so a suite that deleted it sent the rest of its worker to the
  developer's real `~/.claudin`. Thirteen suites did;
  `src/__tests__/configDirRestore.test.ts` now fails the next one.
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
- **The config dir is `CLAUDIN_CONFIG_DIR`.** `CLAUDE_CONFIG_DIR` is not read,
  so a suite that sets it isolates nothing; `envNaming.test.ts` fails on the
  stray name. Two MCP suites shipped it that way (2026-11-28). And
  `getProjectDir` is memoized by cwd alone, so a suite that points the config
  dir at a temp dir while something resolves the project dir must clear that
  memo too: the elicitation harness pinned a deleted `/tmp/elicit-hooks-*` dir
  for `rerootSession.test.ts` until it did (f14c972a).
- **MCP state that outlives a connection.** The era cache
  (`src/mcp/client/eraCache.ts`) is off under `NODE_ENV=test`; a suite that
  connects either leaves it off or points it at a temp dir with
  `setEraCacheDirForTests`, never at the developer's config home. A suite that
  flips `NODE_ENV` gets the real cache unless it also sets the config dir. The
  fetch memos (`fetchToolsForClient.cache` and its siblings) are keyed by the
  server's NAME, so a suite that connects a real server deletes its entries in
  `afterEach`: two files both naming a server `live` handed the first one's
  tools to the second, which then failed its `list_changed` test.
  A behavior that differs per protocol era gets a test on both eras
  (`src/mcp/__testutils__/eraServers.ts`), and a new server wire quirk is a
  rule in `wireRules.ts`, pinned against a real fixture server.

**How to apply:** snapshot in `beforeAll` (or at module load, beside the
assignment) and restore in `afterAll`, restoring *before* any `rmSync` of a dir
the state points at. Never `process.env.X = saved` when `saved` may be
`undefined` — that stores the literal string `"undefined"`; delete the key
instead. A suite whose subject reads one of these globals should also clear it
in `beforeEach` rather than trusting the order, the way
`oauthProviderAuth.test.ts` and `geminiCredentials.test.ts` already do.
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
**How to apply:** a test whose subject reads a global resolver — cache profile,
active provider, effort — must pin it in `beforeAll` and restore in `afterAll`,
the way `cacheProfile.test.ts` does. And when a suite is green in CI but red on
one machine, suspect the machine's config before the code.

The same file is **written**, not only read: nothing points the config dir at a
temp dir under `bun test` (the preload does not), so a test that reaches
`updateSettingsForSource('userSettings', …)` for real edits the developer's own
`~/.claudin/settings.json`. Code that saves user settings takes the store as a
parameter so its tests can hand in a fake one: `UserSettingsStore` in
`src/commands/autocompact/setting.ts` (`read` + `save`) is the worked example.
Hand the fake in even on a path that is not supposed to save: a break-probe
that lifts the guard turns it into a real write — the env-lock probe in
`ccCommandsPort.json` wrote `modelSettings` into a developer's file that way.
Read paths are pinned with `setFlagSettingsInline(…)` + `resetSettingsCache()`
instead, which merges above every file and touches none.

**Typecheck baseline:** `main` reaches **zero** `error TS` since #87, which
retired the fork's ~107 `TS2307` by adding a `.d.ts` next to each absent module
— see [build-system.md](build-system.md) for the import trap that creates. The
backlog used to be thousands deep (4624 on 2026-08-03). The gate is
`bun run typecheck:ci`, which fails only on errors a change adds against the
committed `typecheck-baseline.json`.

## Pre-PR Checklist

- [ ] `bun run build` passes
- [ ] `bun run smoke` passes (version + help)
- [ ] Focused tests pass (`bun test <file>`)
- [ ] `bun run test:floor` holds (15/15 invariant suites, ratio within 0.5pp)
- [ ] `bun run deadcode:ci` is clean (no declared dependency left unimported)
- [ ] `bun run deadcode:exports` reports no NEW unused exports
- [ ] If touching `src/providers/*`: `bun run test:provider`
- [ ] If touching build/telemetry/network: `bun run verify:privacy`
- [ ] If touching output format: snapshots reviewed and updated
- [ ] `bun run typecheck:ci` passes (the baseline is empty since #87, so any
      error is yours)
