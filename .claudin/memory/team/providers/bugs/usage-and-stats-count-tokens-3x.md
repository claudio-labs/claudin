---
name: usage-and-stats-count-tokens-3x
description: "/usage and /stats added a response once per transcript line, ~3x too high; fixed in #437, two gaps left"
type: project
paths:
  - "src/platform/usageContribution/usageContribution.ts"
  - "src/platform/stats.ts"
  - "src/platform/statsCache.ts"
  - "src/agent/coordinator/forkedAgent.ts"
---

**Symptom:** the token totals of `/usage` ("What's driving your token usage?") and of `/stats` read about
three times too high, and `/usage` blamed a "subagent" type that hardly ran. One Mac on 2026-12-25,
against a count that takes each `message.id` once:

| | shown | real |
|---|---|---|
| `/usage`, 7 days | 7,258M | 2,605M |
| its "subagent" share | 16.2% | 0.1% |
| `/stats`, cache reads | 13.6B | 4.5B |

`/cost` is right: the cost tracker does not read these totals.

**Where:**
- `sumTokensInWindow` (`usageContribution.ts`) and `processSessionFiles` (`stats.ts`) added the usage of
  every assistant line. A response is written as one line per content block, each with the whole usage.
- A compaction's fork wrote the parent's history again into `subagents/agent-acompact-*.jsonl`
  (`recordSidechainTranscript(initialMessages, …)`, `forkedAgent.ts`), usages included. It has no
  `.meta.json`, so `/usage` files it under "subagent". Five of them held 162 MB of the 720 MB on disk.

**Repro:** call `computeUsageContribution('week')` from a `bun test` file, with a scratch
`CLAUDIN_CONFIG_DIR` whose `projects` links to the real one, and compare with one usage per `message.id`.

**Status:** fixed in #437, merged 2026-12-25. One fold over the entries of every file, originals before copies
(`usagePerResponse.ts`), serves `/usage`, `/stats` and the cost replay. A compaction and `/btw` record only
what they add. `/stats` keeps activity and streaks and recounts its tokens from the transcripts on disk, so a
day whose transcripts are gone loses its tokens (user, 2026-12-25). When touching it:
- Don't raise `STATS_CACHE_VERSION` for a recount. An older Claudin starts over on a version it does not know,
  and the days whose transcripts are gone go with it. The field `countsResponsesOnce` marks the count.
- `skipTranscript` is wrong for the compaction: its file holds the only record of what the compaction cost,
  and `request-census.ts` counts those files.
- Node's `readline` also splits at U+2028, which `JSON.stringify` leaves raw, and Bun's does not, so the suite
  cannot see it. `linesOf` splits at `\n` only.

**Still open, as before it:** `/stats` counts a response twice when a session of an earlier day is compacted
and then forks an agent today, since its passes share no ids. A `--fork-session` copy carries no `forkedFrom`,
which can move the sub-agent-heavy share in `/usage`.

The same trap for a grep over the transcripts is [[session-corpus-census-inflation]]. How `/usage` is laid
out is [[usage-grouped-by-provider]].
