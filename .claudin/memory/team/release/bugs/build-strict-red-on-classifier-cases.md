---
name: build-strict-red-on-classifier-cases
description: "`bun run build` says 1 import is NOT in the baseline and build:strict fails; not yours; open 12-30"
type: project
paths:
  - "src/permissions/__testutils__/classifierCases.ts"
  - "scripts/build/build.ts"
---

**Symptom:** every `bun run build` prints `4 unresolved import(s) stubbed to noop, 1 NOT in the baseline`, and
`bun run build:strict` stops with `1 unresolved import(s) not in the baseline`. On a branch it reads as an import you
broke.

**Where:** the import is `../format.js`, found in `src/permissions/__testutils__/classifierCases.ts`. That file holds
hand-written cases for the auto-mode classifier, so it is most likely source text inside a case that the build's
pre-scan takes for a real import (inferred, the file was not read).

**Repro:** `bun run build:strict`. Seen on 2026-12-30 over `fa7f8b65`, in a tree that had not touched that file.

**Status:** open, 2026-12-30. No CI gate runs it: #445 went green with it red.

**Why not fixed:** met while checking an unrelated change (#445). If the count goes above 1, or the name is another one,
the new import is the branch's.
