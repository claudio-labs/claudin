---
name: dependabot-bumps-2026-12-30-axios-override
description: "#441/#442 (12-30): axios 1.23 gave Firecrawl its own copy, cut off from our CA and mTLS; override added"
type: project
---

#441 brought `@types/bun` 1.5 and knip 6.58. #442 brought the Anthropic SDK 1.25 with its Bedrock, Foundry and Vertex
clients, AWS 3.1197, axios 1.23, lru-cache 11.6.6 and marked 18.4.4. Both arrived with `checks` red on new type errors,
so no later step of that job had run on them.

**Why:**
- **axios 1.22 → 1.23: an override.** `@mendable/firecrawl-js` pins an exact axios and moves to ours weeks later. With a
  newer one at the top, Bun gives Firecrawl a copy of its own, and what `configureGlobalAgents()` sets on
  `axios.defaults` no longer reaches it. Behind a private CA or mTLS, WebSearch and WebFetch through Firecrawl went from
  working to `SELF_SIGNED_CERT_IN_CHAIN`, and no gate showed it. `overrides` now has `"axios": "$axios"`;
  `proxy.characterization.test.ts` fails without it. It also keeps 175 KB out of the bundle. Earlier bumps had split the
  two copies and joined them again by chance (#276, #323, #339, #423).
- **SDK 1.23 → 1.25: types.** `stop_details` became a union, so `getErrorMessageIfRefusal` checks its `type` before it
  reads the explanation. The 23 requests of nine scripted sessions came out the same in both builds, except for
  `x-stainless-package-version`.
- **@types/bun 1.5: types.** A sync child's `exitCode` is `number | null`, which Bun 1.3.11 already returned when a
  signal ends the child. Three test helpers were widened.

Audited, no action:
- The new stop reason `schema_enforcement_failed` only follows a strict tool or `output_config.format`. The main loop
  sends neither to Anthropic, and the small calls that send a format already check the JSON they get. Whoever adopts
  strict tools has to drop that response instead of running its calls.
- `resumption` and `server_timeout_minutes` are opt-in, and we do not send them.
- Bedrock's signing moved to a shared module. With the version header held equal, the signatures match.
- axios reports a timeout inside the body as `ECONNABORTED` (it was `ERR_BAD_RESPONSE`), which `classifyAxiosError`
  already reads as a timeout.
- marked renders 2 of 1,261 files differently, both better. In 15,132 random fragments the `raw` of the tokens failed to
  add up to the source in 339 before and in none now; `StreamingMarkdown` counts on that sum.
- lru-cache rejects a `ttl` that is not a number, and ours are numbers. knip 6.58 reports what 6.56.2 did, item by item.

**How to apply:**
- After a bump, look in the lockfile for a package that became nested:
  `git diff origin/main -- bun.lock | grep -E '^\+ +"[^"]+/(axios|undici|zod)"'`. A second copy of a package we configure
  globally changes behaviour and passes every gate.
- A red `typecheck:ci` stops the job there. Run the steps after it locally before trusting the rest.
- Found on the way and left open: [[firecrawl-ignores-the-proxy]].

Previous round: [[dependabot-bumps-2026-12-22-audited]].
