---
name: antigravity-login-followups
description: The Antigravity login's edge cases from the 2026-12-01 review round — open: the OAuth client not stored with the login, access_denied shown as "no code", the browser's "complete" before the account loads, another process keeping the old account, a re-login resetting the profile's name and model; fixed in #382: the refresh race and a transient refresh failure read as an expired login
type: project
scope: src/providers/oauth/antigravity*, src/providers/shims/gemini/antigravity, providers/ui
impact: functional
paths:
  - "src/providers/oauth/antigravity*.ts"
  - "src/providers/shims/gemini/antigravity/codeAssist.ts"
---

Found by the login lens of the 12-01 review round, by reading; none reproduced live. All predate
that round's branch (`fix/antigravity-login-and-prompt`), whose login change — the client pair in
source, pulled back to env-only before the push — was judged correct.

**Fixed** in #382 (`fix/antigravity-refresh-race`, opened 12-01; red tests first, `antigravityAuth.json`
+7 probes):
- A refresh or an account load that finished after a sign-in or a sign-out wrote the old login back
  over the new one, or brought a cleared one back. Both now write only while the stored refresh token
  is the one they started with, which also covers a sign-in from another process.
- A forced refresh that failed for any reason ended the turn as "sign-in expired, run /provider". Now
  only a 4xx from the token endpoint does (`AntigravityTokenRefreshError` keeps the status); a 5xx, a
  429 or a network error goes to withRetry as an APIError or APIConnectionError, and a misconfigured
  client keeps its own message.

**Open:**
- **The OAuth client is not stored with the login.** A refresh uses whatever client is configured now
  (`requestRefresh` → `getAntigravityOAuthClient()`), so a login refreshed after the env pair changed
  or was unset fails as an expired session, naming the wrong cause. Every login is an env client's now.
  Fix: store `clientId` in the blob and say so when it differs.
- **Denied consent reads as "No authorization code received"**: `auth-code-listener.ts` ignores
  Google's `?error=access_denied`.
- **The browser says "sign-in complete" before `loadAntigravityLogin` runs** (`antigravityOAuth.ts`),
  so an account with no project fails in the TUI after the browser said done.
- **Another running process keeps the old account's project and catalog**: the login epoch is per
  process. Harmless on the free tier both sides (`aicode-consumers`); a paid tier likely 403s.
- **A re-login resets the profile's name and model**: `ProviderManager.tsx` calls
  `updateProviderProfile` with the default name and `login.defaultModel`, which replaces both. Maybe on
  purpose — a new account's catalog can differ.
