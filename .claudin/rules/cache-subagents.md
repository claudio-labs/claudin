---
paths:
  - "src/agent/cache/**"
---
# Prompt cache — classifier, sub-agents and the 5m tier (split from cache.md §4)

## 4. Cache TTL tiers — new query sources default to the expensive 1h

- **A growing prefix stays cacheable only while the front stays put.** A
  budget filled newest-first drops its oldest entry on every call once the
  budget is full, so every call writes everything after the cut again — the
  auto-mode classifier did that past 200k chars
  ([[classifier-transcript-stable-cut]]). Cut at boundaries counted from the
  FIRST entry instead, so they never move on an append
  (`stableCutEntries` in `yoloClassifier/transcript.ts`), and replay a change
  against recorded sessions with `scripts/bench/tokens/classifier-cache-replay.ts`.
  A stable cut still writes everything it keeps each time it MOVES: at 25k
  chunks under a 200k budget that was 62% of the classifier's writes
  (2026-11-11). And a prompt made of one block per entry meets the 20-block
  lookback as soon as entries arrive that no call marked (Reads the mode
  accepted): 13%. Two levers answer them, on by default since 2026-11-12, and
  only pay together — the budget sized by the window
  (`CLAUDIN_CLASSIFIER_WINDOW_BUDGET=0` turns it off) and a lag breakpoint
  where the previous call ended (`CLAUDIN_CLASSIFIER_LAG_MARKER=0`,
  `yoloClassifier/lagMarker.ts`, the request's fourth and last
  `cache_control`). The replay has both as arms and files every full miss
  under its cause; a chunk size is a trade between how often the cut moves
  and how much each move rewrites, so check it against the replay's synthetic
  thread before changing it.
- The 5m tier's "reads refresh the TTL for free within a run" fails the
  moment a sub-agent WAITS: a fresh agent that spawns nested Agents and
  blocks 4–8 min rewrites its whole prefix on the next request (6× in the
  2026-09-10 census), and no TTL rule can help — the write that expires is
  chosen before the response that blocks exists. The answer is a read, not
  a write: `src/agent/cache/anthropic/keepAlive.ts` re-sends the last body
  with `max_tokens: 1` at 4m30s while nothing else is in flight. ON by
  default since 2026-10-09 (`CLAUDIN_CACHE_KEEPALIVE=0` turns it off):
  400 sub-agent prefixes expired behind foreground `sleep` polls and long
  test runs in one week, $592 of rewrites. Only the 5m tier is pinged, so
  the 1h main thread is untouched unless `CLAUDIN_MAIN_CACHE_TTL=5m`. The
  subscription quota's weighting of a ping is still unmeasured — accepted,
  `docs/tech/cache/keep-alive.md`. The control arm of both probes
  (`cache-keepalive-probe.ts`, `ttl-wait-probe.ts`) sets `=0`.
- **"Only the 5m tier" means every provider but firstParty/vertex** (and
  Bedrock under `ENABLE_PROMPT_CACHING_1H_BEDROCK`), since `should1hCacheTTL`
  is false there, and the ping is a floor read only where `max_tokens` reaches
  the wire. The Responses body drops it, so a Codex or Copilot GPT-5+ ping used
  to be a full generation. A transport adapter now says how to ping
  (`keepAlivePingParams` on the shim client, `src/providers/shims/codex/backend.ts`),
  asked at arm time and again at every ping, since a `/provider` switch
  re-routes the chain's body:
  - the ChatGPT Codex backend sends `max_output_tokens` (floor 16);
  - any other Responses host gets no ping;
  - an Anthropic SDK client has no such method and pings as before
    (pinned in `keepAlive.test.ts`).

  A new transport whose wire ignores `max_tokens` needs the same method, or
  its pings generate.
- Slim-subagent: `omitClaudeMdAttachments`/`omitGitStatusAttachments` on
  ToolUseContext gate `claude_md_delta`/`nested_memory`/`git_status_delta` in
  `pipeline.ts`. New attachment producers read globals and
  bypass the gate — honor the flags explicitly or Plan/Explore/WebResearcher get
  full CLAUDE.md + rules re-injected per Read.
  Three degrees since 2026-09-10 (`src/tools/AgentTool/readOnlyAgent.ts`,
  `runAgent.ts`): `omitClaudeMd` (Plan, WebResearcher — nothing);
  `omitMemoryIndexes` (the `Code` agent — CLAUDE.md and rules stay, the two
  `MEMORY.md` indexes go, applied by `getClaudeMdDeltaAttachment` because
  `getUserContext()` is memoized without arguments); and `readOnly: true`
  on the Agent input (Plan's omissions + write-tool denylist on any named
  agent). The census behind it: the family plus the first `src/` Read's
  rules were 43% of everything a fresh Code agent read. A fork keeps its
  parent's tool pool untouched — the `tools` array is the cached prefix
  (§5) — so `readOnly` is a no-op there. `CLAUDIN_DISABLE_SLIM_CODE_AGENT=1`
  restores the full injection.

