---
name: pr-ci-test-parallel
description: PR CI runs test:parallel (#411), 14-17 → ~6.5 min; release stays serial — it caught a leak 12-18
type: project
scope: ci/tests
impact: structural
---

**Decision:** the PR Checks `tests` job runs `bun run test:parallel` (3 workers on the 4-core runner) instead of one serial `bun test`. The release workflows keep the serial run. PR #411, branch `ci/parallel-tests`, green on 2026-12-16.

**Why:** measured over the PR Checks history. Before: the `smoke-and-tests` job took 827–1024 s and its test step 773–969 s (8 runs, main and other PRs, 2026-12-12 to 12-16). After: the `tests` job took 364–404 s and the step 336–376 s (5 runs of #411). Smoke moved to the parallel `checks` job (~50 s), so the whole workflow ends in ~6.5 min. The slowest worker bounds it (300–375 s); the round-robin split balances file counts, not run time.

**What changes for a teammate:**
- A red `tests` job on a test the PR never touched is usually load or order, not the PR. The first #411 runs went red on a different test each time, and all of them were fixed in #411:
  - a nondeterministic order
  - two GitTool timing assumptions
  - a pipeline test past bun's 5 s default, whose unfinished promise then failed the next test
  - an MCP test that waited on the server's ack instead of the client's listen
  - a fixed 10 ms wait in `useReplExit.test.tsx`
  - the REPL transcript search ([[transcript-search-enter-before-count-drops-query]]). That one was a product bug: the search never re-ran once the deferred messages arrived.
- A failure that comes and goes in the same file order is load, not order. Test that by running the worker's slice twice. `useReplExit` looked order-dependent until the same position failed one run and passed the next.
- A test that ran 3–5 s in CI on bun's 5 s default is the next flake. The #411 sweep mined four CI logs for those tests and gave the four left on the default their own timeout.
- Adding a test file reshuffles the split, so a latent cross-file leak can surface on an unrelated PR. The worker's slice reproduces it. The isolation model is described under "Parallel runs" in `.claudin/rules/testing.md`.
- Before blaming the parallel runner, remember that the serial run has the same shared-process state. The parallel runner only changes each file's neighbours and adds load.

**Re-asked 2026-12-18, kept serial.** The user asked to move the release to `test:parallel`, thinking it had been left behind. The reason it stays serial is in `scripts/verify/test-parallel.ts:17-19`. Only the serial run puts every file in one process, so it alone catches a leak between files the split puts in different workers. That day it did: release run 50273962335 on `49f2ebba` failed 8 tests that PR Checks passed on the same SHA. `resetGlobalConfigForTests` had left activeProvider's Antigravity profile cached. After the explanation the user chose fixing the leak (#415) over switching. A serial `bun test` on push to main, which would catch such a leak at merge time, was offered and not taken up. A release that goes red while PR Checks stays green on the same SHA is a cross-worker leak first; [[full-suite-in-ci-portability]] has the triage.

**Rejected:** a process per test file (full isolation) was raised and not pursued. It is unmeasured, but the per-file startup over ~1625 files would likely eat most of the speed-up. A blanket `--timeout` bump for the workers was not chosen; slow tests get explicit per-test timeouts, following the repo convention.

**Evidence:** PR #411. On 2026-12-16, 10 local `test:parallel` runs used 3-, 5- and 8-worker splits on a 16-core desktop, and 4 went red. The red runs were the transcript search (twice), `useReplExit` and `REPL.fullscreen … [ dumps … v renders`. The last one failed once on an empty file and was not investigated then; it was a product race, fixed 2026-12-22 ([[dependabot-bumps-2026-12-22-audited]]). After the fixes on 2026-12-17, all three splits ran green.

The same session found 12 of 138 test files that `mock.module` a module and never put the real one back. Eleven were fixed. `lsp/config.test.ts` keeps its `lspPluginIntegration` stub on purpose, as its own comment says. A 4-run A/B on the 8-worker split was green with the fixes and without them.

Two older flakes are still open: `kimiCredentials` concurrent refresh and `ProviderManager manual model step`. The ProviderManager test got a 30 s timeout after it took 4.35 s on CI. Whether the timeout was its cause is unknown.
