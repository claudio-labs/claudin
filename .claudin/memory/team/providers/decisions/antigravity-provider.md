---
name: antigravity-provider
description: Antigravity provider logs in with Google and copies agy's wire (1.5.20, UA and gzip of 1.6.0)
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

**Why:** none recorded.

**What changes for a teammate:**

**Accepted divergences:** functionResponse goes out with role `user` (agy sends `model` on Gemini).
`maxOutputTokens` is Claudin's max_tokens, which on Antigravity is the catalog's cap (262144 on the
Hydrogen family, as agy sends); the compaction reserve stays capped at 20k, accepted 2026-11-30.
Tools use `parametersJsonSchema`. The prompt content is
Claudin's. Claudin merges same-role turns, so after agy's two consecutive user entries its step count
is one lower. `cassette.test.ts` asserts each of these divergences, so a change to one of them shows.

**Traps for whoever touches it:**
- `CodeAssistDeps` carries the credential read and save, so a test's fake (`__testutils__/fakeCodeAssist.ts`)
  never reaches the developer's stored login; a test that builds its own deps must pass both.
- An `afterEach` that asserts before restoring its spies leaves them on the modules when it fails, and
  every later file in the run fails with it: restore first, then assert.
- A constant named `CLAUDE_*` trips `envNaming.test.ts`.

**Rejected:** reading the client pair from the installed `agy` binary at runtime — its 281 MB holds
three client ids and three `GOCSPX-` secrets in Go's string table with no pairing by proximity (11-30).

**Evidence:** Status (2026-12-01): validated live — the sign-in and every Code Assist call answer 200, and 18/18
request header blocks are agy's byte for byte. A turn works once four Claude Code lines are reworded for
this host, the user's decision that day ([[antigravity-blocks-claude-code-prompt]]). The Claude-model
path still rests on the 11-29 cassettes: the free plan lost Claude/GPT models on 11-30. Headless runs
cannot use `--bare` (the login is in the secure storage it skips); run from a project whose active
profile is Antigravity's. The client step and the profile storage (#383, rebased on #382) are pinned by
tests and break-probes but not yet driven live: a sign-in with no env exported is owed. Login edge
cases: [[antigravity-login-followups]].
What was verified, offline and live, and when: [[antigravity-provider-history]].

**agy 1.6.0 (2026-12-17, `feat/agy-1-6-0-and-cc-2-1-352-parity`):** the UA is now `antigravity/cli/1.6.0 (…;
cl=1046865824; …)`. A body of 1 KB or more goes gzipped with `Content-Encoding: gzip` between
Authorization and Content-Type, which is agy's account flag `gzip-request-min-bytes` (1024). The
gzip header carries Go's OS byte, 255. Claudin does not read listExperiments, so the threshold is
fixed, and an account without the flag would see a gzip that its own agy does not send.
`header-blocks.json` is the 1.6.0 capture, `retrieveUserQuotaSummary` added. The live check
behind the stub gave 5/5 blocks equal ([[antigravity-prompt-tools-capture]]).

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
  captured: it was already signed in. **The pair lives in the Antigravity profile**, as
  `extras.oauthClientId` / `oauthClientSecret` in config.json — the user's call on 12-01, "seguir o
  padrão do claudin e deixar no json que fica os outros providers". The sign-in screen asks for it
  (Client ID, then the secret masked like an API key) only when neither the login's profile nor the
  env pair has one, and the pair that signed in is written into the profile: it is the login's client,
  and every refresh reads it there (`requestRefresh` → the login's `profileId`). `ANTIGRAVITY_OAUTH_CLIENT_ID`
  / `_SECRET` are only the fallback for a profile without a pair (a half-set env counts as unset).
  The edit form rebuilds extras from its own fields, so `keepLoginClient` carries the pair through an
  edit. **Window:** the released `claudin` sanitizes profiles without these keys, so any profile write
  from it drops the pair until a release ships them; the env pair or a re-login covers it. History: the
  pair sat in `antigravityOAuthShared.ts` for a day; GitHub push protection refused it, the commit was
  rewritten before any push ("tira os secrets"), and the profile storage replaced the env-only form.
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
