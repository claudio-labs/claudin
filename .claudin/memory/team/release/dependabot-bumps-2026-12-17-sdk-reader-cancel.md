---
name: dependabot-bumps-2026-12-17-sdk-reader-cancel
description: "#410 (12-17): SDK 1.18 cancels its reader on abort; the fake stream harness errors in start()"
type: project
paths:
  - "src/providers/shims/claude/__testutils__/fakeAnthropicStream.ts"
  - "src/providers/transport/client.ts"
---

#410 (production group, 18 updates) went red on one test: `streaming.failures.cover.test.ts >
the stream idle watchdog > when the aborted body throws instead of ending, the loop still
recovers` logged `_watchdog_clean` where it expects `_watchdog_error`. It failed every time;
typecheck, dead code and smoke were green.

**Why:** **@anthropic-ai/sdk 1.17 → 1.20 — the test harness, not production.**
- 1.18 ("stop an aborted stream from hanging on Node 22") reads the body through a reader that
  listens to the request's abort and cancels itself. A cancelled read ends as an AbortError, which
  `Stream` turns into a clean end. The fake body added its abort listener only once it hung, after
  the SDK's, so the scripted `abortError` never reached the SDK. Real `fetch` listens from the
  request on, so in production the body's own error still lands first.
- Fix `80b0c8a1`, pushed to the dependabot branch on 2026-12-17: the hang listener moved to the
  body's `start()`. Both harness suites 96/96; PR CI (`checks`, `tests`, CodeQL) green. Its comment
  first said "since 1.20"; `1d5d991d` corrected it to 1.18 (checked against the 1.18.0 package).
- 1.19 adds `streamIdleTimeout`, default 5 min (`APIConnectionTimeoutError`, not retried by the
  SDK). Our watchdog (65 s, `streaming.ts`) fires first; only `CLAUDIN_ENABLE_STREAM_WATCHDOG=0` or
  `CLAUDIN_STREAM_IDLE_TIMEOUT_MS` over 300 s meet the SDK's limit. Decided 12-17: `client.ts`
  passes `streamIdleTimeout: null` in the shared `ARGS` (every Anthropic SDK lane), so the watchdog
  owns idle limits — `1d5d991d` on the same branch, with a `client.test.ts` case that reads 300000
  when the line is removed. It was the earlier session's draft from `.claudin/worktrees/pr410-deps`.
- After that push, two flakes the bump did not touch failed CI (the pwsh one failed main 996d37b3
  too). They were fixed on the same branch, so #410 also carries `1c71823c` (Refactor's
  "N files declare" list sorted, since rg's directory order differs by filesystem) and `fd733299`
  (the pwsh hook test's hook timeout raised from the helper's 10 s to 25 s). CI was green on
  `fd733299`.
- 1.20 applies the request timeout to reading the body too, except a stream's: only the
  non-streaming fallback is affected. On Bun a mid-stream `ECONNRESET` now arrives as an
  `APIConnectionError`, which `isStaleConnectionError` (`withRetry.ts`) already retries.

Audited, no action:
- MCP SDK 2.5.0: `@opentelemetry/api` was already in the tree through the Anthropic SDK, and
  telemetry stays off unless `openTelemetry: true`. A tool result with `structuredContent` and no
  `content` now gets a JSON text block; `platform/entrypoints/mcp.ts` always sets `content`.
- lru-cache 11.6 throws when `maxEntrySize > maxSize`; no cache here sets `maxEntrySize`.
- ws 8.23.2: two remote DoS fixes. chokidar 6.0.1, fflate 0.8.4, iconv-lite 0.7.3, marked 18.4.1,
  p-map 7.1.2, google-auth-library 11.4, AWS 3.1189, bedrock/vertex/foundry: fixes only.
  firecrawl-js 4.59 publishes no release notes.

**How to apply:** before an SDK bump merges, diff the SDK's own sources
(`node_modules/@anthropic-ai/sdk/src/internal/shims.ts` and `…/src/core/streaming.ts`; the old
and new versions come from `npm pack @anthropic-ai/sdk@<v>` into a scratch dir): the harness
builds its fake with the SDK's own `Stream.fromSSEResponse`, so a change in how the SDK reads or
aborts a body lands in it. Run `git worktree list` before starting an audit: a session killed
mid-audit on 12-16 had left the same harness fix uncommitted in a worktree, found only on 12-17.
PR CI's jobs are `checks` and `tests` since #411, not `smoke-and-tests`. Previous round:
[[dependabot-bumps-2026-12-08-audited]].
