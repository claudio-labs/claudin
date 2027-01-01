---
paths:
  - "**/*.test.ts"
  - "**/*.test.tsx"
---
# Testing Strategy — Claudin Development Rules

Testing rules for Claudin's Bun-based test suite.

```bash
bun run test                               # full suite, every file isolated
bun run test src/path/to/file.test.ts      # one file or more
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

Scoped companions — each loads on its own paths, beside this core: `testing-providers.md` (`src/providers/**/*.test.ts`, `src/agent/context/**/*.test.ts`, `src/platform/headless/transports/**/*.test.ts`); `testing-scripts.md` (`scripts/**/*.test.ts`); `testing-toolchains.md` (`src/tools/GitTool/**/*.test.ts`, `src/tools/RefactorTool/**/*.test.ts`); `testing-ink.md` (`**/*.test.tsx`); `testing-types.md` (`**/*.types.test.ts`); `testing-mcp.md` (`src/mcp/**/*.test.ts`).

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

### What a file leaves to the next: nothing, as long as it is isolated

`bun run test` is `bun test --isolate`, and so are `test:parallel`, `test:coverage`,
`test:provider` and break-probe. Each file gets modules, globals, environment, cwd
and timers of its own, so what one mocks, memoizes or sets is gone in the next
(probed on Bun 1.5.0, 2026-12-31). Files still share the process and the disk: an
exit, a child left running, what a `test:parallel` worker wrote in its config dir.

- **Run more than one file with `bun run test <files>`, not with a bare `bun test`.**
  Bare, they share it all again, and about 130 tests of the full suite fail on what
  an earlier file left. `bunfig.toml` has no switch for it.
- `mock.restore()` resets `mock()`/`spyOn` spies but does NOT revert `mock.module()`:
  within a file, every later test still gets the mock.
- **Canonical teardown when tests of one file need the module mocked and real:** snapshot the reals BEFORE
  mocking as a plain-object copy — `const real = { ...(await import('./x.js')) }`,
  never the live `import * as` namespace (it re-applies the stub) — then in
  `afterAll`/`afterEach` re-mock every module you mocked, both the relative form the
  file uses AND the `src/...` alias. Mocking a dep of a singleton (bootstrap/state)
  re-evaluates it → duplicate instances, so restore fully.

> `docs/tech/testing/reference.md` — "Cross-file mock leaks (critical)" has the incidents from when files shared a process.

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

> Moved to `docs/tech/testing/reference.md` — "A reset that clears a signal disarms production wiring for the rest of the run": the history and the incidents behind this section.

### A leaked stdlib mock, and the timer that outlives it

A timer a test arms under a stub fires after the real global is back:
`useReplExit`'s 10 s failsafe called `process.kill(process.pid, 'SIGKILL')`
ten seconds into whatever file bun had reached, and the run died with exit 137
and no output. Isolation drops a file's timers when it ends; until then they fire.

- **How to apply:** when a test drives production code that arms timers, record
  them and clear them at teardown *before* restoring the global they would call
  — wrap `globalThis.setTimeout` in `beforeAll`, collect the handles, and
  `clearTimeout` each one in `afterAll`. Restoring a dangerous global while a
  caller of it is still scheduled is the bug.

> Moved to `docs/tech/testing/reference.md` — "A leaked stdlib mock, and the timer that outlives it": the history and the incidents behind this section.

### The test preload (`src/stubs/test-preload.ts`)

> **`bun -e "import(...)"` is a FALSE NEGATIVE for importability** — it skips
> bunfig's `[test]` preload (`src/stubs/test-preload.ts`), so it can fail on
> modules `bun test` loads fine. Verify importability with an actual `bun test`,
> never `bun -e`.

`src/stubs/test-preload.ts` also sets `CLAUDIN_CODEX_WEBSOCKET=0` for the run:
suites stub `fetch` to see what a Codex-backend request sends, and with the
socket on (its runtime default) that request would open a real connection to
chatgpt.com. A test of the socket path sets it to `1` itself.

It also points `CLAUDIN_CONFIG_DIR` at a temp dir when nothing set it, for the
run and for every CLI a test starts. That variable names the Keychain item too:
without it, a suite that booted the bundle moved the developer's real logins to
the new format and signed their released Claudin out (2026-12-23).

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
(29.86% as of 2026-10-01, over `src/` and `scripts/`) and the check fails when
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
src/agent/cache/midTurnPrefix.invariant.test.ts
src/agent/cache/wirePrefix.e2e.test.ts
src/agent/cache/imageFrontier.invariant.test.ts
src/agent/attachments/renderStability.invariant.test.ts
src/tools/toolSchemaStability.invariant.test.ts
src/agent/prompts/systemPromptStability.invariant.test.ts
src/providers/shims/codex/providerNeutrality.invariant.test.ts
```

Do **not** chase the percentage. It cannot tell a real assertion from
`expect(true).toBe(true)`, and the sixteen suites above are worth more than any
number it could report — they pin request-byte determinism (the prompt cache
stops hitting the moment it breaks — eight of them, from `toolResultMessages` to
`systemPromptStability`, are the prefix and marker guards mapped in cache.md §1),
what the Bash filter takes out of real captures, the build-system invariants, and
that a change scoped to the Codex backend leaves every other provider's request
alone. What the ratio is good for is noticing a *loss*: a refactor that
deletes a suite along with the code it covered. Re-record deliberately with
`bun run test:floor:update`.

> Moved to `docs/tech/testing/reference.md` — "The test floor (`bun run test:floor`)": the history and the incidents behind this section.

## What NOT to Test

- `dist/cli.mjs` — it's generated, test the source. The exception is what only
  the bundle shows (every `feature()` reads false under `bun test`): the system
  prompt characterization and `src/agent/cache/wirePrefix.e2e.test.ts`, which
  need `bun run build` first and say so when `dist/` is missing.
- `MACRO.*` constants — they're inlined at build time
- Provider presets in `providerConfig.ts` — covered by smoke test
- Feature flags set to `false` — dead code paths

> Moved to `docs/tech/testing/reference.md` — "Verifying attachments/system-reminders at runtime": the history and the incidents behind this section.

## Known full-suite flakes & the typecheck baseline
### Parallel runs (`bun run test:parallel`)

- **Put back the `CLAUDIN_CONFIG_DIR` you found; don't delete it.** Deleting
  is harmless when it was unset, as in a plain `bun test`. Each worker sets
  it, though, so a suite that deleted it sent the rest of its worker to the
  developer's real `~/.claudin`. Thirteen suites did;
  `src/__tests__/configDirRestore.test.ts` now fails the next one.

> Moved to `docs/tech/testing/reference.md` — "Parallel runs (`bun run test:parallel`)": the history and the incidents behind this section.

### Process-global state a test file must put back

Isolation puts it back between files. This is for the tests of one file, and for
what is on disk.

- **The config dir is `CLAUDIN_CONFIG_DIR`.** `CLAUDE_CONFIG_DIR` is not read,
  so a suite that sets it isolates nothing; `envNaming.test.ts` fails on the
  stray name. Two MCP suites shipped it that way (2026-11-28). And
  `getProjectDir` is memoized by cwd alone, so a suite that points the config
  dir at a temp dir while something resolves the project dir must clear that
  memo too: the elicitation harness pinned a deleted `/tmp/elicit-hooks-*` dir
  for `rerootSession.test.ts` until it did (f14c972a).

**How to apply:** snapshot in `beforeAll` (or at module load, beside the
assignment) and restore in `afterAll`, restoring *before* any `rmSync` of a dir
the state points at. Never `process.env.X = saved` when `saved` may be
`undefined` — that stores the literal string `"undefined"`; delete the key
instead. A suite whose subject reads one of these globals should also clear it
in `beforeEach` rather than trusting the order, the way
`oauthProviderAuth.test.ts` and `geminiCredentials.test.ts` already do.

> Moved to `docs/tech/testing/reference.md` — "Process-global state a test file must put back": the history and the incidents behind this section.

**How to apply:** a test whose subject reads a global resolver — cache profile,
active provider, effort — must pin it in `beforeAll` and restore in `afterAll`,
the way `cacheProfile.test.ts` does. And when a suite is green in CI but red on
one machine, suspect the machine's config before the code.

The user settings file is **written**, not only read, and a `test:parallel` worker shares it: a test that
reaches `updateSettingsForSource('userSettings', …)` for real changes what every later file
reads. Until 2026-12-23 it was the developer's own `~/.claudin/settings.json`, because the
preload set no config dir. Code that saves user settings takes the store as a
parameter so its tests can hand in a fake one: `UserSettingsStore` in
`src/commands/autocompact/setting.ts` (`read` + `save`) is the worked example.
Hand the fake in even on a path that is not supposed to save: a break-probe
that lifts the guard turns it into a real write — the env-lock probe in
`ccCommandsPort.json` wrote `modelSettings` into a developer's file that way.
Read paths are pinned with `setFlagSettingsInline(…)` + `resetSettingsCache()`
instead, which merges above every file and touches none.

## Pre-PR Checklist

- [ ] `bun run build` passes
- [ ] `bun run smoke` passes (version + help)
- [ ] Focused tests pass (`bun run test <files>`)
- [ ] `bun run test:floor` holds (16/16 invariant suites, ratio within 0.5pp)
- [ ] `bun run deadcode:ci` is clean (no declared dependency left unimported)
- [ ] `bun run deadcode:exports` reports no NEW unused exports
- [ ] If touching `src/providers/*`: `bun run test:provider`
- [ ] If touching build/telemetry/network: `bun run verify:privacy`
- [ ] If touching output format: snapshots reviewed and updated
- [ ] `bun run typecheck:ci` passes (the baseline is empty since #87, so any
      error is yours)
