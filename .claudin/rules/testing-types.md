---
paths:
  - "**/*.types.test.ts"
---
# Testing — type-level tests (split from testing.md)

## Coverage Targets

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

