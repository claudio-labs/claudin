---
name: break-probe-watchdog-misses-leaked-processes
description: break-probe's RSS cap sees only the bun test pid; leaked child processes OOM-kill the run
type: project
paths:
  - "scripts/migrations/break-probe.ts"
---

**Symptom:** a break-probe run ends with exit 137 at a different probe each time. On 2026-12-14 `replCover.json` died at the 7th, the 13th and the 28th probe. The mutation in flight stays in the source because the restore in `finally` never runs. `journalctl --user -g oom` shows "The kernel OOM killer killed some processes in this unit" for the scope it ran in. The probe in flight is not the cause: run alone, the 13th finished red with 4 KB of output.

**Where:** `scripts/migrations/break-probe.ts`, `runSuite()`. The 8 GB watchdog reads `ps -o rss= -p <pid>` of the `bun test` child only, and nothing kills what the suite spawned. Processes that outlive a run stay in the same cgroup and add up across probes. Here they were `gh pr view` calls: a live-mounted `<REPL>` polls `fetchPrStatus` every 2 s from `usePrStatus` (the footer PR pill), in the cwd, with the developer's `gh` auth. One run of the four REPL cover suites left 1,109 tasks behind.

**Repro:** `systemd-run --user --scope --unit=claudin-test-x -p MemoryMax=6G -q bun test <suite>`, then `systemctl --user status claudin-test-x.scope`. A clean suite's scope is gone within seconds; a leaky one lists what survived.

**Status:** open (2026-12-14). The REPL leak was fixed on `refactor/arch-slice-ownership`: `replLiveHarness.tsx` spies `fetchPrStatus` to answer "no PR". break-probe still neither sees nor kills a suite's descendants.

**Why not fixed:** outside the slice-ownership round's scope. Until it is, run specs in a repo copy inside a memory-capped scope ([[break-probe-harness]]), so a kill leaves the mutation in the copy and not in the tree.
