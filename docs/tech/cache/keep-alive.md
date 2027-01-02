# Prompt-cache keep-alive — on by default

Status: **implemented** (2026-09-10), **on by default since 2026-10-09**;
`CLAUDIN_CACHE_KEEPALIVE=0` turns it off. Promoted on the 2026-10-02..09
census: 400 sub-agent prefixes expired behind foreground waits (`sleep`
polls on a backgrounded `break-probe.ts`, 600–3600 s test runs) and were
rewritten whole — 94.8M tokens, $592 in a week, none of them preventable
by a TTL rule. Only the 5m tier is pinged, so by default that means
sub-agents; the main thread stays at 1h. The quota question below is still
open and was accepted with the promotion. Verified live on Opus 5.5
(2026-10-09):
- Main thread at 5m (`cache-keepalive-probe.ts`): with the keep-alive, one
  ping at 4m30s read 58,082 tokens for $0.012, and the turn after the 6-min
  pause read them back. That session cost $0.57. In the `=0` arm the turn
  re-wrote everything (read 0) and the session cost $0.94.
- A sub-agent whose foreground command ran 6 min (`--debug`, no proxy): the
  ping read 33,899 tokens for $0.0068, and the next call read 33,899 and
  created 137.

`scripts/bench/ab/ttl-wait-probe.ts` is meant to cover the sub-agent case,
but it cannot show this yet: its recording proxy never answers the
non-streaming ping. Its header has the details.
`src/agent/cache/anthropic/keepAlive.ts` is the module,
`src/providers/shims/claude/streaming.ts` captures the body and arms it,
`src/providers/shims/claude/cacheControl.ts` reads the companion
`CLAUDIN_MAIN_CACHE_TTL=5m`. The probe that decides it is
`scripts/bench/ab/cache-keepalive-probe.ts`.

## The two bills it answers

From the 2026-09-09..10 census
(`.claudin/memory/team/censuses/token-census-2026-09-10-hidden-injections.md`):

1. **Sub-agents that wait.** A fresh sub-agent is cached at the 5m tier
   (`should1hCacheTTL`: `agent:*` → 5m, because "reads refresh the TTL for
   free within a run"). When it spawns nested Agents and waits 4–8 minutes
   for them, nothing reads its prefix, the TTL lapses, and the request that
   carries the results rewrites the whole thing — six times in two days,
   346k tokens, every one traceable to an `Agent` tool_use right before the
   drop. No TTL rule can prevent it: the write that expires is decided on
   request N, before the response that blocks exists.
2. **The main thread's 1h premium.** The main thread pays the 1h tier (2×
   the 5m write price) so a user pause does not rewrite the prefix. Over the
   two days that premium was $14.64; a ping every 4.5 minutes across the 23
   gaps of 5–60 minutes would have cost $3.33 at the 5m tier.

## Mechanism

A timer that fires more than five minutes after the last read ends the chain
without a ping (2027-01-01). It does on a Mac that slept, where the prefix has
expired: three sessions of 2026-12-18..01-01 wrote 1.87M tokens through such
pings, $9.40, to keep what was already gone.

Anthropic refreshes a cache entry's TTL every time it is **read**. So a
request that re-sends the last body with `max_tokens` at the floor is one
cache read (0.1× the input price) and buys another window for the entire
prefix.

- `noteRequestStarted(key)` on every real request cancels the pending ping
  for that agent (`key` = `agentId`, or `main`).
- `armKeepAlive(req)` in `streaming.ts`'s `finally` schedules the first ping
  4m30s after the response completes, only when the request was at the 5m
  tier, the caller did not abort, and the request was agentic (main thread,
  `agent:*`, `sdk`, `hook_agent`). A side query has no `agentId`, so before
  2026-09-28 it took the `main` key, replaced the main thread's body and
  pinged a one-shot prompt.
- `cancelKeepAlive(key)` ends a chain for good: a finished agent
  (`runAgent.ts`) and `/clear` (`main`) call it, so no dead prefix is kept
  warm until the chain's ceiling.
- The ping re-sends the **same** params — `thinking` included, since changing
  it invalidates the message cache — with `stream: false` and
  `max_tokens: 1` (`CLAUDIN_CACHE_KEEPALIVE_MAX_TOKENS`), logs the usage it
  got back (`[cache keep-alive] <key>: read N created M ($x)` in the debug
  log), adds it to the session cost, and re-arms until
  `CLAUDIN_CACHE_KEEPALIVE_MAX_MIN` (default 30) after the first arm or
  until the next real request. A ping that errors stops the chain: a 400
  must never loop.
- A client whose wire drops `max_tokens` would turn that read into a full
  generation, so it says how to ping instead: `keepAlivePingParams` returns
  the body to send, or null for no ping. It is asked when the chain is armed
  and again at every ping, because the client routes by the provider active
  then (2026-11-23, #362). The OpenAI shim client uses it for the Responses
  path: the ChatGPT Codex backend pings with `max_output_tokens: 16`, and
  Copilot GPT-5+ and any other Responses host are not pinged. The Anthropic
  SDK clients have no such method, so everything above holds for them as is.

What it holds: one serialized request body per agent key for the life of the
chain. `streaming.ts` deliberately nulls its own copies after each request
so a 300k-token session's body can be collected; the keep-alive keeps the
last one on purpose, and only while the flag is on.

## What is not measured

**The subscription quota.** A ping is a request. Whether a Max/Pro plan
counts a request whose input is 99% cache reads at full weight, at read
weight, or per request is not documented, and the headless probe runs on the
same account as the live session, so it cannot separate the two. It was
promoted without that answer: watch the `/usage` meter in the first weeks,
and if pings turn out to count at full weight, `CLAUDIN_CACHE_KEEPALIVE=0`
restores the previous behaviour.

## Probe results

See the header of `scripts/bench/ab/cache-keepalive-probe.ts` — the three
arms (`1h`, `5m`, `5m+ka`) with a 6-minute pause before the third turn, and
the verdict line per arm.
