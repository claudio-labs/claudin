---
name: container-background-timeout-never-fires
description: "ContainerTool background build/logs never time out: background() clears the exec timer; not fixed"
type: project
---

**Symptom:** a backgrounded ContainerTool op (`docker build`, `docker logs -f`) runs past its
`timeout` (default `DEFAULT_WALL_TIMEOUT_MS`) with no kill and no notice.

**Where:** `spawnBackground` in `src/tools/ContainerTool/run.ts` hands `timeout` to `exec`, then
`spawnShellTask` calls `shellCommand.background()`, whose `#cleanupListeners` clears that timer
(`src/shared/proc/ShellCommand.ts`, `background()` → `#cleanupListeners`).

**Repro:** none recorded.

**Status:** open (2026-11-01; re-checked 2026-11-08 — `spawnBackground` still hands `timeout` to
`exec`).

**Why not fixed:** Found while fixing Monitor, out of that PR's scope. A fix must not
reuse `monitorStream` as is: it streams output lines, which a docker build would flood — only the
deadline part applies.

**Evidence:** by reading. The same path made Monitor's 30-minute timeout dead; the red test
`MonitorTool.call > timeout_ms kills the monitor and says it expired` proved it before Monitor got
its own deadline in `monitorStream.ts` (#337).
