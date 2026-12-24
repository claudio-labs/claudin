---
name: bash-silent-exit-1-when-tmp-full
description: With /tmp full a Bash command prints nothing and nobody says why; its exit status is right since 12-24
type: project
paths:
  - "src/platform/shell/bashProvider.ts"
  - "src/platform/shell/Shell.ts"
---

**Symptom:** every Bash call, `true` included, comes back as `Exit code 1` with no other output,
until space is freed on the tmpfs that holds the session's task files. Seen 2026-12-04 in
ferrous-dns session ee02c51e: a bench was filling the scratchpad, three calls in a row failed
(`kill …; df …`, `df -h /tmp`, `true`), and the next one, which deleted files, ran.

**Where:** the wrapper joins the command and `pwd -P >| /tmp/claude-<id>-cwd` with `&&`
(`bashProvider.ts`, the `commandParts` join), so the wrapper's exit is the cwd write's. Its error
goes to the task output file, on the same full tmpfs, and is lost. `Shell.ts` swallows the failed
cwd read with a `logError`. Nothing in `src/` maps `ENOSPC` on this path.

**Repro:** `bash -c 'true && pwd -P >| /dev/full' >/dev/full 2>&1; echo $?` prints `1` and nothing
else, which is the wrapper's shape with both writes failing. An in-process repro needs a full tmpfs,
which needs root, or a seam for the free-space check.

**Status:** half fixed on `fix/shell-compat`, 2026-12-24. The wrapper keeps the command's own status
whatever the cwd write does (`runAndRecordCwd`, bashProvider.ts), so `true` exits 0 on a full tmpfs
(checked in a container with a 4k one). Only a `CLAUDIN_SHELL_PREFIX` command still gets the old 1. The
output is still lost, since it goes to a file on the same tmpfs, and nothing says the disk is full.

**Why the rest is not fixed:** one incident since 11-01, left out by the user on 2026-12-09. The cheap fix found
then: on empty output, check the tmp dir with `statfsSync` (Bun supports it) and
say the disk is full.
