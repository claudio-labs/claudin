---
name: vcr-miss-outside-ci-writes-fixture
description: "Outside CI a VCR cassette miss runs the real call and writes the fixture into the repo, silently"
type: project
paths:
  - "src/providers/vcr.ts"
---

**Symptom:** a test that counts tokens past a quarter of the Read cap goes through `withTokenCountVCR`. With
no cassette for its exact input, and neither `CI` nor `VCR_RECORD` set, `withFixture` runs the real
function and writes `src/providers/__fixtures__/vcr/token-count-<hash>.json` under the cwd. Nothing fails,
so the test passes locally and the new file shows up in `git status`. On 2026-12-20 a new test in
`autoOutlineOnElision.test.ts` wrote one; it was removed and the test now records its own `{ tokenCount:
null }` cassette in a temp dir.

**Where:** `src/providers/vcr.ts:75-87` (`withFixture`): only `env.isCI || process.env.CI` refuses a miss.

**Repro:** a test whose body is over 6,250 estimated tokens and under the 25k cap, with no cassette, run
with `bun test` outside CI: the fixture appears.

**Status:** open, 2026-12-20. CI is safe (a miss throws there).

**Why not fixed:** found while building `perf/fewer-turns-tool-chains`; the user kept it out of that PR as
test infrastructure. The fix is likely to throw on a miss under `bun test` unless `VCR_RECORD=1`, after
checking which suites rely on recording locally.
