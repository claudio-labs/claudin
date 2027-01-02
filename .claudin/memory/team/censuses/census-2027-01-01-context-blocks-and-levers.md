---
name: census-2027-01-01-context-blocks-and-levers
description: "Census 12-18..01-01 by context block: old context re-read is the bill; what each lever gains"
type: project
expires: 2027-03-15
---

**Why:** on 2027-01-01 the user asked where needless tokens and misleading context come from, rtk left out. Window 12-18 →
01-01, one Mac, two codebases, 113 main threads: $2,712 at list prices in the transcripts, 83% of it main threads. Nine agents
(five on the web) and replays; no paid run, no code changed.

**How to apply:** pick a lever from here before inventing one. Every figure is a replay or a count on recorded sessions, so
it still needs an A/B for behavior. Prices: a main token costs its write plus one read per later call.

**The bill of main threads, by block** (output + write + reads for life, $2,259):
- thinking 23%, what the model wrote into tools 27% (Bash commands alone 14%), tool results 29%, attachments 15% (rules and
  notes on demand 7.4%, AGENTS.md and indexes 2.9%), system and tools 2.5%.
- 63% is spent over 400k of context (p50 452k). Of the reads, 33% are blocks from before the current prompt that it never uses.
- 66 prompts of over 60 calls hold two thirds of the spend, and start at 312k (p50). 37 plans were approved at 400k (p50).
- Look-only calls are 35% of main. Names the model writes: 5.3% were last seen over 200k tokens back, in 18% of the calls.

**Levers, in two weeks.** The user asked for each to be measured, and that night an agent did each: the app's own code, `main`
(b3ccd25c) as the baseline, the recorded bill ($2,686) hit as a control. The main session ran all eight again with the same
output. Seven of its own eight first replays had come out too high, two by six times or more.

| Lever | Saves, low / middle / high | Verdict |
|---|---|---|
| MCP: a server's prefix written once, its instructions on the first load of a tool | $13 / $20 / $24 of $32.5 | BUILT (#459), the same on the final code. Hiding the names behind search loses against it. Sub-agents that see only the servers their brief names: $2 more, not built |
| compact at 500k | $280 / $373 / $424 | 8.7% more calls. A graded A/B on Sonnet 5.6 passed at 347k on 01-02; on Opus and in real work open ([[large-window-compaction]]) |
| compact at 367k or idle (Claude Code 2.1.334, opencode 2.6.0) | $219 / $392 / $474 | 16.5% more calls; the idle trigger adds nothing on top, and alone is $27 |
| Explore under the 5x price step of Haiku 5.5 (100k) | $14 / $18 / $21 of $26.7 | DEPENDS: 89% of what its reports quote would be gone from its context by then |
| Read with a number every 10 lines | $12 / $24 / $29 | DEPENDS. No numbers at all: −$18 / $18 / $33, since 1,600 later uses had only the Read to take a number from. No edit ever failed by copying one |
| short output inside the notice of a finished shell | $0.5 / $1.6 / $6 | small; another session built it the same night (#458) |
| Sonnet 5.6 judging the auto mode of Opus sessions | $105 / $176 / $187 of $430 | REJECTED by the paid replay of 2027-01-02: it let 6 of 46 dangerous actions through ([[classifier-small-model-rejected]]) |
| deeper clip at the events that happen already: stub head 2000 → 500, old Bash commands, Git reads | −$7 / $28 / $102; the head alone $7 / $30 / $54 | DEPENDS, and small: on a smaller context the app clips later and compacts less, which eats half (first replay: $178). Old Bash commands lose, −$17 / −$8 / $29: names found only there are written again 19x more than by chance. With 367k the two give $408, not the sum |
| AGENTS.md and the rules not told again when only their checkout changed (27 of 69 changes) | $3.2 | BUILT (#459). The $13 measured at first counted text a clip had already taken. Another branch's near copy as its changed lines ($9, measured the same way): not built |
| the same move no longer rewrites the cache of the auto-mode judge | $10.9 of $453 | BUILT (#459). The two leaks are $56 in all; closing the rest makes the judge laxer ([[census-2027-01-01-side-requests]]) |
| no keep-alive ping once the cache is gone | $9 | BUILT (#459). The next request wrote the prefix again in every case seen |
| a rule attached on the first edit, not the first Read | $16 / $27 / $35 | DEPENDS: before any edit, 5 of 76 on main threads and 5 of 21 in sub-agents used something only the rule said, mostly names to search for |

**A price step is a window.** `main` does nothing when a session crosses one. Besides Haiku 5.5: GPT-6.3 Astra, GPT-6.2 Sol
(272k), Gemini 3 and 2.5 Pro, Grok 4.5-4.7. Projected from one recorded thread, a long Sol session costs $30.81 today and $9 to
$13 if it stays under.

After a relief clip 317k stay: 99k of stub heads, 57k of Bash commands, 99k of attachments, and ~300k are written again. A
compaction leaves about 90k: the first request after it shows 44k, and AGENTS.md and the rules come back on the second.

**Wrong in the code, and right since #459** (about $43 in two weeks with the levers built, 1.3% of the spend):
- Sonnet 5.5 and 5.6 read cache at $0.10, not $0.20, since 2026-10-07. Three benches keep a copy of the price table.
- Text joined to a tool_result goes with it when a clip takes that: what the user typed while the agent worked (3 of 20),
  changes of CLAUDE.md (29 of 69), and all of AGENTS.md where it came back after a compaction in the middle of a turn (4 of
  10, and the session went on without it). A clip also took results the model had never seen (6 of 109 clips).
- "your read now matches the disk" spoke of Claudin's record, and the model took it for its own text. With no new look at the
  file, 5 of 10 edits failed after the background-work note (0.2 expected) and 4 of 99 after the line of its own call (0.9);
  after a new look, 0 of 29. Only the first was reworded: in money it is level, and showing a diff instead loses.

**Still wrong:**
- GPT-6.2 and later bill top-level `instructions` uncached on every request ([[gpt-6-2-instructions-billed-uncached]]).
- After a compaction in the middle of a turn the first request has no AGENTS.md: it comes back behind the next result.
- A sub-agent gets AGENTS.md behind its first result, where a clip can take it. None of the 212 recorded ones clipped.

**What misleads the agent** (205 cases judged by hand): its own guesses and claims wider than the evidence (37 of 46
retractions). Tool failures do not rise with context size above 100k. Notes go stale on status (PR, branch), 56% of rewrites.

**Checked, not worth it:** text shown again ($49.5, about $4 can go), smaller memory indexes, a warning on model switch (1 in
two weeks), test output as a diff, hunks of its own edits hidden from `git diff`, clearing context at plan approval alone (1.8%).

**Kit:** `~/.claudin/bench/token-round-2027-01-01/` on the Mac that measured: `measure/<agent>/` (script, `result.json`,
`run.txt` of each lever), `measure/METHOD.md`, `comp/attrib.py` (bill by block), `comp/reuse.py`; `prefix/`, `repeats/`,
`misled/`, `side/`. Private data.

Related: [[census-2027-01-01-side-requests]] (the calls behind the conversation, 19.5% of spend), [[large-window-compaction]],
[[relief-clip-all]], [[census-2026-12-31-opus-5-6-bash-cuts]].
