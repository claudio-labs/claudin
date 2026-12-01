---
name: antigravity-provider-history
description: Dated verification log of the Antigravity provider, 2026-11-29 → 12-01 — what was checked offline (mitm stub, Node header pin, ClientHello, Anthropic wire byte-identical), the 11-30 sign-in blocked on the env client, and the 12-01 live login, 18/18 header blocks and prompt block; the decision itself is decisions/antigravity-provider
type: project
---

The history behind [[antigravity-provider]]; read that one for what the provider does and why.

**Verified at the change (11-29/30):**
- The built bundle, run against a local mitm stub that serves the fixtures, sends agy's header block,
  envelope and label keys, and prints the stubbed answer.
- `antigravityHttp.node.test.ts` pins the header block under real Node.
- The ClientHello difference listed in the decision was measured.
- The Anthropic wire is byte-identical to main, request ids aside (`wire-diff.ts --raw`).
- Break-probe specs: `antigravityWire.json`, `antigravityAuth.json` and `antigravityUi.json`, plus the
  four `antigravityCover*.json` that ran before the change.

**2026-11-30, evening — the sign-in, and the header check redone offline.**
- The user reached the sign-in screen and got "needs the Antigravity app's OAuth client: set
  ANTIGRAVITY_OAUTH_CLIENT_ID / _SECRET": the env was never set on this machine. The user's direction:
  "depois a gente ajusta o login" — which led to the pair in source on 12-01 (as agy and the public
  `NoeFabris/opencode-antigravity-auth` carry it, `src/constants.ts`), then back to the env the same
  day, when GitHub push protection refused it.
- The agy binary holds three client ids (`884354919052-…`, `1071006060591-…`, `1098991175725-…`) at
  ~111.57 MB and three `GOCSPX-` secrets at ~110.78 MB, ~800 KB apart: no way to pair them at runtime.
- Headers, offline, against `__fixtures__/header-blocks.json` (agy 1.5.20): `goHeaderBlock`
  (`antigravityHttp.ts`) writes agy's six for every `v1internal:*` POST (Host, User-Agent,
  Content-Length, Authorization, Content-Type, Accept-Encoding: gzip) and agy's four for a bodiless
  GET; the userinfo call uses `Go-http-client/1.1`; agy's UA was byte-identical to
  `antigravityUserAgent('linux','x64')` (1.5.20, cl=1031873201).

**2026-12-01 — validated live, and blocked by the prompt.**
- Login through /provider → Google → Sign in with Google (Antigravity) with the client in source:
  token exchange, userinfo, loadCodeAssist, fetchAvailableModels, fetchUserInfo, listExperiments all
  200; the profile `Google Antigravity` was created on `gemini-4-hydrogen`.
- Headers, live: `scripts/bench/tokens/antigravity-header-log.py` (mitmdump, passes everything, logs
  Google hosts' header blocks with the token redacted) + `compare-antigravity-headers.ts` — 18/18 of
  claudin's requests byte for byte agy's block; the token exchange has no agy fixture (agy was signed
  in) and goes with the client in the body and no Authorization, as Go's oauth2 writes it.
- The turn 429'd on Claude Code's prompt sentences ([[antigravity-blocks-claude-code-prompt]]); after
  the rewording, `-p` "ok" answered in 5 s and a Bash tool turn in 17 s.
- A three-agent review round the same day judged the login change correct; its findings are in
  [[antigravity-login-followups]] and the output-style item of the prompt bug.
