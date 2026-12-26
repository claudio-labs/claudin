---
name: growthbook-source-dead-stub-is-real
description: "CLOSED: a whole-module build stub leaves its source dead but tested; growthbook deleted 2026-09-25"
type: project
---

**Closed, and kept for the shape of the trap.** Older notes still describe the dead half as if it shipped.

**Why:** measured 2026-09-15, `scripts/build/no-telemetry-plugin.ts` replaced the whole growthbook module in
the bundle. Flag resolution had two implementations with different rules: a 986-line source that ran only
under `bun test`, and a ~200-line stub string that ran only in `dist/`. A test could not see the shipped
behaviour at all. The stub became the source on 2026-09-18, and every gate was inlined and the module deleted
on 2026-09-25 ([[upstream-flag-gates-removed-claudin-killswitches]]).

**How to apply:**
- A build-time stub that replaces a whole module makes its source dead while every test of it stays green.
- Deleting a stubbed module means deleting its stub key in the same change. A key that stops matching does not
  fail: it bundles the real module. `scripts/build/no-telemetry-stubs-resolve.test.ts` reports such a key and
  stays green.

Related: [[bash-parser-unreachable-behind-tree-sitter-flag]] is the same class of finding, a complete and
tested implementation that cannot run, reached from the flag side.
