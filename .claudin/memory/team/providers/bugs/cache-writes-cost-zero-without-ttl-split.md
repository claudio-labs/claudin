---
name: cache-writes-cost-zero-without-ttl-split
description: Streamed cache writes cost $0 when no 5m/1h split reached the cost code; fixed in #437, no live relay
type: project
paths:
  - "src/providers/usage/modelCost.ts"
  - "src/providers/shims/claude/streamUsage.ts"
---

**Symptom:** when a provider reported `cache_creation_input_tokens` without the `cache_creation` split, the
cache writes of a streamed request cost nothing, so `/cost` and `--max-budget-usd` read low. The same usage
from the non-streaming fallback was priced right.

**Where:** `updateUsage` (`streamUsage.ts`) always returns a `cache_creation` object, with zeros when none
came. `tokensToUSDCost` (`modelCost.ts`) took the split whenever the object existed, so its fallback to the
plain field never ran on a streamed request. An OpenAI-compatible relay that does send the split was hit
too, because `cacheMetrics.ts` hands on only the sum. By reading, so is Bedrock Converse
(`cacheWriteInputTokens`).

**Repro:** 1M cache-write tokens on Sonnet 5.6 through `updateUsage` and `calculateUSDCost`, 2026-12-25: $0
streamed and $2.50 not, for a vendor `/anthropic` endpoint and for a relay, with or without the split.
First-party, which sends it, costs $2.50 both ways.

**Status:** fixed in #437, merged 2026-12-25: what the total holds beyond the 1h part bills at the 5m rate.
No live provider was tried, and the recorded cassettes hold only zeros in these fields.

To check on a real relay (by reading): `cacheMetrics.ts` takes `prompt_tokens` to leave the cache writes out.
A relay that counts them in would be billed for them twice when streamed, as it already was when not.
