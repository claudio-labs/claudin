---
name: prompts-v2-2026-09
description: "Prompts v2: Claude models get Claude Code's lean shape, every feature kept; other families the old text"
type: project
scope: agent/prompts
impact: functional
verified: 2027-01-01
---

**Decision:** the Anthropic family gets the v2 text, Claude Code 2.1.280's lean shape with every Claudin capability kept,
since 2026-09-24. Every other family still gets the text from before it. `isV2PromptFamily`
(`src/agent/prompts/toolPromptTier.ts`) is the one rule, and Claude on Foundry counts as Anthropic. The four killswitches
it shipped with went on 2026-09-29 (#271), with the first request byte-identical before and after.

**Why:** the user asked for tokens and cost near Claude Code *and keep every claudin feature* (2026-09-24). The first
request went from 27.2k to 19.9k tokens (Claude Code: 20.2k). The cost gate agreed before the run had failed, and the user
shipped it all the same, because the text is smaller and loses no capability.

**What changes for a teammate:**
- A prompt edit keeps `src/agent/prompts/promptFeatureCoverage.test.ts` green: it holds every capability marker and the four
  format rules of apply_patch. `systemPrompt.nonAnthropic.txt` pins what the other families get, and
  `_setToolPromptFamilyForTesting` renders a tool for one of them.
- That test protects no other rule or wording. Run the tool's own rule tests against any compact text before shipping it.
- Prompt size is no cost lever at a normal session length: $0.03 to $0.04 a session, under the placebo's noise. It did not
  move thinking either. That gap was effort ([[opus-5-5-default-effort-medium]]) and the shape of Patch
  ([[thinking-gap-is-patch-shape-2026-10-21]]).
- Skill listing lines are cut at 140 characters for this family. At 100 most of them lost when to use the skill.
- Size a prose trim at 3.3 characters per token, not the 2.8 of schemas ([[request-prefix-size-2026-09-23]]).

**Rejected:**
- A compact apply_patch description: 6 malformed patches in 5 sessions, 0 in the 10 on the full text.
- A compact git protocol: it dropped rules that `BashTool/prompt.test.ts` pins, such as "if unclear, ask first".
- Moving the other families to the v2 text: unmeasured outside Opus 5.5, and a decision of its own.

**Evidence:** the A/B, its table and what was tried are in [[prompts-v2-history]]. The prompt the text came from is in
`docs/tech/prompts/claude-code-2.1.280-reference.md`. Anti-narration left every prompt in the same branch
([[anti-narration-never-benched-on-claude-5]]).
