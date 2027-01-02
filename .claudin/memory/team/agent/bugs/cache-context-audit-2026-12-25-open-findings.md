---
name: cache-context-audit-2026-12-25-open-findings
description: "Cache/context audit 12-25, what #437 left open; relief clipping Git results was tried and taken back"
type: project
paths:
  - "src/agent/compact/microCompact.ts"
  - "src/agent/compact/autoCompact.ts"
  - "src/agent/cache/anthropic/keepAlive.ts"
  - "src/providers/transport/withRetry.ts"
  - "src/platform/main.tsx"
  - "src/terminal/markdown/Markdown.tsx"
---

**Symptom:** an audit of cache, context and speed, each finding checked on 2026-12-25 against `643df365` and
against one Mac's transcripts (105 sessions, 12-08..25, $1,613 at list prices). #437 fixed four: the usage
counts and the cost of cache writes ([[usage-cost-gaps-left-by-437]]), the stale result cache
([[tool-result-cache-removed]]) and the launcher's cache sweep ([[startup-v8cache-gc-blocked-exit]]). The rest
are true in the code and small in use.

**Where:**
- **Relief clips leave Git results whole.** The client clip picks by a hand-kept list (`COMPACTABLE_TOOLS`,
  `microCompact.ts`), while the server-side clear reads `clearableResult` off the tool. Git, Build, RunTests,
  Typecheck, LSP, Monitor, Container and WaitFor declare it and are never clipped. About $11 in the period,
  nearly all Git. Agent is left out on purpose (`toolContract.ts`). **Reading the flag was tried in #437 and
  taken back** (`240dad15`, `8aaf366e`): it answers for a tool, not for a call. After an idle hour the reply to
  a `gh pr create` became a ten-token stub, and 390 replies of mutations in the period were short enough to go
  whole. It needs a flag per call first. The other objection, Git's delta pointing at hunks that were gone, left
  with the delta in #457. Measured per call on 2027-01-01: reads hold 1.9M of Git's 3.1M result tokens, and
  clipping them saves $1 / $13 / $20 in two weeks ([[census-2027-01-01-context-blocks-and-levers]]).
- **The autocompact breaker lasts one prompt**: the count is on the loop's State. It never tripped, and #437
  only corrects its log line, which said "this session". Don't move it to the session: past 3 failures
  `query.ts` refuses every request over the threshold, so the session would be stuck.
- **Nothing caps the results of one turn together.** The cap there was had never run, and left with the
  upstream gates (#251). Largest batch 154k chars; 19 of 14,255 went over 100k.
- **The keep-alive ping sends `max_tokens: 1` with the last request's thinking.** The API refuses that with a
  thinking budget, and the chain stops with only a log line. It takes the 5m tier (Bedrock, Foundry, `-p`) and
  a model on budget thinking (4.5 and older, or `CLAUDIN_ENABLE_ADAPTIVE_THINKING=0`). Inferred, not run.
- **A real "prompt is too long" ends the turn** instead of compacting, and Claude text is estimated at 3.5
  chars a token, which is low for tool output. 0 cases.
- **The REPL is preloaded for every command** except help and version (`main.tsx`). On the Node launcher that is
  about 40 ms of `mcp list` or `-p`, and 60-75 ms with no compile cache.
- **A list is lexed whole on every streamed frame**, since `Markdown.tsx` cuts only after a paragraph or a code
  block: p95 32 ms at 300 items. The longest list in 1,832 replies had 26.
- **Some retry waits say nothing** (from the 10-30 census, still so on 2026-12-30). `withRetry.ts` tells the user
  it is waiting only when the error is the SDK's `APIError`. Any other error, and the short wait that keeps fast
  mode on, sleeps in silence. One session logged 282 s of waits that its transcript does not explain.

**Not a bug:** the task list does come back after a compaction. A reminder with the whole list arrived 1 to 4
responses later in 5 of 5.

**Repro:** none needed; each item names its code.

**Status:** open, 2026-12-25.

**Why not fixed:** too small to earn a change (user, 2026-12-25). None of this touches the largest cost,
reading the context again (53% of the spend): [[large-window-compaction]].
