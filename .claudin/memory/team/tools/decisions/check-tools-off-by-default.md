---
name: check-tools-off-by-default
description: RunTests, Typecheck, Build ship off since 12-19; CLAUDIN_CHECK_TOOLS=1 restores; next census decides
type: project
scope: tools/RunTestsTool + tools/TypecheckTool + tools/BuildTool + tools/BashTool
impact: functional
paths:
  - "src/tools/optionalToolsEnabled.ts"
---

**Decision:** (user, 2026-12-19, branch `fix/census-12-18-tool-errors`, PR #417) RunTests, Typecheck and Build leave
the default toolset. The code stays, lazily loaded, and `CLAUDIN_CHECK_TOOLS=1` puts them back without a
rebuild; `CLAUDIN_DISABLE_BUILD_TOOL` still drops Build with the switch on. A build flag was the first pick;
the env won because under `bun test` every `feature()` reads false, which would leave the ON path untested,
and comparing two arms needs no rebuild. The registry and the Bash description read the same predicates
(`src/tools/optionalToolsEnabled.ts`), so Bash never names a tool the registry left out; it named Build and
Git under their killswitches before.

**Why:** census 12-13..18 (Linux + Mac): 78 calls, none `is_error`, 19 of them right after `/pre-pr`,
against 1,617 test, typecheck and build runs through Bash (1,210 + 345 + 62), 89-93% of them piped through
the model's own grep or tail. Prompt steering toward the dedicated tools had zero adoption (#329). 21 of 33
Typecheck calls paid a second full tsc for the HEAD baseline in a repo with no backlog.

**What Bash took over:** the green test collapse keeps the runner's count; a failure behind a pipe counts
(`ExecResult.pipeStatus` → `hiddenExit`); a command that went to the background unasked and sits 3 min with
no output and no CPU in its tree gets one notice (`CLAUDIN_BASH_IDLE_NOTIFY_MS`, nothing killed). Not
portable, so behind the switch: Typecheck's baseline (needs git and a second checker run).

**Next census decides removal, comparing:** re-runs within 2 calls after a Bash test run (41% in 12-13..18)
or typecheck (18%), red result size (Bash median 772 test / 868 typecheck chars), idle notices fired, and
whether any session turned the switch on.

**What changes for a teammate:** `/pre-pr` runs `bun run typecheck` and `bun test <files>` through Bash; the
build-tool A/B bench sets `CLAUDIN_CHECK_TOOLS=1` in both arms.
