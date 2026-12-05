---
name: container-panel-watcher-never-restarts-after-idle
description: The footer's docker panel stopped its `docker events` watcher after 60 min with no user input and nothing restarted it for the rest of the REPL mount — new stacks never got the 󰡨 icon, old rows froze; FIXED 2026-12-05 on branch fix/container-panel-idle-restart (restart on next input); plain `docker run` containers never show, by design
type: project
paths:
  - "src/containers/hooks/useContainerStatus.ts"
  - "src/containers/project.ts"
---

**Symptom:** in a long session, a compose stack brought up in the project gets no `󰡨 (N)` in the
footer, and rows already listed keep their old state. A fresh `claudin` in the same cwd shows it.

**Where:** `useContainerStatus` (`src/containers/hooks/useContainerStatus.ts`): the idle interval
(~L68-76) calls `watcher.stop()` and clears itself once `getLastInteractionTime()` is 60 min old,
and the effect's deps are `[enabled, store]` (~L84), which never change while the REPL is mounted.
`lastInteractionTime` moves only on user input (`App.tsx` input handler, `REPL.tsx` effect on
`inputValue`/`submitCount`), so an hour away from the keyboard — or one long autonomous turn in auto
mode — is enough. `usePrStatus`, which the comment says it copies, restarts because its effect
depends on `isLoading`; this one deliberately does not re-run on a turn boundary, which made the stop
permanent.

**Not this bug:** a container started with plain `docker run` carries no compose labels and is never
listed (`filterToProject`, `project.ts` header comment) — the 12-04/05 ferrous-dns session's
Postgres/pgbouncer containers were all `docker run -d --name …`. A stack brought up in a subdirectory
counts only inside a git repo whose root is not `$HOME` (`ownsNestedStacks`).

**Repro of the working path (2026-12-05, v1.2.4):** scratch dir with `git init` and a `compose.yaml`
running `alpine:latest` `sleep infinity`, `docker compose -p <name> up -d`, then
`scripts/dev/tui-probe.ts start <name> --cwd <dir> --accept-trust` → footer `▶ 󰡨 (1)`; `--scale` to 2
mid-session → `(2)` within a second; survives `/clear`. The idle path itself was not reproduced (it
needs a 60-min clock).

**Status:** fixed 2026-12-05 on branch `fix/container-panel-idle-restart` (not merged yet). The idle
check no longer clears itself: it stops the watcher when idle and starts a new one on the first check
after input returns, unless docker already reported itself unusable (`disabledRef`). The new watcher's
first snapshot reconciles the frozen rows. Coming back can take up to `IDLE_CHECK_MS` (60 s) to wake
the panel. A turn longer than an hour with no keystroke still pauses the panel until the next input:
`lastInteractionTime` does not count agent activity.

**Tests:** `src/containers/hooks/useContainerStatus.test.tsx` mounts the hook in a real Ink root,
spies `startContainerWatcher`, captures the 60 s interval from `setInterval` and ticks it under
`setSystemTime`. The hook is at 100%. `scripts/migrations/probes/useContainerStatus.json` has 17
probes and all of them go red.
