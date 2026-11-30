# Z.ai Coding Plan — login and wire (empirical capture, 2026-11-30)

Captured from ZCode 4.0.0 (Z.ai's desktop app, `ZCode-4.0.0-linux-x64.AppImage`, its bundled
agent `resources/glm/zcode.cjs`) through mitmproxy, against the user's own GLM Coding Pro plan.
**No secrets in this file**: tokens, account and key ids are left out. The Claudin side lives in
`src/providers/oauth/zai*.ts`.

Capturing it needed ZCode's own proxy settings: the Electron main process honours
`--proxy-server`, but the host process that runs the login reads `httpProxy`,
`httpProxyNoProxy` and `httpProxyCaCertPath` from `~/.zcode/v2/setting.json`, and the agent
reads `ZCODE_HTTP_PROXY`; neither looks at `HTTPS_PROXY`.

## The token chain

| Hop | Request | Answer |
|---|---|---|
| 1 | `POST https://zcode.z.ai/api/v1/oauth/cli/init`, `Authorization: Bearer <poll token>`, `{"provider":"zai"}` | `{code:0, data:{flow_id, authorize_url, expires_at, poll_interval_sec:2}}` |
| 2 | `GET https://zcode.z.ai/api/v1/oauth/cli/poll/<flow_id>`, same bearer | `{status:"pending"}` … `{status:"ready", token, user, zai:{access_token}}` |
| 3 | `POST https://api.z.ai/api/auth/z/login`, `{"token": <zai.access_token>}` | `{code:200, data:{access_token, expires_in:15552000}, success:true}` |
| 4 | `GET https://api.z.ai/api/biz/customer/getCustomerInfo`, `Authorization: <business token>` (bare) | `organizations[].projects[]` |
| 4 | `GET …/api/biz/v1/organization/<org>/projects/<proj>/api_keys`, bearer | the project's keys; ZCode uses the one named `zcode-api-key` |
| 4 | `POST` the same URL, `{"name":"zcode-api-key","usageScene":1}` | the key, when it was missing |
| 5 | `POST …/api_keys/<key id>/access_tokens`, bearer, `{"clientType":"zcode","clientVersion":"4.0.0"}` | `{enabled, accessToken, tokenType:"Bearer", expiresIn, expiresAt}` |

- **The poll token** is 32 random bytes in hex, made by the client; the server echoes it.
- **`authorize_url`** is `https://chat.z.ai/api/oauth/authorize?client_id=client_P8X5CMWmlaRO9gyO-KSqtg&redirect_uri=https://zcode.z.ai/api/v1/oauth/cli/callback/zai&state=…&response_type=code`.
  The server exchanges the code itself and the poll turns `ready`. The desktop app rewrites
  `redirect_uri` to a `zcode://` deep link and also posts the code to `/api/v1/oauth/token`; that
  call lost the race in the capture (code 3016, "invalid or expired") and the poll won.
- **The Z.ai token** (hop 2) is an OIDC JWT from `user-service`, scopes `openid profile email`,
  one hour, **no refresh token**. It is only good for hop 3.
- **The business token** (hop 3) lasts 180 days and mints access tokens without the browser.
- **Hop 4 runs once.** ZCode caches organization, project and key id. It picks the organization
  named 默认机构 and the project named 默认项目, else the first of each; `usageScene` 1 is
  `CODING_PLAN` (2 is `STANDARD`).
- **The access token** (hop 5) is a JWT from `platform-biz`, audience `wd-openapi`, carrying the key
  id, `client_type` and `token_use`. It lives about five hours, and ZCode re-mints it two minutes
  before expiry. A 401 there means the business token is dead; a 404 means the key is gone.

The access token is an API key for the public Coding Plan endpoints (checked live, GLM-5.4 and
GLM-5.3): `x-api-key` on `https://api.z.ai/api/anthropic/v1/messages`, `Authorization: Bearer` on
`https://api.z.ai/api/coding/paas/v4/chat/completions`. The quota endpoint takes it bare:
`GET https://api.z.ai/api/monitor/usage/quota/limit` → `{limits:[{type, unit, number, percentage,
nextResetTime}], level}`, where unit 3 counts hours (the 5 h window), 5 months and 6 weeks.

## Headers

**zcode.z.ai (hops 1-2)**, from the desktop host:
`HTTP-Referer: https://zcode.z.ai`, `User-Agent: ZCode/4.0.0`, `X-ZCode-App-Version: 4.0.0`,
`X-Title: Z Code@electron`, `X-Platform: <platform>-<arch>`, `X-Release-Channel: production`,
`X-Client-Language`, `X-Client-Timezone`, `X-Os-Category` (`macos` | `windows` | `linux`),
`X-Os-Version: <os.version()>`, `X-Device-Mid: <uuid kept per install>`, `X-Request-Id: <uuid>`.

**api.z.ai account calls (hops 3-5, quota)**, from the agent: undici's defaults, `user-agent: undici`,
`content-type: application/json`, `x-request-id`. Only `clientType` in hop 5's body names ZCode.

**Model requests**, from the agent:
`user-agent: ZCode/4.0.0 ai-sdk/provider-utils/4.0.27 runtime/node.js/24`, `http-referer`,
`x-title`, `x-app-id: zcode`, `x-client-version`, `x-zcode-app-version`, `x-platform`,
`x-os-category`, `x-os-version: <os.release()>`, `x-release-channel`, `x-client-language`,
`x-client-timezone`, `x-session-id` (per session), `x-query-id` (uuid v7) and `x-zcode-trace-id`
(both per user prompt), `x-request-id` (per request), `x-zcode-agent: glm`,
`x-zcode-query-source: main_turn | subagent | workflow_child`,
`x-zcode-session-type: main | subagent`.

## What ZCode does that Claudin does not

ZCode sends its own model traffic to `https://zcode.z.ai/api/v1/ultra-zai/anthropic/v1/messages`
(Anthropic Messages, `GLM-5.4`, `thinking: {type: "enabled"}`, `output_config: {effort: "max"}`,
`anthropic-beta: mid-conversation-system-2026-04-07`). That gateway sits behind a request-signing
layer: a handshake at `POST https://api.z.ai/api/paas/<id>/v2/client` with
`{accessToken, nonce, sig, ts}` returns a `privateCipher`, and each request then carries
`x-client-ts`, `x-client-nonce`, `x-client-pow` (proof of work) and `x-client-sig`. The code calls
it "request security", next to `x-aliyun-captcha-verify-param` and `VERIFY_SIGNATURE_INVALID`.
It also sends `x-zcode-authorization: Bearer <zcode JWT from hop 2>`.

Claudin does none of this. Reproducing the signature would mean forging ZCode's client
attestation, and the public Coding Plan endpoints above take the access token without it.

## Notes for the Claudin implementation

- The profile stays `openai_compat` on `https://api.z.ai/api/coding/paas/v4`, the same URL as the
  API-key preset; a login profile is the keyless one. The token swap, ZCode's model headers and the
  drop of Claudin's `x-app` / `X-Claudin-Session-Id` go through the OAuth-web registry
  (`oauthProviderAuth.ts`), on chat and on the opt-in vendor Anthropic wire.
- `CLAUDIN_ZAI_ZCODE_VERSION` moves the advertised version when ZCode ships a new one.
- The 2026-11-30 Claudin login, captured the same way, matched ZCode hop for hop.
