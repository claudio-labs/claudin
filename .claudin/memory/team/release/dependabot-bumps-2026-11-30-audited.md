---
name: dependabot-bumps-2026-11-30-audited
description: Dependabot #378/#381 (2026-11-30; #381 superseded #379) — client-bedrock-runtime 3.1179 keeps a mid-stream Converse exception's type, so the cassette test pinning the 500 went red; SDK 1.14, bedrock-sdk 1.1.3, firecrawl-js 4.57, ws, marked, undici, ignore, LSP protocol audited, no action
type: project
---

#378 (dev group) merged first; #379 then conflicted on `bun.lock`, and dependabot
closed it for #381, which adds firecrawl-js 4.57 and ws 8.23.1 and takes the AWS
SDK to 3.1179. Only the AWS bump needed code.

- **@aws-sdk/client-bedrock-runtime 3.1045 → 3.1179 — a test, not a fix.** An
  exception frame mid-stream used to reach `converseApiError` as a bare
  `{message}` (→ 500); it now keeps its name, so `throttlingException` maps to
  429. CI went red on exactly one test (`converse.cassette.test.ts > an exception
  frame mid-stream …`, 1 of 21844). It now pins 429 and the type; the errors.ts
  header and [[provider-wire-protocols-2026-11]] (the "known gaps" line) follow.
  The status does not pick the first retry: `streaming.ts` re-requests once in
  streaming mode, then falls back to non-streaming, whatever it is.
  `smoke:binary` (anthropic, bedrock, converse lanes) green on the compiled binary.
- **@anthropic-ai/sdk 1.11 → 1.14, no action.** 1.13 adds `claude-opus-4-5` to
  `DEPRECATED_MODELS`, so `messages.create` (beta too) `console.warn`s on every
  request with that id: Ink's patchConsole swallows it in the TUI, headless `-p`
  prints it to stderr. 1.12 merges `ANTHROPIC_CUSTOM_HEADERS` into a Headers or
  pairs `defaultHeaders`; `client.ts` passes a plain object built from
  `extras.customHeaders`.
- **@anthropic-ai/bedrock-sdk 1.1.3, no action.** `user_profile_id` moves into
  the body; Claudin sends none.
- **firecrawl-js 4.54 → 4.57, no action.** Additive types (protein lookup) and
  nullable `inStock` / `maxConcurrency`; WebFetch and WebSearch call only
  `scrape` / `search`. ws 8.23.1, marked 18.3.0, undici 8.13.1, ignore 7.0.17,
  vscode-languageserver-protocol 3.18.7: fixes only.
