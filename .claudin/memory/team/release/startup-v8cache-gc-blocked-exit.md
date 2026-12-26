---
name: startup-v8cache-gc-blocked-exit
description: "The launcher's v8cache sweep deleted a new cache before it filled; #437 moves it to the housekeeping"
type: project
paths:
  - "bin/claudin"
  - "src/platform/cleanup.ts"
---

**Fixed in #437, merged 2026-12-25.** The launcher sweeps nothing. `cleanupOldCompileCache`
(`src/platform/cleanup.ts`) takes the entries over 14 days old, ten minutes into a session, and leaves the
folders. A machine that only runs short commands keeps its old entries. Until that day this note said a
detached sweep, once a day behind a `.gc-stamp`, had fixed it on 2026-07-13. No commit in this clone holds
that code, on any branch.

**What it did.** Node makes the cache's fingerprint folder when the launcher turns the cache on, and fills it
at exit. In between the sweep found it empty and removed it, and nothing was written. A config dir with no
cache never got one. By the code, neither did a new Node version, nor a cache whose entries all passed the 14
days. An npm install escaped at first: `scripts/postinstall-warmup.mjs` filled the cache with the sweep off.
- On a Mac with node 26.15.1, `mcp list` took 812 and 778 ms with the sweep (medians of 12) and 571 and 561 ms
  with it off. The cache ended with 0 files against 172. Main against #437: 712 and 522 ms.
- What July found was the other half. With a large cache (9.8k files, 209 MB) the pending sweep kept the
  process alive and added 334 ms to every launch.
- The native binary never runs the launcher: `mcp list` 271 ms, `--version` 74 ms (v1.2.10). This is about
  checkouts and the Node fallback.

**Why:** the two halves pull apart. A small cache was deleted, a large one delayed the exit, so no sweep
belongs in the launcher.

**How to apply:** measure with a scratch `CLAUDIN_CONFIG_DIR` and count the files in its `v8cache`, not only
the time.

**A startup checkpoint over an `await` over-counts** (`CLAUDIN_PROFILE_STARTUP=1`): it also holds whatever
background work drains meanwhile. `setup_after_release_notes` read 135 ms, and removing the block saved 24.
Remove the suspect and compare `repl_first_paint`; never trust the delta.

**Tried on the Node path, not worth repeating (2026-07-13 and 14; ~720-770 ms to first paint, floor ~500-600):**
- Deferring awaited I/O (the CLAUDE.md includes scan, `getRecentActivity`): 723 against 730 ms, N=18. What comes
  before the paint is CPU: module eval, then the React/Ink mount.
- `--max-semi-space-size=64/128`: 772 against 775 and 777 ms.
- Deferring `getTools`: `marked` and `yaml` stay eager, through `claudemd.ts` and the settings parser.
- Turning the compile cache off: +146 ms.

What moved it was the compiled binary, 727 to 409 ms: [[compile-binary-distribution]].
