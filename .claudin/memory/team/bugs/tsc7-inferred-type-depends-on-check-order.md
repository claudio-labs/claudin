---
name: tsc7-inferred-type-depends-on-check-order
description: A type error in a file you did not touch can be yours; TS 7 infers some unions by check order
type: project
paths:
  - "src/tools/FileEditTool/FileEditTool.ts"
  - "src/tools/FileEditTool/FileEditTool.cover.test.ts"
---

**Symptom:** `bun run typecheck` fails in a file the branch never changed, while the base commit is clean. On
2026-12-25 it was `TS2339: Property 'meta' does not exist` at `FileEditTool.cover.test.ts:212`, on a branch that
had only added modules and imports elsewhere.

**Where:** `FileEditTool.validateInput` declares no return type, so its result is an inferred union of refusal
objects, and only some have `meta`. Whether `r.meta` compiled changed with the import graph. That the cause is the
order tsc checks files in is inferred, not traced in the compiler. `FileWriteTool.validateInput` declares none
either.

**Repro:** none on demand. It appeared when PR #438 changed which modules import which.

**Status:** open, worked around on 2026-12-25 in PR #438: the test matches `{ meta: … }` against the whole result
instead of reading the property. The return types are still undeclared.

**Why not fixed:** declaring `Promise<ValidationResult>` would lose `meta`, which that type does not have.

Before calling a type error old, run the typecheck on a clean checkout of the base: this one was taken for a
pre-existing error for most of a session. Then make the failing line independent of the inferred union.
