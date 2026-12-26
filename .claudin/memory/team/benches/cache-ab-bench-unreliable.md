---
name: cache-ab-bench-unreliable
description: "cache-ab-bench.ts swings ~5x between runs of one build; measure cache with session-cache-ab.ts"
type: project
---

`scripts/bench/ab/cache-ab-bench.ts` gave a read:write ratio of 0.73, 1.06, 2.57, 3.39 and 3.68 in
consecutive runs of the same binary, flags and cwd (2026-06-08). One run of it is noise.

**Why:** likely the order of the tool calls, which changes what the warm-up turns hit. Never traced.

**How to apply:**
- Measure a cache change with `scripts/bench/ab/session-cache-ab.ts`
  ([[session-cache-ab-bench-2026-09-23]]), as [[defer-cache-marker-shipped]] did. If this script is used at
  all: `--runs=3` or more, and the median.
- Two faults this note used to warn about are fixed in the script, whose header lists them. Its rows are per
  request, no longer running totals, and a side that exits non-zero prints `BLOCKED` with its stderr. Numbers
  recorded before that came from the broken version, the r:w 0.97 → 10.48 of 2026-06-07 among them.
- `claude` used to exit 1 after ~17 s under its `spawnSync`. The cause was not found, and nobody has checked
  since whether it still does.
