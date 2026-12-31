---
paths:
  - "scripts/**/*.test.ts"
---
# Testing — build-system and bench script tests (split from testing.md)
## Build-System Invariant Tests

These tests in `scripts/` enforce build correctness — always run when touching `scripts/build/build.ts`:

```bash
bun run test scripts/build/feature-flags-source-guard.test.ts    # feature() flag consistency
bun run test scripts/bench/tokens/measure-tool-schemas.test.ts   # tool schema size
bun run test src/__tests__/upstreamCodename.test.ts              # upstream codename stays gone
bun run test scripts/verify/pr-intent-scan.test.ts               # PR security scan
```

### A bench script cannot import `modelCost.ts`

A bare `bun scripts/…` run has no config loaded, and `getModelCosts` reads it
(the Opus 5.5 fast-mode check), so it throws `Config accessed before allowed`.
Bench price tables are local mirrors on purpose; each one's test compares its
Claude rows with `getModelCosts` under `bun test`, where the config loads
(`session-census.test.ts`, `forkBench.test.ts`, `relief-ceiling-sim.test.ts`).
A new mirror gets the same test.

