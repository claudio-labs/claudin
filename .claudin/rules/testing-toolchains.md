---
paths:
  - "src/tools/GitTool/**/*.test.ts"
  - "src/tools/RefactorTool/**/*.test.ts"
---
# Testing — tests that run a real binary or toolchain (split from testing.md)

## Build-System Invariant Tests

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

