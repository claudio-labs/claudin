---
name: token-bench-measurement-traps
description: "Checklist before trusting a headless token A/B: tools, usage rows, arm order, text served"
type: project
verified: 2027-01-01
---

Each line gave a confidently wrong number that survived a first review and fell to a direct check (2026-08-09 to 11-24).
The cases, with their numbers and setups, are in [[token-bench-traps-history]].

**Why:** the errors do not push one way, so "roughly this" is never available. Only a metric whose ranges do not overlap is.

**How to apply:** go through the first list before the first paid run, and the second before writing a result down.

**Before the run:**
- **Limit tools with `--tools X --strict-mcp-config`.** `--allowedTools` only adds allow rules: 40 tools stayed visible
  against 2. Report the tool mix of each arm, and throw away a run where one used a tool outside its gate.
- **Prove that the arms differ.** Assert the text each one was served and abort on rep 1: a stale `dist/` reads as a clean
  null. On a minified bundle use a ranged Read, since `grep -c` skips long lines in silence.
- **Warm a prompt that was never sent.** Its whole prefix is a cache write on the first run.
- **Alternate the arm order.** Whoever runs first pays the cold cache.
- **Give every run a fresh git repo.** A reused folder changes the git status line of the prompt.
- **Keep the run directory out of `/tmp`**, and commit each rep's report as it ends. A reboot took a rep.
- **`wire-diff.ts` drops every `CLAUDIN_*` variable**, so it runs each arm on the real config: start the arms through a
  wrapper script that exports a throwaway one.
- **Pick metrics both arms can have.** One that is zero by construction compares nothing.
- **Grade the answer.** The cheapest way to finish an edit task is to do less of it.
- **Check that the feature can fire** on the fixture: size under the outline limit, enough passes, and for a clip, that one
  really happened. The released binary against the working tree prices everything since the release.

**Reading it:**
- **Take the largest value per `message.id`**, field by field. There is one row per content block, and `output_tokens` grows
  as the message streams.
- **Between two CLIs, merge the stream and the transcript by message id.** Claude Code's stream said 242 output tokens where
  its transcript had 4,333.
- **stream-json has each tool result twice**, and each assistant event too ([[stream-json-duplicate-assistant-events]]).
  Count per `tool_use_id`.
- **Price all four terms.** Cache read is usually the largest.
- **With N=3 a median is no finding if the ranges overlap.** Report the separation metric by metric, and pair by pair.
- **A null counts only when the arms were shown to be different.**
- **Replaying `delegation-steer-ab.ts`** merges by rep number, and prices and paths had faults: read the history first.

**Before believing a replay over transcripts** (2027-01-01: seven first estimates were measured again with the app's own code,
and every one came out lower, two by 6x or more; [[census-2027-01-01-context-blocks-and-levers]]):
- **Let the app decide again.** A policy replayed at the recorded events misses that the smaller context clips later and compacts
  less: $178 became $28.
- **The same output twice proves the run, not the reading.** Count the key figure by a route of your own: "120 messages of the
  user" lost to a clip were 3, and the other 116 were notices of the app.
- **Count the requests that would vanish, not the calls that hold the act.** Of 142 calls said to do nothing but open a finished
  output, 71 did, and their cache writes stay: $12 became $1.6.
- **A cost per line needs bare text in the same fit.** Numbered bodies alone charged the newline and the indent to the number:
  3.3-5.1 tokens a line became 2.16.
- **A fork's file mirrors its parent.** Dedupe by `message.id` across main and sub-agent files: $769 of sub-agents was $441.
- **After a compaction, read the second request.** AGENTS.md and the rules come back there: 44k was about 90k.
- **Two savings on the same tokens do not add.** Replay the pair: $585 was $408.
