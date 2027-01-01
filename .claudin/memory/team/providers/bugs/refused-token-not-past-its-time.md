---
name: refused-token-not-past-its-time
description: "A claude.ai token refused before its local expiry is never renewed: `force` stops at the clock; open"
type: project
paths:
  - "src/providers/auth/auth.ts"
---

**Symptom:** the API refuses a token that by this machine's clock is still good, and the turn ends in "Please run
/login" with no renewal tried. A clock that was wrong when the token was issued is enough. A revoked one has a dead
refresh token as well, so little is lost there.

**Where:** `checkAndRefreshOAuthTokenIfNeededImpl` in `auth.ts`. `force` skips only the first look at the expiry. The
second, after the fresh read, and the third, under the lock, still return `false` for a token not past its time. The
comment of `handleOAuth401Error` says the local check is bypassed, and it is not.

**Repro:** `withRetry.login.test.ts`, "any other refusal of a good token" pins it: one request, no renewal.

**Status:** open, found by a review of #455 on 2027-01-01. On `main` before it too.

**Why not fixed:** that check is also what bounds the renewals. The MCP client and `shared/http.ts` call the same
handler at any 401, so a claude.ai connector that answers 401 for a reason of its own would rotate the login at every
start, and a server that refuses everything would spend one per attempt. To fix it, pass the refused token down in place
of the boolean, renew while the stored one is still that, and allow one such renewal per loop. All five failures seen
live (2026-12-21 to 2027-01-01) were tokens past their time, which #455 covers.
