---
name: slice-ownership-cover-latent-bugs-2026-12-14
description: "Slice-ownership round bugs, test traps and gaps left for a follow-up PR — 20 items (2026-12-15)"
type: project
paths:
  - "src/mcp/mcpStringUtils.ts"
  - "src/platform/install/shellConfig.ts"
  - "src/platform/main/warningHandler.ts"
  - "src/terminal/design-system/treeify.ts"
  - "src/tools/shared/readEditContext.ts"
  - "src/providers/shims/claude/streaming.ts"
  - "src/terminal/image/imageProcessor.ts"
  - "src/tools/PowerShellTool/powershellPermissions.ts"
  - "src/tools/PowerShellTool/readOnlyValidation.ts"
  - "src/tools/AgentTool/AgentTool.tsx"
  - "src/tools/AgentTool/asyncAgentCall.ts"
  - "src/tools/AgentTool/syncAgentCall.tsx"
  - "src/tools/AgentTool/AgentTool.call.cover.test.ts"
  - "src/agent/tasks/LocalAgentTask/LocalAgentTask.tsx"
  - "src/permissions/ui/WebFetchPermissionRequest/WebFetchPermissionRequest.tsx"
  - "src/agent/repl/__testutils__/replLiveHarness.tsx"
  - "src/platform/notifications/useSettingsErrors.tsx"
  - "src/platform/notifications/usePluginInstallationStatus.tsx"
  - "src/platform/notifications/useDeprecationWarningNotification.tsx"
  - "src/platform/status/StatusLine.tsx"
  - "src/tools/shared/codeOutline/clike/scan.ts"
---

**Symptom:** These were found while covering files to ≥70% before the slice-ownership reorg (branch `refactor/arch-slice-ownership`, 2026-12-14/15). Each is pinned as current behavior by a cover suite unless marked "reported" (seen in the code, no test), so a fix changes its test on purpose. Files the reorg moved are listed at their new paths. Numbers are kept from the first version of this list; the gaps are the items fixed since.

**MCP** (`src/mcp/mcpStringUtils.ts`; pinned in `mcpStringUtils.test.ts`):
7. `getMcpDisplayName` strips the server prefix wherever it first appears, not only at the start (`x_mcp__srv__t` → `x_t`).

**Files the reorg moved out of `shared/`** (pinned in the `*.cover.test.ts` beside them):
8. `shellConfig.ts` (now `platform/install/`): `findClaudeAlias` returns nothing for `alias claude = "x"` (spaces around `=`), even though `CLAUDE_ALIAS_REGEX` and `filterClaudeAliases` accept it.
9. `findValidClaudeAlias` checks `isSymbolicLink()` on a `stat` result, which follows links, so the check is always false. Reported.
10. `warningHandler.ts` (now `platform/main/`) recognizes a development run by upstream build-directory names (`/build-ant/` …). This fork builds to `dist/`, so in practice only `NODE_ENV=development` counts. Reported.
24. `treeify.ts` (now `terminal/design-system/`): the `useColors` option is declared and never read.
25. `readEditContext.ts` (now `tools/shared/`) reports a no-match file of exactly 10 MB as `truncated: true` although it scanned it whole. Not pinned.

**Claude streaming** (`src/providers/shims/claude/streaming.ts`):
14. Test trap: `queryModelWithStreaming` under `bun test` records VCR cassettes into `src/providers/__fixtures__/vcr/` unless `CLAUDIN_TEST_FIXTURES_ROOT` points elsewhere.

**Image loader** (`imageProcessor.ts`, now `terminal/image/`):
16. It never checks the function it unwraps: if `import('sharp')` resolves without a `default` export or a `__stub` marker, `getImageProcessor()` returns `undefined` and caches it. Reported.

**PowerShell** (pinned in `readOnlyValidation.cover.test.ts` / `powershellPermissions.cover.test.ts`, on ASTs captured from pwsh 7.4.2):
22. `$env:SECRET` on its own suggests the same rule twice.
26. Since the 12-15 fix (`Set-Location . -UseTransaction` now asks), the "current directory" shortcut in `powershellPermissions.ts` changes no decision: deleting it by hand left all 202 PowerShellTool tests green. A deletion candidate; its old probe is kept as a green control in `powershellRulesCover.json`.
27. Branches no allowlist entry reaches. Reported. In `readOnlyValidation.ts`: the no-safeFlags default, the `regex` constraint and the docker callback. In `powershellPermissions.ts`: the deny/ask arms of the per-command re-check and the "output-formatting cmdlets with script blocks" ask.

**AgentTool background path** (reported on 12-15 by the agent that fixed the inline-path bugs):
28. The auto-background timer (`LocalAgentTask.tsx`, ~`:644-666`) fires even for a task that is missing, or killed but not yet evicted, and marks it backgrounded; AgentTool then restarts that killed agent in the background.
29. The background path still reports a synthetic marker ("No response requested.") as the agent's final text. The inline path now completes with no content instead.

**Permission dialogs** (pinned in the `*PermissionRequest.cover.test.tsx` suites):
30. WebFetch: an input with an extra key fails the strict schema, and the per-domain option then saves the rule `WebFetch(input:[object Object])`, which can never match.
31. Test gaps, not bugs. Under `bun test`, `logError` records nothing (`isEssentialTrafficOnly()` is true there), so SkillPermissionRequest's parse-failure log goes unasserted. And no real permission result makes BashPermissionRequest's compound-prefix read-only filter change what the dialog shows, so those lines run with nothing guarding them.

**REPL suites** (seen while writing `src/agent/repl/*.cover.test.tsx`):
23. Test trap: run after the other suites in `src/agent/repl/`, a live `<REPL>` mount reads the developer's real `~/.claudin/memory` index despite a temp `CLAUDIN_CONFIG_DIR`, because a memoized path was resolved earlier. It only reads. An earlier file also leaves footer state behind (`↓ to navigate` with a pill instead of `? for shortcuts`). The live mount's `gh pr view` poll is in [[break-probe-watchdog-misses-leaked-processes]].

**Where:** the file named in each item.

**Found while covering the remote-mode deletion and fixing the review round's findings** (2026-12-15):
32. Notifications: the queue drops an add whose key is already on screen. `useSettingsErrors` keeps "Found 2 settings issues" after one is fixed, `usePluginInstallationStatus` keeps "1 plugin failed to install" as the count grows, and `useDeprecationWarningNotification` drops a second deprecated model's warning while the first is up yet records it as said, so it never shows. Pinned in the `*.cover.test.tsx` beside each hook.
33. `StatusLine.tsx`: the status-line command never receives `permission_mode` (`createBaseHookInput()` is called with no arguments), although the component reruns the command when the mode changes. Pinned by the exact-JSON test in `StatusLine.cover.test.tsx`.
34. The outline ends a const whose initializer closes with a lone `)` line one line early, so a Refactor symbol move leaves the `)` behind: [[refactor-cuts-functions-with-brace-in-params]].
36. Test trap, seen once. In one full `bun test` of the five run on 2026-12-15, `AgentTool.call.cover.test.ts` › "worktree isolation › an unchanged worktree runs the agent there and is removed after" hit the 5 s timeout; it normally takes 0.02 s.
    - It passed 8 of 8 alone and in the next full run.
    - None of the suites changed since the previous green run runs before it.
    - The test waits (`waitFor`) for the agent's metadata to be rewritten without the worktree.
    - Cause unknown: re-run before blaming a change.

**Repro:** each pinning suite named above runs the case.

**Status:** 2026-12-15. Fixed on `refactor/arch-slice-ownership`, each with a red `test(…)` commit before its `fix(…)`, and so removed from this list: the IDE-save newline loss, the `onAllow` wrapper stacking, the credentials in the logged MCP URL, the PowerShell cwd `Set-Location`, the four AgentTool inline-path bugs (crash without a parent message, the wrong denial reason, a synthetic marker read as an abort, and a busy loop in the background wait that reproduced at 10,000 state reads in 13 ms), streaming's unmatched activity stop, its fallback after a user abort and its stale per-provider betas, the remote-environment picker's cursor, four Config-screen bugs, the Wait dialog that showed the poll but not the setup command it approves, Esc on the `/config` list closing without its revert, and Enter running a slash command matched only by its description. Everything above stays open for a follow-up PR after the reorg; an item comes off once its fix is committed.

**Why not fixed:** the cover phase only pinned current behavior, so the refactor can be proven to change nothing, and these items fall outside the three bug groups the user picked for the reorg PR.
