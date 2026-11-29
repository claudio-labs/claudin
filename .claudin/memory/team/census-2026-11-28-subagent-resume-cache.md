---
name: census-2026-11-28-subagent-resume-cache
description: Census 11-27..28 (claudin + ferrous-dns, 6,677 paired uses, $402.90) — every warm SendMessage continuation of a finished sub-agent re-wrote its cache (5 of 5 since 11-01), because runAgent.ts never recorded loop attachments in the sidechain; an unlabeled rewrite at the cache floor; fresh sub-agents had no scratchpad path; re-run 11-29: WaitFor sat ~60 min on agents that had ended; all fixed on fix/census-2026-11-28 (11-29), `then` for sub-agents not pursued
type: project
expires: 2027-01-28
---

Window 2026-11-27 → 11-28, claudin (5 sessions) and ferrous-dns (1), the census session left out:
6,677 paired tool uses (4,984 in sub-agents), 5,413 API calls. $402.90 in the transcripts
(claudin $400.10, ferrous-dns $2.80), about $200 a day against ~$58 in
[[census-2026-11-26-cache-clean-explore-caps]]. The difference is the work mix: two large features
(#373 MCP v2, #374 provider wires) built through Code agents. Code agents $200.91 (50%), main
thread $193.31, auto-mode classifier $49.69 (12%; 9% before), extract_memories $10.61, Explore
$5.74. All Anthropic models, priced.

**Cache: 17 drops, 4.0M tokens re-written (~$26, 6.5% of spend).** Opus 5.5 rates: $5/M for a 5m
write, $8/M for 1h, $0.2/M for a read.
- Main, 7 drops. 3 relief clips by size at ~730k (expected). 3 idle gaps of 88, 95 and 805 min
  (TTL). 1 unexplained: 45b0eb39 at 18:07:52Z re-wrote 315k, 44 s after a clip on the last call of
  a turn. The next turn was opened by a `<task-notification>`, and the turn line reads only "hit
  84%". Since 11-01 that happened after 1 of 9 turn-end clips. The cause was not found (no request
  dumps). It went unlabeled because `promptCacheBreakDetection.ts:1200-1207` compares reads only,
  and the clip had already left the read at the floor. `session-census.ts:511-516` counts
  prevRead + prevCreated for this reason.
- Sub-agents, 10 drops. 6 were 5m TTL expiries (gaps 5.5–107 min). **4 came after a SendMessage
  continuation within 2.4 min** (891k tokens, ~$4.3). Each read only the 10,157-token static
  prefix (once 0) after the previous call had 178–365k cached. Every warm continuation since
  11-01 broke, 5 of 5; the other 8 came after the 5m TTL had expired.

**Why the continuation breaks (code confirmed, bytes not):** `runAgent.ts:895-915` yields the
query loop's attachment messages without recording them in the sidechain, and
`resumeAgentBackground` rebuilds the agent from disk (`resumeAgent.ts:90-96`). The three agents had
40–57 Reads under `src/` each, and each sidechain holds 0 `nested_memory` rows (a sub-agent's
context gets its own trigger set, `forkedAgent.ts:382`). The main thread's transcript holds 11. So
the resumed request most likely lacks the rules the live one carried, and the resumed agent loses
them as context too. Another difference: a non-fork resume rebuilds the system prompt and tools
from live state (`resumeAgent.ts:174-176, 207-209`). This was ruled low for Code agents because
the batching note matches. The plan dossier (`hook_additional_context`, 31.6k chars) is attached
again on every continuation, byte-identical, which adds ~8k tokens each time (fixed below). The
rebuilt system prompt and tools are still unconfirmed: dump the next continuation's request and
diff it against the last live call.

**Context:** 0 compactions. Context per call p50 172k, p90 510k, max 735k. Output was 44%
thinking. The 1h TTL premium was $16.14, against ≈$107 that a 5m policy would have re-written.

**The counters, against 11-19..26:**
- Re-reads (3,933 reads). Duplicates: main 3 of 655 (0.5%; 1.4% before), sub 14 of 3,278 (0.4%).
  Outline → body: auto 7 + 77 sub, asked 0 + 101 sub, mostly a range after the outline. After a
  Bash cut: 0 + 28. After >1h idle: 2.
- Mergeable requests: core union main 15.5% (223 of 1,438; claudin was 13.4%), sub 14.7%.
  M-chain:step main 8.7% (7.8%), sub 4.3% (169 calls). **`then` on Edit/Patch:** main 26 of 225
  (11.6%; 163 of 573, 28.4%, in 11-19..26), Code agents 11 of 339 (3.2%; there were 4 sub edits
  before). Editing moved into sub-agents, and they barely chain a verify.
- Bash caps 75 (main 6, sub 69). The lane keeps 0: every one is a compound (`;`, `echo ---`, `&&`),
  a multi-dir `ls`, or a read behind a variable prefix (`WT=…; cd $WT; cat f | head -200`, 1
  case). 12 were re-run (15.4%). The 11-26 window's 63 were mostly Explore `git show`; Explore
  was not the source here.
- WaitFor: 29 calls, 4 timeouts, none with the `until` line in the output, 1 re-poll after a
  timeout. Empty slash-glob Greps: 2 of 19 (4 of 39 before).
- Tool errors 56 of 6,677 (0.84%; 0.83% before):
  - 23 of the model's own Bash commands exiting ≠ 0, and 6 Git (3 a pathspec, 1 that forgot a
    worktree `cwd`, each fixed 3 s later);
  - 7 denials: 3 the brief's "one command per Bash call", a `~/.claudin` read, a `bun -e`, and 2
    "Classifier declined to assess" (known since 10-15);
  - 4 from the user (3 ExitPlanMode reviews, 1 interrupt);
  - 2 batch skips, 2 Git backtick refusals (correct), and 1 Patch carrying the `[clipped: …]`
    placeholder, caught;
  - 3 read gates (a Write after `mv` moved a read file, one in a worktree, one Edit);
  - 1 memory frontmatter (`impact: none`), 1 WebFetch 403 (npmjs);
  - 2 missing paths (Grep `../../tmp/…` with no hint; Grep and Read with a hint);
  - 1 Read with `file_path` plus the same path as a one-entry `file_paths` (Haiku). This got zod's
    "Too small" rather than batchShapeRefusal's message, since `readMulti.ts:56-61` keeps the
    input as is when `file_path` is set.
- Two fresh Code agents in 45b0eb39 wrote to `<repo>/scratchpad/` (4 calls, 2 failed): the briefs
  said "a scratchpad file", and `enhanceSystemPromptWithEnvDetails` (`prompts.ts:909-921`) gives
  a fresh sub-agent no scratchpad path.

**Re-run 2026-11-29 (same window, now to 11-28 21:45: 7,135 uses, 60 errors, ~$417).** The only
new data was the census session 6b51e3e3; every counter above held within a point, and none of
the four checks below had a new case. It added one finding: **WaitFor kept the main thread
waiting on background agents that had already ended.** Three calls polled an agent's
`tasks/<id>.output` (a symlink to its sidechain): first `tail -c 300` for
`"stop_reason":"end_turn"`, which never falls in the last 300 bytes of the line, then twice
`until: NEVER_MATCHES_PLACEHOLDER` used as a sleep. They kept waiting 11.8, 8.9 and 15.4 min after
the agents ended, and the user interrupted the last one at 22:01; the plan it was writing
(`.claudin/plans/effervescent-swimming-origami.md`) stopped there, and its red repro suite was in
the scratchpad, now gone. Since 10-01: 6 such calls in 4 sessions, all ended without a match, and
~60 min of waiting came after the agent had ended. An agent's completion is a `next`
task-notification that `query.ts:1139-1150` drains only between tool calls, and
`WaitForTool.ts:294-322` stops only on a match, settle, timeout or abort.

**Fixed on `fix/census-2026-11-28` (2026-11-29, local, not pushed):**
- **Resume:** runAgent records the loop attachments a transcript keeps (`isLoggableMessage`), and
  advances the chain only for those. resumeAgent passes the history as `resumedHistory`, so a
  resume records only what follows it, chained to its last entry, and skips the skill preloads.
  The dossier and the plan brief are attached only when the history holds none (`historyHolds`),
  so a plan mode or a plan that came after the spawn still reaches the agent (review round). User
  SubagentStart hooks still fire. It seeds the agent's `nested_memory` dedup from the history.
  Live on Haiku 5.5: the continuation 6 s after the
  agent ended read 13,343 (= 13,031 + 312), with 0 duplicate uuids and the three loop
  attachments (`deferred_tools_delta`, `skill_listing`, `bash_git_instructions`) in the
  sidechain. Those three were what the rebuild used to drop.
- **Floor label:** the detector also expects back what the previous response wrote. A read
  under 95% of that, short by ≥2k, with ≥2k written, is labeled `floor rewrite — read held at …`.
  Over the corpus since 11-01 it would fire on 1 of 14,617 main calls and 1 of 11,143
  sub-agent calls. The idle-gap clip now names itself on the `[Cache:]` line. The plan's "gap
  within the previous TTL" term was not built: the 95% ratio stands in, and `buildCacheBreakReason`
  still names a TTL expiry, so the label stays true.
- **Scratchpad:** `enhanceSystemPromptWithEnvDetails` appends `[SYSTEM_PROMPT_SESSION_MARKER,
  getScratchpadEnvItem()]`. Live, a fresh Code agent wrote `note.txt` under the session scratchpad.
- **Read:** a one-entry `file_paths` equal to `file_path` folds into one Read.
- **WaitFor:** `src/agent/query/midTurnDrain.ts` holds the drain filter and the inline modes,
  shared by query.ts, pipeline.ts and WaitFor. A wait ends `notified` when the next round would
  deliver a notice, a Monitor event or a typed prompt (user, 11-29), or, for a sub-agent, a
  message waiting on its task (`pendingMessages`: SendMessage, a prompt typed in its view). It
  checks before the first poll too. It never ends on a `!cmd`, which the drain keeps queued, the
  0 ms wake loop CC's Sleep once had. No killswitch (user). Live: `[WaitFor: notified after
  11.5s]` on a 15 s background sleep. WaitFor derives the thread from `agentId`
  (`drainThreadOf`). query.ts keeps its `querySource` test: the review found every non-main loop
  sets an agentId, so the two agree, but moving query.ts would change the drain for any
  `query()` caller that does not, and that was not audited.
- **Review round (11-29: bugs / elegance / validation), all fixed:**
  - a resume skipped the brief and the dossier even when the history had neither;
  - a sub-agent's WaitFor sat out messages sent to it;
  - a notice already queued let the first poll run.

  Plus: `resumedHistory` for the count; one `fellShort`/`READ_HOLD_RATIO` for both detector
  branches; typed inline modes; the incident told once; tests for the rule seeding, the pause
  unsubscribing, a sub-agent with the scratchpad off and a bash-mode command left queued.
  `swarm` teammate mailboxes have the same gap as pending messages; not reproduced, not fixed.
- **Not pursued (user, 11-29): `then` for sub-agents.** The A/B with placebo would cost ≈$120
  (3 arms × 3 reps at ~$13 a run, [[subagent-unit-ab-2026-09-29]]). The gain's ceiling was ~171
  calls in 2 days, ≈$4–8.
- **Left out of the plan, on purpose:** a `callModel` seam on runAgent (the harness's restored
  `spyOn` needs no production parameter). `restoreSkillStateFromMessages` is not called for
  sub-agents either: it writes the main session's skill state and latches.
- **Dropped premise:** persisting a sub-agent's clip set. `currentKey()` only keys a swarm
  teammate apart, so ordinary sub-agents' clips already live under the session key.
- **Evidence:**
  - Cover first: runAgent 4→97% of lines, resumeAgent 16→100%, prompts 52→97%, the detector
    89→99% (`coverRunAgent/ResumeAgent/Prompts/CacheBreakDetection.json`, 102 probes red).
  - The red suite: 15 red on the red commit; the review round's: 4 red.
  - `census1128.json`: 41 probes red after the review round (33 before).
  - Full suite: 21,065 pass, 0 fail.
  - `wire-diff.ts` could not run (both CLIs "Not logged in" against the mock); the bundle-driven
    `wirePrefix.e2e` and the prefix invariants passed.
  - Live re-check after the review round (Haiku 5.5): a background agent's 120 s WaitFor ended
    `notified after 26.3s` when main sent it a message, delivered as `queued_command` right after;
    the next continuation read 13,557 (= 13,249 + 308), 0 duplicate uuids.

**The 11-26 checks:**
- Git results at exactly 30,000 bytes: 0 of 292.
- WaitFor timeouts with the line present: 0 of 4.
- Git "inside the argument" refusals: 0.
- Read over-cap refusals: 0.
- Missing path with no "Did you mean": 1 of 3.
- Raw tmux Bash: 0, against `tui-probe` 5 (106 before).
- Ad-hoc transcript scans: 1, denied by its brief; `--dump`: only this census.
- Batch Reads with offset/limit: 21, 1 error (the shape case above).
- Playwright in ferrous-dns: 3 of 3 succeeded.

**Checks for the next census:**
- Warm continuations (SendMessage within 5 min): expect each to read back the previous call.
- `floor rewrite` labels on `[Cache:]` lines: what each was (expect ~1 a fortnight).
- `then` share in Code agents.
- Sub-agent writes under `<repo>/scratchpad/`.
- WaitFor on `tasks/a*.output` or a never-matching `until`: expect `notified`, not a timeout.
