---
name: full-suite-local-main-fails-2026-11-30
description: A full `bun test` on a CLEAN main tree (de919db8) in this checkout fails 82 tests on 2026-11-30 — loopPrefix.invariant "next turn via resume" drops the thinking block (77), autoCompact calculateTokenWarningState (3), microCompact (1), bootSnapshot auth login --help (1, the developer's active profile has no API key) — all pass alone; compare failure NAMES against a main run before blaming a branch
type: project
---

**Symptom (2026-11-30, main = de919db8, this checkout, bun 1.3.11, 566 s):** 21844 pass / 82 fail,
exit 1. A branch run shows the same 82 plus whatever the branch adds.
- `src/agent/cache/loopPrefix.invariant.test.ts` — 77 × `every attachment type a tool adds mid-turn
  > … next turn via resume`: `findPrefixBreak` reports "request 2 changed message 1 (assistant) that
  request 1 had sent" — the resent assistant message has lost its `thinking` block (`sig_1`), the
  `tool_use` survives. Passes alone (and in a 22-file run with the other cache invariant suites).
- `src/agent/compact/autoCompact.test.ts` — 3 × `calculateTokenWarningState` (percentUntilAutoCompact).
- `src/agent/compact/microCompact.test.ts` — 1.
- `src/platform/main/__tests__/bootSnapshot.test.ts` — `per-subcommand --help matches snapshot`:
  `bin/claudin auth login --help` exits 1 with "API key required for the active /provider profile".
  Ambient config, not the build: with `CLAUDIN_CONFIG_DIR=<empty dir>` the same command prints the
  help, status 0. Fails alone too.

**Repro:** `bun test` from the repo root on main. To compare a branch: `git stash push -u`, run the
full suite, `git stash pop`, then diff `grep '^(fail)'` name sets (`sed 's/ \[[0-9.]*ms\]$//'`).
Done for `feat/gemini-addendum-levers` on 2026-11-30: 83 vs 82 — the one extra name was
`converse.cassette › an exception frame mid-stream keeps its type: a throttle is a 429` (expected 429,
got 500), which was **stale node_modules**: #381 bumped `@aws-sdk/client-bedrock-runtime` to 3.1179
that day and the local install still had 3.1045. `bun install` fixed it; bun.lock unchanged.

**2026-12-01: no longer reproduces.** Full runs in this checkout were 0 fail and exit 0 on
`fix/antigravity-refresh-race` (main + 2 commits, 21932 pass) and on `fix/antigravity-login-and-prompt`
(22040 pass). The cause was never found. If the 82 names come back, this memo still holds the recipe.

**Status (11-30):** open, cause not investigated (the loopPrefix one smells like an order-dependent leak —
the testing rule's bisect recipe applies; on 2026-11-10 a full run here was 0 fail, so something
between e356d676 and de919db8, or the environment, changed). CI is green on main.

**Why not fixed:** found while verifying an unrelated feature; out of scope.
**How to apply:** a branch is only responsible for failure NAMES not in main's set, and
`bun install` after a dependabot merge before trusting a full run.
