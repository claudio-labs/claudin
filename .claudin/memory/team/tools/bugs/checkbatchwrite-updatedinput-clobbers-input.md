---
name: checkbatchwrite-updatedinput-clobbers-input
description: checkBatchWritePermission as checkPermissions clobbers call() input with {} in auto/bypass mode
type: project
paths:
  - "src/permissions/filePermissions/readWriteChecks.ts"
  - "src/agent/tools/toolExecution.ts"
  - "src/tools/ApplyPatchTool/applyPatch.ts"
---

**Symptom:** apply_patch wired `checkBatchWritePermission` directly as its `checkPermissions`. In auto mode (and bypassPermissions — the DEFAULT/common modes) every apply_patch call reached `runApplyPatch` with `input = {}`, so `parsePatch(input.patchText)` ran `undefined.trim()` → `TypeError: Cannot read properties of undefined (reading 'trim')`. The tool was 100% DOA at runtime. FileEdit/FileWrite are unaffected: they use the single-path `checkWritePermissionForTool`, whose allow echoes the real input.

**Where:** `checkBatchWritePermission` (src/permissions/filePermissions/readWriteChecks.ts, lines ~461 and ~530; still true 2026-12-06, split out of the old filesystem module on 2026-09-19) returns `{ behavior:'allow', updatedInput: {} }` on its allow paths (bypassPermissions, and the batch allow). It validates a SYNTHETIC per-path `{file_path}` input, so it has no single real input to echo — `{}` is a placeholder.

The tool-execution harness (src/agent/tools/toolExecution.ts ~1142) does `if (permissionDecision.updatedInput !== undefined) processedInput = permissionDecision.updatedInput`, then `callInput = processedInput` → `tool.call(callInput, ...)`. So that empty `{}` OVERWRITES the model's real, schema-parsed input before call().

**Repro:** none recorded.

**Status:** **How to apply:** Any tool using `checkBatchWritePermission` as its `checkPermissions` MUST NOT let the `{}` propagate — on `allow`, return `{ ...decision, updatedInput: input }` (echo the tool's real input). Fixed on feat/apply-patch-tool in checkApplyPatchPermissions (src/tools/ApplyPatchTool/applyPatch.ts). checkBatchWritePermission is currently apply_patch-only.

**Why not fixed:** fixed — see Status.

**Generalizes to ANY delegated permission fn.** The same clobber bites whenever a tool delegates `checkPermissions` to *another tool's* permission function, because that function returns an `updatedInput` shaped for ITS schema. Second instance (feat/run-tests-tool, 2026-07): RunTests wired `bashToolHasPermission({command}, ctx)` and returned it verbatim; on allow that yielded `{updatedInput:{command}}`, which the harness applied over RunTests' real `{path,pattern,framework}` input → `path` was silently dropped → RunTests ran the FULL `bun test` suite instead of the scoped dir (and this repo's TUI tests then crashed Ink "Raw mode not supported" in the non-TTY headless subprocess, so it falsely reported failures). Rule: when reusing another tool's permission verdict, take only `.behavior`; on `allow` return `{behavior:'allow', updatedInput: input}` with YOUR input. Surfaced by an A/B (Bash-only vs tool on Sonnet 5 headless `-p`), not by unit tests — same live-check lesson as below.

Third instance (fixed 2026-09-24): WaitFor and Monitor returned Bash's verdict verbatim, so every WaitFor ran with only `{command}` — `until`, `settle_s`, `interval_s` and `timeout_s` ignored, `setup` run on every poll — and Monitor lost `description`. Each suite now has a `checkPermissions` test asserting `updatedInput` is the tool's own input object; its `call()` tests could never see it.

**Test blind spot (reinforces feedback-audit-empirical-test-verification):** all 60 apply_patch unit tests PASSED because they call `runApplyPatch(input, ctx, uuid)` directly with a correct `{patchText}` object, bypassing the schema-parse → permission → backfill → callInput plumbing where the clobber happens. Green tests + green build + green privacy did NOT catch a totally broken feature. Only driving the real app live (claudindev under tmux, real model calling the tool) surfaced it. Tools whose input flows through permission/auto-mode reconstruction need a live/integration check, not just direct-call unit tests.
