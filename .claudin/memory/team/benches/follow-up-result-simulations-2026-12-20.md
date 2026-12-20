---
name: follow-up-result-simulations-2026-12-20
description: "Results that answer the next call before it is made, simulated offline 12-20: all three lose"
type: project
---

**Why:** the fewer-turns round ([[chained-commands-fewer-turns]]) asked whether a tool's result could carry
what the next call fetches, saving that request. Three shapes were simulated over the 12-13..19 corpus
([[census-2026-12-20-turns]]), each priced at list (Opus 5.5; cache writes 1h on main, 5m on sub) against
the context the added tokens then ride in, with two lifetimes: until the thread ends, compacts or clips,
and the same capped at 30 requests. Each gate was registered before its numbers. None passed; nothing was
built.

**How to apply:** do not reopen these with the same trigger. A saved request is worth ~$0.09 on main at
~433k of context, and an added line is paid again on every later request it stays in: one saved main
call pays for ~583 lines never re-read, ~143 at the median life of 145 requests. Any future "carry the
next step" lever has to beat that arithmetic, so start from the follow-up's real shape.

1. **Grep carries ±K lines around each match** (K 5-40, up to M matches in F files, 60 policies): 0 of 60
   positive on main or sub with the long life; the best with the short one is +$0.22 a week (7 calls).
   One-match searches are the least followed (16% on main against 37% for 6-20 matches), and the
   follow-up reads 46-61 lines, which ±K rarely contains. Ceiling if every such follow-up vanished for
   free: $23.85 a week main, $9.22 sub, against $925 and $517 of spend.
2. **Read carries the same-file functions a body calls** (the user's idea): the pattern is 57 calls a
   week (0.4%), never a chain of 2+ on main; `symbol=` is 16 of 3,343 partial reads, which are line
   windows after a grep. A footer naming the callees: -$0.8 to -$1.6 a week; their bodies inline (500-5k
   token budgets): -$4 to -$31, 0 calls saved, because in 25 of 30 placed pairs the follow-up read more
   than the bodies. An opt-in parameter used perfectly: 22 calls, +$1.3-1.7, only under generous credit.
3. **A search for one identifier carries its declaration's body** (caps 40/80/150 lines; trigger: the
   pattern is one identifier and the outline scanner finds its declaration among the matches): 245 main
   and 585 sub such searches, the declaration visible in 50 | 111. The next call fell inside the body 0
   times; 9 | 15 overlapped it, each reading a median 23-24 lines more (doc comment, neighbours, a later
   use), so even an uncapped body earns nothing. Net -$0.14 to -$0.46 a week, main and sub. Of the
   cross-file hops (77 | 170 in the census; 80 | 172 on this simulation's own extraction, which also parses
   `git grep` and multi-`-e` searches), 68 | 127 searched an alternation or a declaration keyword this
   trigger does not take. Outside the registered method: a looser trigger plus credit for any overlapping
   read clears +$0.9 a week (24 calls, 0.16%).

**Evidence:** the round's scratchpad (`grepsim/` was lost in the 12-20 reboot; `corr/` and `hopsim/` hold
the scripts and reports for 2 and 3).
