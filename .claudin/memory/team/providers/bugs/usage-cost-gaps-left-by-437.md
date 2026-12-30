---
name: usage-cost-gaps-left-by-437
description: "Usage and cost since #437: three gaps still open, and the traps when touching the count"
type: project
paths:
  - "src/platform/usageContribution/usageContribution.ts"
  - "src/platform/stats.ts"
  - "src/platform/statsCache.ts"
  - "src/sessions/pure/usagePerResponse.ts"
  - "src/agent/coordinator/forkedAgent.ts"
  - "src/providers/usage/modelCost.ts"
---

**Symptom:** three counts can still be wrong after #437 (merged 2026-12-25):
1. `/stats` counts a response twice when a session of an earlier day is compacted and then forks an agent today. Its
   passes share no ids.
2. A `--fork-session` copy carries no `forkedFrom`, which can move the sub-agent-heavy share in `/usage`.
3. A relay that counts its cache writes inside `prompt_tokens` would be billed for them twice (by reading:
   `cacheMetrics.ts` takes `prompt_tokens` to leave them out), and `/cost` and `--max-budget-usd` would read high. No
   live relay was tried, and the recorded cassettes hold only zeros in these fields.

**Where:** 1 and 2: `usagePerResponse.ts`, the one fold over transcript entries that `/usage`, `/stats` and the cost
replay share. 3: `src/providers/cache/cacheMetrics.ts` and `tokensToUSDCost` in `modelCost.ts`.

**Repro:** none recorded.

**Status:** open, 2026-12-25. What #437 fixed, so nobody looks for it again:
- `/usage` and `/stats` added a response once per transcript line, about 3x too high: 7,258M tokens shown for a week
  against 2,605M. A compaction also wrote the parent's history again. `/cost` was right all along.
- A streamed cache write with no 5m/1h split cost $0. What the total holds beyond the 1h part now bills at the 5m rate.

**Why not fixed:** 1 and 2 were there before #437 and are small. 3 needs a provider to check against.

**When touching the count:**
- A compaction and `/btw` record only what they add to the parent's history. Any other fork that records must do the
  same, or its copy is counted again.
- Don't raise `STATS_CACHE_VERSION` for a recount. An older Claudin starts over on a version it does not know, and the
  days whose transcripts are gone go with it. The field `countsResponsesOnce` marks the count.
- `/stats` keeps activity and streaks and recounts tokens from the transcripts on disk, so a day whose transcripts are
  gone has none (user, 2026-12-25).
- `skipTranscript` is wrong for the compaction: its file holds the only record of what the compaction cost, and
  `request-census.ts` counts those files.
- Node's `readline` also splits at U+2028, which `JSON.stringify` leaves raw, and Bun's does not, so the suite cannot
  see it. `linesOf` splits at `\n` only.
- To check a total, compare it with one usage per `message.id`: call `computeUsageContribution('week')` from a `bun
  test` file, with a scratch `CLAUDIN_CONFIG_DIR` whose `projects` links to the real one.

The same trap for a grep over the transcripts is [[session-corpus-census-inflation]]. How `/usage` is laid out is
[[usage-grouped-by-provider]].
