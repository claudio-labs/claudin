---
name: env-token-without-provider-loses-cache
description: "claudin -p with only CLAUDE_CODE_OAUTH_TOKEN runs as on a provider with no cache. Open"
type: project
paths:
  - "src/agent/cache/cacheProfile.ts"
  - "src/providers/presets/activeProvider.ts"
---

**Symptom:** a headless run with `CLAUDE_CODE_OAUTH_TOKEN` and no provider entry in its config (CI, which `claudin setup-token`
is for) pays all that stands behind the first tool result as uncached input, on every request. Fourteen short turns on Sonnet
5.6, up to 70k of context, cost $1.17, with half of the tokens uncached (2027-01-02). Cached, the same requests come to about
$0.43, and the gap grows with the session.

**Where:** `getCacheProfile` asks `tryGetActiveProvider()`, which is null without an entry, and `resolveProfileForProvider`
then gives `aggressive`. Its age prune may still rewrite any old result, so the clip frontier holds the message marker in
front of the first one for the whole session.

**Repro:** free, against a mock API: `marker-probe.ts <launcher> none oauth`, in `measure/` of the kit that
[[census-2027-01-01-context-blocks-and-levers]] names. The marker stays at message 1 of 10. With `profile oauth` it is at the
last one. The same on v1.2.11, on `main` and on #459.

**Status:** open. `ANTHROPIC_API_KEY` alone is refused at the start, so only the token is hit.

**Why not fixed:** found while #459 was being measured, and not its subject. With no entry the request goes to Anthropic, so the
profile should follow that.

**Trap for benches:** an arm on an empty `CLAUDIN_CONFIG_DIR` measures this. Write a `config.json` with one
`providerProfiles` entry (`provider: 'anthropic'`) and its id in `activeProviderProfileId` first.
