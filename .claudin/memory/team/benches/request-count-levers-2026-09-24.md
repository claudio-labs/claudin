---
name: request-count-levers-2026-09-24
description: "Fewer requests per session: read-only globs, `then` and the path cap are on; six levers parked"
type: project
paths:
  - "src/agent/tools/toolOrchestration.ts"
  - "src/agent/tools/responseChain.ts"
  - "src/agent/prompts/steeringToggles.ts"
  - "src/tools/FileReadTool/readGlobs.ts"
  - "src/tools/shared/editThen/*.ts"
  - "src/tools/GrepTool/grepBodies.ts"
  - "src/tools/shared/outputFilter/Bash/floor.ts"
  - "scripts/bench/ab/subagent-audit-ab.ts"
---

Four rounds of A/B on 2026-09-24/25 (Opus 5.5, `scripts/bench/ab/session-cache-ab.ts`). One request is one model
response, and calls in one response already share it, so only merging *sequential* turns saves anything.

| Lever | State | What decided it |
|---|---|---|
| read-only path globs (`CLAUDIN_READONLY_GLOBS`) | on, #249 | classifier requests 20 → 11 ([[readonly-path-globs-default-on]]) |
| `then` on Patch/Edit (`CLAUDIN_EDIT_THEN`) | on, #250 | calls −14%: +5% over Claude Code, from +23% ([[edit-then-and-cap-keep-paths-default-on]]) |
| path lines spared by the Bash cap (`CLAUDIN_CAP_KEEP_PATHS`) | on, #250 | late reads of a hidden file 0/8, against 5/8 and 6/8 |
| response chains (`CLAUDIN_RESPONSE_CHAINS`) | parked | no effect: the model barely changed |
| one Patch per change (`CLAUDIN_ONE_PATCH_CHANGE`) | parked | calls −13%, cost +5–12%: a missed hunk re-sent the whole patch |
| one-call commit (`CLAUDIN_ONE_CALL_COMMIT`) | parked, no | 20.1 calls against 17.3 at N=10 |
| globs in Read (`CLAUDIN_READ_GLOBS`) | parked | used 5/5, but the model listed the tree first |
| Grep bodies (`CLAUDIN_GREP_BODIES`) | parked | never engaged: the model searches in `content` mode |
| sub-agent batching (`CLAUDIN_SUBAGENT_BATCHING`) | parked | 13 calls against 16, short of its gate at N=5 |

**Why:** prompt text moved no call count in any round. What worked gave a tool the model already calls something more to
do in the same call ([[tool-result-nudges-benched-zero-adoption]]).

**How to apply:**
- To resume a parked lever, meet its condition first (the notes in `steeringToggles.ts` and `readGlobs.ts` say the same):
  - one Patch: a hunk miss that can be fixed without re-sending the patch. That holds since 2026-09-29
    ([[patch-applies-what-matches]]), so what is missing is the rerun;
  - chains: a capability rather than a sentence;
  - sub-agent batching: N=10 on the call-chain fixture (`subagentAuditFixture.ts`);
  - Read globs: a first call that can be the glob Read, with the file list already in context;
  - Grep bodies: `bodies` answering `content` mode.
- Judge an N=5 arm by its mechanism, never by its total calls: two arms of one build differed by 3.2 calls, and on the
  sub-agent bench by $0.258 against $0.381.
- A base arm has the three levers on. Pass `=0` to measure an old verdict.
- The session bench makes no sub-agent call, while sub-agents made 45% to 60% of the real ones
  (`scripts/bench/tokens/request-census.ts`).
- The runs, the tables and the harness facts the trace found are in [[request-count-levers-history]].
