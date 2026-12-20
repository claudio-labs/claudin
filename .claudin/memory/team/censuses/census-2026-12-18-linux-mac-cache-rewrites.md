---
name: census-2026-12-18-linux-mac-cache-rewrites
description: "Census 12-13..18 + first Mac corpus: five cache rewrites traced (four fixed 12-19), context p50 273k"
type: project
expires: 2027-02-18
---

**Why:** Window 2026-12-13 → 12-18 on the Linux box (census session 00bf8227 left out; claudin +
ferrous-dns, 11,125 paired tool uses, ≈$1,048 at list prices) and, for the first time, a Mac corpus
brought over as an archive (2026-12-07 → 12-18, 134 transcripts, 9,825 paired uses, ≈$734, another
codebase, v1.2.4 → v1.2.6). Baseline: [[census-2026-12-09-bash-drift-context-growth]].

**How to apply:** The next census checks the `client-side prefix rewrite` lines that name no clip
against the four signatures below, context p50/p90, the `then` share of main Edit/Patch, and the Mac
numbers, which now have a baseline. A foreign corpus is read with `CLAUDIN_CONFIG_DIR=<dir holding
projects/>`: all five census scripts follow it.

**Counters (Linux | Mac):**
- Context per call: claudin p50 273k / p90 622k (12-09: 232k / 597k) | p50 241k / p90 610k. Cache
  reads are 59% | 56% of spend. Classifier 11.6% | 9.9% of spend.
- Re-reads: main duplicates 22 of 2,350 (0.94%) | 12 of 1,942 (0.6%); sub 5 of 3,260 | 6 of 1,516.
  By line number, 6.2% | 4.9% of Read body chars had been returned before in the thread; of that,
  81% | 73% had an edit in between, 15% | 14% had lost the earlier copy to a clip or a compaction,
  2% | 9% were true duplicates.
- Auto outline followed by the whole file: 30 of 73 | 28 of 45. All 42 outline → full cases fired on
  the 10k-char trigger, median body 16K | 13K.
- Mergeable, core union: main 12.3% (682 of 5,536; 8.8% before), sub 10.2% | main 7.0%, sub 6.1%.
  `then` on main Edit/Patch: 229 of 637 (36%; 12.4% before) | 28 of 557 (5%).
- Bash caps 72, lane kept 0, 9 recovered | 85, lane kept 5, 15 recovered.
- WaitFor 136 calls, 3 re-polls, none after a timeout | 243 calls, 6 re-polls; 53 came right after a
  `run_in_background` launch and 42 ended `notified`. Empty slash-glob Greps 1 of 28 | 7 of 55.
- Bash share, main: grep 44% of 1,086, read 25% of 1,378, edit 12% of 916 (24% before) | 37%, 25%,
  15% (8.4% once `/private/tmp` scratch writes are left out). 51% | 54% of Bash greps join two or
  more greps; 22% | 17% fit one Grep call as the tool stands. 31% of Bash reads ask two or more ranges.
- Tool errors 118 of 11,125 (1.06%; 1.27% before) | 262 of 9,825 (2.67%: 28 are one MCP server's
  rate limit, 32 are BSD userland, 19 are classifier denials of which 8 judged a hook's rewrite).
- Cache: 21 drops, 5.81M re-written (11 and 2.89M before) | 42 drops, 9.03M. Relief clips 13 events
  4.0M | 8 events 2.6M; idle-gap clips after a cold cache 1 | 18.
- What main threads add to context, by chars: thinking signatures 42% | 36%, Read results 13% | 9%,
  Bash results 9% | 8%, `nested_memory` rules 5.6% | 4.3%, `claude_md_delta` 2.3% | 9.9%.
- Attachments are 14.5M chars against 25.2M of tool results on Linux. A sub-agent thread starts with
  about 27k chars of deferred-tool names and MCP instructions (165 attachments, 2.2M chars).
  `testing.md` is 45k chars and was attached 39 times.

**Verified against transcript and code (fixed 2026-12-19, see below):**
1. **A local command run while a turn is in flight rewrites the prefix on the next turn.**
   `executeImmediateCommand` appends two `local_command` messages at the array's tail, which is the
   middle of the running turn (`useOnSubmit.ts:250-254`; its comment says they are not sent to the
   model). `normalize.ts:747` sends them, merged into the preceding tool_result message. The running
   turn never sent them, the next one does. dbda1102 12-15 03:41: `/remote-control`, 668k re-written;
   2 of 2 mid-turn commands since 12-07 broke, 0 of 7 idle ones.
2. **The first turn after an auto-compaction re-writes the new prefix when the session has crossed
   midnight.** `postCompactCleanup.ts:108` clears the `getUserContext` memo, the running turn keeps
   the copy it took at `useOnQuery.ts:382`, and the next turn renders `Today's date` anew
   (`context.ts:173`). 64b47fe7 12-13 13:15 (331k, message 0) and a Mac session (190k). A second
   compaction on the same day did not break.
3. **Cancelling a just-sent prompt wipes the clip registry.** The auto-restore (`useOnQuery.ts:676`)
   rewinds through `rewindConversationTo`, which calls `resetMicrocompactState()`
   (`useMessageActionsController.ts:107`): every id goes, not only those of the cut messages. A
   `clip-state` record with empty sets follows the cancelled prompt in the transcript. Mac, 12-16:
   282 stubs back to full bytes, 377k re-written, the idle-gap clip undone.
4. **An aborted request moves the break detector's baseline.** `recordRenderedMessages` overwrites
   `pendingMessageMutation` on every render (`promptCacheBreakDetection.ts:655`), so in case 3 the
   line named the edited prompt (`mutated at 655/656`) while the server dropped thinking from 564.
5. The open `messages mutated` break of [[clip-frontier-stalls-on-image-blocks]] is live in v1.2.6:
   first request of the second turn after an idle-gap clip, a tool_result message 55 back that had
   two `task_status` attachments folded in, no kind named, 437k re-written.

**Census script gaps found (fixed 12-19):** `bashJob` exempted `/tmp/` only, so macOS scratch
writes counted as edits; `SLEEP_OR_CAPTURE_RE` counted `for … sleep 5` retry wrappers as polling;
"read right after editing" matched raw path strings and missed relative Patch paths. Re-run on the
fixed scripts: Mac edit share 15.5% → 9.2%, Mac wait turns 186 → 73 (43 until a retry loop that
breaks on a probe, `until curl -sf …; do sleep`, counted as a wait again); read-after-edit was the
LINUX figure, 118 → 247 (Mac 191 → 193). The 15% / 179 / 119 above were counted by the old scripts.

**Acted on (2026-12-19, branch `perf/census-12-18-cache-context-tools`, PR #416):** causes 1-5 fixed with a
red test each (A1 lines held to turn end; A2 prompt re-rendered after a mid-turn compaction; A3 a
rewind prunes only the cut ids; A4 the detector compares with the last answered request; 5 a clipped
array result settles as an array — mechanism in [[clip-frontier-stalls-on-image-blocks]]). That
removes 999,115 (Linux) and 1,004,463 (Mac) of the re-written tokens; the sixth event, a resume with
no changed message, is open as [[resume-unavailable-miss-2026-12-08]]. Measured over the same
recorded sessions: `claude_md_delta` 225,892 → 168,546 | 795,514 → 196,213 chars; MCP instructions
to Explore 124,993 → 0 | 171,567 → 0; the plan in Code dossiers 1.89M → 0.88M chars (median 35.4k →
15.7k); `testing.md`/`cache.md` attachments 2.19M → 0.89M with companions, −59% (the rules were split into
a core, scoped companions and docs/tech references; re-measured after the review round put the
suite list and the loop invariants back). Tool changes: [[read-ranges-grep-queries]],
[[auto-outline-dynamic-threshold]]; Grep windows long lines; a background launch says it is
notified; a classifier timeout is retried once then denied; unparseable tool input is answered as
such. The next census measures adoption of ranges and queries, and whether WaitFor still follows a
background launch.
