---
name: antigravity-provider
description: Since 2026-11-30 (branch feat/google-antigravity) /provider → Google → "Sign in with Google (Antigravity)" logs in with a Google account like the agy CLI and talks to daily-cloudcode-pa v1internal over the native Gemini transport, copying agy 1.5.20's wire; since 12-01 the OAuth client pair is in source, and the login and the headers are validated live (18/18 agy's block); Google blocks Claude Code's prompt sentences, which claudin rewords on that host since 12-01 (see the bug memory); reverses the Code Assist rejection for Antigravity only, knowing its ToS clause 6
type: project
scope: src/providers/shims/gemini/antigravity, src/providers/oauth/antigravity*, providers/ui, usage
impact: functional
paths:
  - "src/providers/shims/gemini/antigravity/**"
  - "src/providers/oauth/antigravity*.ts"
---

**Decision:** a `gemini` profile whose base URL is `https://daily-cloudcode-pa.googleapis.com/v1internal`
goes to `shims/gemini/antigravity/backend.ts`. That backend takes the generateContent body request.ts builds,
picks the account's model variant, and posts it in agy's Code Assist envelope, always on
`streamGenerateContent?alt=sse`. stream.ts reads the unwrapped events. The user decided this on
2026-11-29, after being told that the Antigravity Additional Terms (clause 6) and Google's FAQ call
third-party use of the Antigravity login a violation that suspends the account automatically. The
reversal covers Antigravity only. The gemini-cli Code Assist login stays rejected
([[gemini-native-transport]]).

**What agy 1.5.20 sends** (mitmproxy captures, 2026-11-29; sanitized in `antigravity/__fixtures__/`):
- Every `v1internal:*` call is HTTP/1.1 with exactly these headers, in this order:
  `Host, User-Agent, Content-Length, Authorization, Content-Type, Accept-Encoding: gzip`.
  The UA is `antigravity/cli/1.5.20 (aidev_client; os_type=…; arch=…; cl=1031873201; auth_method=consumer)`.
  `oauth2/v2/userinfo` goes out with `Go-http-client/1.1`.
- The calls: `loadCodeAssist {metadata:{ideType:"ANTIGRAVITY"}}` returns the project (`aicode-consumers` on
  the free tier) and the tier. `fetchAvailableModels`, `retrieveUserQuotaSummary`, `fetchUserInfo` and
  `listExperiments` each take `{project}`.
- The body is protojson: proto field order and `, ` after every comma. The `requestId` is
  `agent/<cascade>/<ms>/<trajectory>/<n>`, where n is the number of history entries and
  `last_step_index` is n-1. A `sessionId` (a signed int64) stays fixed per conversation and is the key of
  the implicit prompt cache: the second request read 9165/11472 tokens from cache on Gemini and
  11509/12223 on Claude Sonnet 4.6.
- Thinking settings come from the catalog. `thinkingLevel` 1/2/3 is sent as LOW/MEDIUM/HIGH, and xhigh
  as the number 100. Claude uses `thinkingBudget` 1024 and GPT-OSS 8192.
- On Claude the history carries `{text, thought:true}` and puts the signature on the functionCall.
- agy calls play.googleapis.com/log, 200–280 KB of telemetry per turn. Claudin does not port it, nor
  fetchAdminControls, writeTrajectoryAcls or aicode fetchConfig (the user's pick: the essential calls
  plus the light ones).

**How Claudin matches it:**
- `antigravityHttp.ts` sends the requests over `node:https` with `setHost:false`, the headers set in
  agy's order, and `Connection` removed. `fetch`/undici cannot write that block.
- TLS uses Go's 13 cipher suites, ALPN http/1.1, OCSP on, and no session ticket or encrypt-then-MAC.
  OpenSSL still puts the TLS 1.3 suites first, sends psk_key_exchange_modes (45), and lacks SCT (18) and
  signature_algorithms_cert (50). Behind HTTPS_PROXY the target TLS is the proxy agent's.
- The OAuth client is the Antigravity IDE's installed-app client (`1071006060591-…`), with the scopes
  agy's binary carries and the redirect `localhost:51121/oauth-callback`. agy's own login was not
  captured: it was already signed in. Since 2026-12-01 the pair is **in source**
  (`antigravityOAuthShared.ts`), as every copy of the app carries it (agy, opencode-antigravity-auth's
  `src/constants.ts`): an installed-app client's secret is not confidential. `ANTIGRAVITY_OAUTH_CLIENT_ID`
  / `ANTIGRAVITY_OAUTH_CLIENT_SECRET` replace both together; one alone is refused. Until 11-30 they came
  only from the env, which GitHub push protection had forced (the user then chose the env; on 12-01 they
  asked for the form that logs in like the CLI, and the pair went back into the source — the push
  protection prompt is still owed once at push time).
- Families (`gemini-4-hydrogen` with `-low…-xhigh`) show as one /model entry, and /effort picks the
  variant (`clampEffortToValues` over the family's levels). The backend resolves the session effort
  again after the catalog loads: on a process's first request the shim had clamped xhigh to high.
- A new profile starts on the list's `defaultAgentModelId` (its family); an id the list no longer has
  goes as that default instead of going raw to the wire.
- The catalog's limits answer `getOpenAIContextWindow`/`getOpenAIMaxOutputTokens` only while an
  Antigravity profile is active (`antigravityModelLimits`). They are never written to the
  process-wide discovered table, where `claude-sonnet-4-6`'s 250k would size another provider.
- A sign-in reads the account with the new tokens first (`loadAntigravityLogin`), then replaces the
  stored login whole (`replaceAntigravityLogin`); a refresh merges. Replacing or clearing moves the
  login epoch, and `ensureAntigravityAccount` reloads the account and catalog when it moved.
- A gzip body is decoded through `stream.pipeline`: with `res.pipe`, a socket dying mid-stream left
  the reader waiting forever (verified under Node, 2026-11-30).
- Keep-alive is off (`keepAlivePingParams` → null). `withRetry.ts` is untouched: a 401 refreshes and
  retries once inside `codeAssist.ts`, then throws a non-APIError so nothing retries it again.
- An account with no project is sent to agy with an error. Claudin does not onboard it.
- The quota shows in /usage through `getLimitsFetcher(kind, baseUrl)`.

From the second turn on, a `last_execution_id` label names the turn before it. agy's turn is a user
prompt, Claudin's `promptId`.

**Accepted divergences:** functionResponse goes out with role `user` (agy sends `model` on Gemini).
`maxOutputTokens` is Claudin's max_tokens, which on Antigravity is the catalog's cap (262144 on the
Hydrogen family, as agy sends); the compaction reserve stays capped at 20k, accepted 2026-11-30.
Tools use `parametersJsonSchema`. The prompt content is
Claudin's. Claudin merges same-role turns, so after agy's two consecutive user entries its step count
is one lower. `cassette.test.ts` asserts each of these divergences, so a change to one of them shows.

**Verified:**
- The built bundle, run against a local mitm stub that serves the fixtures, sends agy's header block,
  envelope and label keys, and prints the stubbed answer.
- `antigravityHttp.node.test.ts` pins the header block under real Node.
- The ClientHello difference listed above was measured.
- The Anthropic wire is byte-identical to main, request ids aside (`wire-diff.ts --raw`).
- Break-probe specs: `antigravityWire.json`, `antigravityAuth.json` and `antigravityUi.json`, plus the
  four `antigravityCover*.json` that ran before the change.

**Traps for whoever touches it:**
- `CodeAssistDeps` carries the credential read and save, so a test's fake (`__testutils__/fakeCodeAssist.ts`)
  never reaches the developer's stored login; a test that builds its own deps must pass both.
- An `afterEach` that asserts before restoring its spies leaves them on the modules when it fails, and
  every later file in the run fails with it: restore first, then assert.
- A constant named `CLAUDE_*` trips `envNaming.test.ts`.

**Not validated live:** a real Google login and a real request. The free plan lost Claude/GPT models on
2026-11-30, so the Claude path rests on the cassettes captured the day before.

**2026-11-30, evening — the sign-in, and the header check redone offline.**
- The user reached the sign-in screen and got "needs the Antigravity app's OAuth client: set
  ANTIGRAVITY_OAUTH_CLIENT_ID / _SECRET": the env was never set on this machine, and there is no
  Antigravity (provider `gemini`) profile in `~/.claudin/config.json` (opencode-zen, codex, kimi,
  openrouter, qwen local, anthropic, z.ai). The user's direction: "depois a gente ajusta o login" —
  revisit the env decision; the natural fix is the pair in source (as agy and the public
  `NoeFabris/opencode-antigravity-auth` carry it, `src/constants.ts`), which needs the secret allowed
  once in GitHub push protection.
- Reading the pair from the installed `agy` binary at runtime is **not viable**: the 281 MB binary holds
  three client ids (`884354919052-…`, `1071006060591-…`, `1098991175725-…`) at ~111.57 MB and three
  `GOCSPX-` secrets at ~110.78 MB — Go's string table, ~800 KB apart, no pairing by proximity.
- Headers, offline, against `__fixtures__/header-blocks.json` (agy 1.5.20): `goHeaderBlock`
  (`antigravityHttp.ts:83`) writes agy's six for every `v1internal:*` POST (Host, User-Agent,
  Content-Length, Authorization, Content-Type, Accept-Encoding: gzip) and agy's four for a bodiless
  GET; the userinfo call uses `Go-http-client/1.1`; today's agy UA is byte-identical to
  `antigravityUserAgent('linux','x64')` (1.5.20, cl=1031873201). Still owed: the live byte-for-byte
  write and the ClientHello, both behind the login.

**2026-12-01 — validated live, and blocked by the prompt.**
- Login: the user signed in through /provider → Google → Sign in with Google (Antigravity) with the
  client in source: token exchange, userinfo, loadCodeAssist, fetchAvailableModels, fetchUserInfo,
  listExperiments all 200; the profile `Google Antigravity` was created on `gemini-4-hydrogen`.
- Headers, live: `scripts/bench/tokens/antigravity-header-log.py` (mitmdump, passes everything, logs
  Google hosts' header blocks with the token redacted) + `compare-antigravity-headers.ts` — 18/18 of
  claudin's requests byte for byte agy's block; the token exchange has no agy fixture (agy was signed
  in) and goes with the client in the body and no Authorization, as Go's oauth2 writes it.
- The turn 429'd: Google blocks Claude Code's prompt sentences —
  [[antigravity-blocks-claude-code-prompt]]. **Decision (the user's, same day):** the four lines
  are reworded for this host only (`prompts/antigravityWording.ts`, killswitch
  `CLAUDIN_ANTIGRAVITY_PROMPT=0`), not an addendum — an addendum appends and the lines would still
  go. Live after it: `-p` "ok" in 5 s, a Bash tool turn in 17 s. The addendum A/B can now run on
  Antigravity. `--bare` cannot be used on this profile (the login is in the secure storage
  `--bare` skips); headless runs go from a project whose active profile is Antigravity's.
- The 11-30 "not validated live" above is superseded: the request is validated; what fails is content.
