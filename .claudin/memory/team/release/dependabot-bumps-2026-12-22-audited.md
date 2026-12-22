---
name: dependabot-bumps-2026-12-22-audited
description: "#423 (12-22): vertex-sdk 1.2.2 broke the SKIP_VERTEX_AUTH stub and main's tests; rest audited"
type: project
---

#419 (dev group), #421 (wrap-ansi 11), #422 (strip-ansi 8) and #423 (production group, 16 updates) reached main on
2026-12-21/22 with no code change. `checks` stayed green on all four; main's `tests` job went red.

**Why:** **@anthropic-ai/vertex-sdk 1.2.0 → 1.2.2 (#423) — code.** The constructor now runs
`this._authClientPromise = this._auth.getClient(); this._authClientPromise.catch(() => {})`. The
`CLAUDIN_SKIP_VERTEX_AUTH` stub in `client.ts` returned a plain object from `getClient`, so `new AnthropicVertex`
threw `this._authClientPromise.catch is not a function`: four `client.test.ts` tests red, and every Vertex request
under that env var failing. #423's own `tests` job showed the same four failures before it was merged. v1.2.8 was
cut before #423, so no release carried it. Fixed on `fix/vertex-skip-auth-stub` with an async `getClient`. In a live
check main's build printed `API Error: this._authClientPromise.catch is not a function` and sent no request; the
branch build streamed the mock's answer.
- Red on main but not from the bumps: `memory.pathScoped.test.ts` timed out (0.7–2.3 s per test on CI, 5.3–5.4 s
  on two runs, past bun's 5 s default; the same branch gave it `setDefaultTimeout(30_000)`), and
  `REPL.fullscreen.cover.test.tsx`'s `[ dumps … v renders` wrote an empty file, as it already had once on 12-16
  ([[pr-ci-test-parallel]]). That was a product race: `v` exported REPL's `useDeferredValue` copy of the
  messages, still a render behind right after a turn, so the file lacked the answer (locally) or came out empty
  (CI). Run alone, the test failed 12 of 12. The same branch passes `messages` to `useTranscriptInput` instead.
- strip-ansi 8 / ansi-regex 6.6: an unterminated OSC (`ESC]8;;URL`, no BEL/ST) now survives with its ESC, where
  7.2 removed `ESC]8;;h` or ate text up to the next BEL. The paste and typing paths (`PromptInput.tsx` onTextPaste,
  `useTextInput.ts`) have no control-character pass after it, unlike `sanitizePeerText`. Seven probe inputs did not
  make `Cursor` throw; the text after the ESC measures zero-width, so the prompt wraps to fewer rows. Not changed.
- bedrock-sdk 1.4 sends `beta.messages.countTokens` to the real `/model/{id}/count-tokens`, so
  `countTokensViaHaikuFallback` on Bedrock now makes a real request; an error is caught in `analyzeContext.ts`.
- MCP 2.6 sets `Mcp-Name` on `events/*` itself, which makes `wrapFetchWithEventName` (`src/mcp/client/fetch.ts`)
  redundant, and answers a spec method's bad params with -32602.
- Audited, no action: SDK 1.23 (stream and error modules byte-identical), foundry 1.2.2, google-auth-library
  11.4.1, AWS 3.1194, wrap-ansi 11 (still expands tabs with no opt-out, so the tab sentinel stays), string-width 9
  (reached only through wrap-ansi on Node), supports-hyperlinks 5.1, marked 18.4.2, ignore 7.0.18, lru-cache 11.6.2,
  ws 8.23.4, firecrawl-js 4.61 (its axios 1.22 dropped proxy-from-env), TypeScript 7.1.2, knip 6.56.2, the dev-only
  MCP sdk 1.32.3 (test fixtures).

**How to apply:** read a dependabot group's `tests` job before merging it — #423's already named the four Vertex
failures. A stub standing in for an SDK object keeps the real method's shape (`GoogleAuth.getClient()` returns a
Promise), or the next release that chains on it breaks the stub first. Previous round:
[[dependabot-bumps-2026-12-17-sdk-reader-cancel]].
