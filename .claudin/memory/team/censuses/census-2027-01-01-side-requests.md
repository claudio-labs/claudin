---
name: census-2027-01-01-side-requests
description: "Side requests 12-18..01-01: 19.5% of spend, 14% the auto-mode judge; levers, most estimated once"
type: project
expires: 2027-03-15
---

**Why:** the model calls a user never sees beside the main loop and its sub-agents were $647 of $3,316 in two weeks (one Mac,
two codebases, list prices, Sonnet cache reads at $0.10). No note had split them by source and lever before.

**How to apply:** one agent estimated every figure here on recorded sessions. Only the levers marked *measured* were done
again against `main`, and the first two of them came out lower. The levers of
[[census-2027-01-01-context-blocks-and-levers]] were all measured twice, and seven of the eight came out lower the second time,
so measure one of these with the app's own code before building it. Sonnet as the judge was rejected, so the other levers on the judge
keep their full price.

| Source | Calls | $ | Share |
|---|---|---|---|
| auto-mode judge (`auto_mode`) | 14,156 | 464 | 14.0% |
| dream | 557 | 85 | 2.6% |
| memory extraction | 416 | 74 | 2.2% |
| keep-alive pings of sub-agents | 64 | 12 | 0.3% |
| WebSearch | 42 | 6 | 0.2% |
| compaction, suggestions, away summaries, WebFetch, titles | 414 | 7 | 0.2% |

**Levers, in two weeks:**
- **Sonnet 5.6 judging Opus sessions** (*measured*, rejected on quality): $176 of the $430 the judge costs on `main`, where #449 already settles
  1,273 of 13,828 recorded questions. First estimate: $199. Its quality is in [[classifier-small-model-rejected]].
- **The judge's two cache leaks** (*measured*): $56 of leaks. #459 takes the $10.9 that changes nothing the judge reads: a
  move between checkouts with the same CLAUDE.md. The rest was built and taken back in review, $22.6 more, since each half made
  the judge laxer: a change of CLAUDE.md told inside the transcript leaves a withdrawn permission standing in front, and a
  hand-back with the sub-agent's prompt shows what the main agent asked for as the user's words. A paid replay of dangerous
  cases comes before either.
- **The judge sees less of the transcript:** about $44 with a cap of 250k characters that keeps all user text (6.3% of what is
  read). That variant was not simulated, and an old call that explains a later one would be gone.
- **One judgment per response instead of one per call:** about $41, 17% fewer requests (25% on Opus 5.6). It never sees tool
  results, so later calls can be judged up front. A bad call could hide among good ones.
- **Reads proven by the parser skip the judge** (*measured*): $17 on `main`, with 1,200 verdicts left to clear. First estimate:
  $36.5 for 2,060 verdicts (14.8%). None of them was ever denied. Most ask only because
  the path is outside the project, where Read may go freely in auto mode. 143 commands with sensitive names stay judged, and
  one of those was a real denial.
- **The dream without the parent conversation:** about $32. Nineteen dreams at $4.46 each, reading 399k tokens a call.
- **Memory extraction less often:** about $29 if the idle timer goes from 10 to 50 minutes (83 runs to 51). Closing the
  terminal earlier loses the tail. Whether a run wrote anything is mostly not recorded, so "only when there is something to
  remember" has no price yet.
- **No ping once the cache is gone** (*measured*, built in #459): $9.4. Three sessions wrote 1.87M tokens through pings whose
  timer fired after the Mac had slept, and the request after each wrote the prefix again.

**Facts about the judge:** 30 denials in 13,961 verdicts, and the model found another way after 25. 0.9% went to the second
stage. The user never overrode one.

**Not worth it:** compaction already skips its cache write, and away summaries, WebFetch and titles are on Haiku for $0.56.

**Kit:** `side/` in the directory the other census names. `uses.jsonl` there holds private commands.
