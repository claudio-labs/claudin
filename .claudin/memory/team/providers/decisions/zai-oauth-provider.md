---
name: zai-oauth-provider
description: Since 2026-11-30 (branch feat/zai-oauth-login, PR #380) /provider → Z.AI offers "Log in with Z.ai (browser)" beside the API key — ZCode 4.0.0's polled login, its token chain and its headers, without ZCode's request-signing gateway; validated live end to end
type: project
scope: src/providers/oauth/zai*, providers/ui, shims/openaiShim/oauthProviderAuth, usage, commands/provider/doctor
impact: functional
paths:
  - "src/providers/oauth/zai*.ts"
  - "src/providers/usage/zaiLimits.ts"
---

**Decision:** a keyless `openai_compat` profile on `https://api.z.ai/api/coding/paas/v4` is a Z.ai
login. It is ZCode's flow hop by hop: a polled login on zcode.z.ai, a 180-day business token, the
account's `zcode-api-key`, and a ~5 h access token minted from it with `clientType: "zcode"` (user,
2026-11-30: "deixar o login igual e ajustar os headers"). The access token rides the OAuth-web
registry like xAI's and Kimi's. Model requests carry ZCode's header set and drop Claudin's `x-app` and
`X-Claudin-Session-Id`, on chat (the default) and on the opt-in vendor Anthropic wire.
`/provider doctor` checks the session and `/usage` shows the plan's 5 h and weekly windows.

**Why:** the Coding Plan was API-key only. ZCode's login renews itself for 180 days, and the access
token it mints is an API key for the public endpoints.

**Rejected:** ZCode's own gateway, `zcode.z.ai/api/v1/ultra-zai`. It signs each request
(`x-client-sig`, `x-client-pow`, from a key handed out by a `/v2/client` handshake), and copying it
would forge their client attestation. That is the same wall that stopped the Devin port, and the
public endpoints need none of it. `x-zcode-authorization` is not sent either: it is a zcode.z.ai
credential, and ZCode never sends it to api.z.ai.

**What changes for a teammate:**
- The API-key preset shares the login's URL. Anything that tells them apart goes by `apiKey`
  (`findZaiOAuthProfile`, delete cleanup, the doctor, `/usage`, the 401 refresh), never by URL
  alone: the review round of 11-30 found the 401 path matching by URL, which turned a key's 401
  into "OAuth session expired" whenever a dead login was still stored.
- A new OAuth-web provider can now drop Claudin headers through the registry's `dropHeaders`.
- On the vendor wire, per-request headers go in `withOAuthWebAuth`, never in the client's
  `defaultHeaders`: the client is cached for minutes, and baked headers froze ZCode's ids.
- When ZCode ships a new version, set `CLAUDIN_ZAI_ZCODE_VERSION` or bump `ZCODE_VERSION_DEFAULT`.

**Known gaps:**
- The model discovery at startup (`openaiModelDiscovery.ts:96`) still calls `/models` and
  `/api/tags` with axios and no token, and gets 401s, as it does for every keyless OAuth profile.
- BigModel (China) login is not ported.
- Side queries are attributed `main_turn`, since ZCode's names for them were not captured.
- The Kimi and xAI login hooks still keep `onAuthenticated` in their effect deps while ProviderManager
  passes an inline `onConfigured`: the restart-on-re-render bug #377 fixed for Antigravity and this
  branch fixed for Z.ai (`useZaiOAuthFlow.test.tsx`). The review saw the same shape there; not
  reproduced or fixed on those two hooks.

**Evidence:**
- Wire doc: `docs/tech/zai-coding-plan/wire-format.md`.
- Probe specs: `zaiOAuthCore.json` and `zaiOAuthUi.json`.
- Live run on 2026-11-30 under `tui-probe` through mitmproxy: login, a prompt, `/provider doctor`
  and `/usage`. The headers matched ZCode's capture hop for hop. Re-run after the review fixes with
  `CLAUDIN_VENDOR_ANTHROPIC_WIRE=all`: request ids new per request, query/trace ids new per prompt.
- PR #380 (opened 2026-11-30).
