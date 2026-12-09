---
name: mcp-sdk-v2-wire-checklist
description: Before changing src/mcp/client wire, auth or negotiation code — the 5 silent SDK v2 traps; full facts in mcp-sdk-v2-verified-behaviors
type: project
paths:
  - "src/mcp/client/**"
---

Claudin's MCP wire filter, era cache and auth fallbacks rest on SDK 2.4.0 behaviors that no doc
states; they were established by probes on 2026-11-27. [[mcp-sdk-v2-verified-behaviors]] holds all
of them plus the recipe to re-run the live check. Read the section you are touching before changing
negotiation, transport, auth or list code, and re-verify when bumping `@modelcontextprotocol/*`
past 2.4.0.

The ones that break silently:
- An HTTP discover probe answered 5xx, or timing out, makes `connect` REJECT with no fallback;
  reconnect on a fresh transport in `legacy`.
- A modern (2026-07-28) result without `resultType` is rejected whole; lists, `resources/read`
  and `skills/list` also need `ttlMs` and `cacheScope`.
- v2 merges `requestInit` headers before the auth provider's `Authorization`;
  `wrapFetchWithConfiguredAuthorization` puts a static `.mcp.json` header back on top
  (`transport.authHeader.test.ts`).
- An aborted call rejects with `SdkError` `REQUEST_TIMEOUT`, never an `AbortError`.
- A fetch wrapper must keep the caller's signal attached until the response body ends: on
  Streamable HTTP, closing the stream IS the cancel (fixed in 2ce36223).

**Why:** the full facts file is 10 KB; attaching it on every read under `src/mcp/client/` cost
context even for unrelated questions (2026-12-08, a claude.ai-connector lookup in `transport.ts`).
