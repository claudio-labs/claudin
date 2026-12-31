---
name: codex-403-html-block-misclassified-as-login
description: A Codex 403 with an HTML body is an edge block, not a revoked token, yet Claudin says to /login
type: project
paths:
  - "src/providers/transport/errors.ts"
---

**Symptom:** A Codex/ChatGPT-OAuth **403 whose response body is HTML** (an OpenAI/Cloudflare
"access denied" / blocked page — telltale CSS like `.blocked-icon{color:#ef4444}`,
`.message`, `.explanation`) is an **edge/CDN block on the network/IP side**, not an
auth problem. It is rejected before reaching the Codex auth layer.

**Where:** Claudin's generic 401/403 branch in `src/providers/transport/errors.ts` ("Generic
handler for other 401/403 authentication errors") maps *any* interactive 401/403 to
`Please run /login · <API error>`. Only a 403 containing the string `OAuth token has been
revoked` is a real token problem; and `shouldRetry` (`withRetry.ts`) does NOT retry a bare
403, only a revoked token or one the shim marked `rate_limited`. So the HTML edge-block 403
surfaces as a misleading "/login" suggestion — re-logging in never fixes it.

**Repro:** When a user reports a Codex 403 + "Please run /login", ask for the
body: if it's HTML (blocked page), the cause is VPN/proxy/datacenter-IP reputation,
region not served, or Cloudflare judging the client (`codexShim.ts` sends Claudin's own
User-Agent and `originator`, no longer the Codex CLI's) — NOT credentials. Fix is
network-side (residential IP, check ChatGPT in a browser on the same network).

**Status:** Open improvement candidate (not yet implemented): make the handler distinguish an
HTML-body edge-block 403 from a token-revoked 403 and stop suggesting /login.
Surfaced 2026-07-23 by a pt-BR user hitting this on Codex. Still open on 2026-12-31.

**Why not fixed:** none recorded.
