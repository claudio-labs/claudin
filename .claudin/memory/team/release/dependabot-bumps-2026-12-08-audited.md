---
name: dependabot-bumps-2026-12-08-audited
description: Dependabot #388/#389/#390 (2026-12-08) — SDK 1.17 builds APIError.message from the API's message, so the Codex refusal and overloaded_error checks read the body now; knip 6.51 found 8 real dead exports; cross-spawn 8 throws synchronously on Windows (execFileNoThrow catches it), @types/cross-spawn gone
type: project
---

Merged in order #388 → #390 → #389, each with main merged in (no force-push)
and CI green before the next.

- **@anthropic-ai/sdk 1.14 → 1.17 (#389) — code.** 1.17 builds
  `APIError.message` as `<status> <body.error.message> (error_code, request_id,
  path, type …)` instead of `JSON.stringify(body)`, and adds `apiMessage`,
  `type`, `errorCode`, `details`. Every check that searched the message for
  body text went dead: `isCodexReplayRejected` (Codex `invalid_encrypted_content`
  — the strip-and-retry stopped firing) and the four `"type":"overloaded_error"`
  checks (`is529Error`, `shouldRetry`, two in `errors.ts`). They read the body
  now (`error.error`, and `error.type` through `hasOverloadedErrorType` in
  `errorUtils.ts`), keeping the text check for unparsed bodies; both break-probed.
  Tests that pinned a code inside the message assert it on the body. Already
  safe: the OpenAI shim re-sets its own message after `generate`
  (`messagesClient.ts`), and `rateLimitInfo.errorText` searches message + body.
  Left as is on purpose: `formatAPIError`'s `'Connection error.'` branch no
  longer matches SDK connection errors, whose message now reads
  `Connection to <host> failed: <cause>` and is shown as the SDK words it.
- **knip 6.48 → 6.51.1 (#388) — code.** `deadcode:exports` found 8 exports 6.48
  missed, all real: three re-exports in `tools/tools.ts` nobody imports,
  `getMergedTools` (no caller, deleted), and `TOOL_PRESETS` plus three
  `interactiveHelpers.tsx` functions used only in their own file (de-exported).
  No baseline refresh.
- **cross-spawn 7.0.6 → 8.0.0 (#390) — code.** ESM with named exports, Node
  ≥22.13 (our 22.19 floor holds), its own types (`@types/cross-spawn` removed;
  `deadcode:ci` flagged it). On Windows `spawn()` now THROWS a `TypeError` for a
  command with `^`, `%` or `"` in its path or a trailing dot, and inside
  `execFileNoThrow`'s promise executor that rejected the call. It is caught and
  returned as `code: 1`. The red test uses Node's own synchronous throw (an
  invalid stdio value): 8.0 reads `process.platform` at module load, so the
  Windows throw cannot be reached from Linux.
- Audited, no action: bedrock-sdk 1.2.1 / vertex-sdk 1.1.5 (Managed Agents on
  Bedrock, Admin API refused), axios 1.22 (dropped `proxy-from-env`; nothing
  imports it), undici 8.14.1 (security fixes), AWS SDK 3.1184, firecrawl 4.58,
  marked 18.4, lru-cache, sharp: fixes only.

**Traps:** after merging main into a dependabot branch, install with
`bun install --force` — an incremental install left `https-proxy-agent` without
its default export and every provider test file failed to load (team bug
`incremental-bun-install-misses-nested-deps`). Resolve a `bun.lock` conflict hunk
by hunk against the merge base, never by taking one side: the caret-range bumps
(SDK, AWS, axios, knip) exist only in the lockfile.
