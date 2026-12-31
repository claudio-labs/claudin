---
name: claude-code-2.1.352-tool-diff
description: "Claude Code 2.1.352 vs 2.1.332 and Claudin (2026-12-17): prompt same, 9 tools changed, 3 texts ported"
type: project
---

**Why:** captured 2026-12-17 with `extract-claude-code-prompt.ts` (stub, zero cost) on CC 2.1.352,
CC 2.1.332 (npm-packed) and Claudin main@996d37b3, Opus 5.5. Each capture before it is a memory of
its own: [[claude-code-2.1.332-tool-diff]], [[claude-code-2.1.321-tool-diff]] and
[[claude-code-2.1.316-tool-prompt-diff]].

**How to apply:** start the next port from this list, re-capturing first. 2.1.352 ships Bun
bytecode (7 `// @bun` chunks, all Bun runtime, no CC source; 2.1.332 had 3,674 JS chunks), so the
string-literal diff in [[claude-code-2.1.284-wire-diff]] no longer works, and a shingle diff over
the string pool is mostly seam noise. Read CC's public `CHANGELOG.md` for the version range instead.

**Unchanged:** the flagless system prompt (7,726 chars). The 2.1.332 items Claudin ported still hold.

**Ported** on `feat/agy-1-6-0-and-cc-2-1-352-parity`, text only (the user picked these three):
- Agent `model`: "Name a costlier model than your own only when the user, or instructions such
  as AGENTS.md/CLAUDE.md or a skill, ask for that model" (CC 2.1.339). CC names CLAUDE.md only.
  Claudin loads both files, so `model` and `effort` both name the pair, like
  `src/agent/prompts/sections/subagent.ts`; `effort` had said AGENTS.md alone since the 2.1.321 port.
- ExitWorktree (text and `action` schema): "the result says if the branch could not be deleted".
  `describeRemoval` (`exitGuards.ts`) already said so.
- ExitPlanMode drops "(in earlier phases)".
- A re-capture of the branch build differed from main's in those four descriptions only.

**Not ported, with Claudin's state:**
- EnterPlanMode rewritten restrained: plan only on real ambiguity, "when in doubt, start work"
  (CHANGELOG 2.1.345). Claudin keeps the proactive 2.1.332 text. It is a behavior lever: A/B with a
  placebo arm before flipping.
- AskUserQuestion: option `preview` removed, text and schema (2.1.339). Claudin still has it.
- Read pages by 25,000 tokens, not 2000 lines. Claudin's 2000 lines + outline is its own design.
- Bash: long `sleep` runs instead of being blocked (2.1.349); "aliases and functions from the
  user's profile are loaded". Claudin steers waits to WaitFor.
- Small: ScheduleWakeup `prompt` shortened; Workflow example verifies once per reviewer;
  ReportFindings `branch` (for `/code-review --stack`).
- First-turn messages: deferred `McpTaskCheck` (MCP tasks, still out of scope); code-review hides
  nits and pre-existing bugs below max on Opus 5.5/Fable (2.1.348/2.1.352) and adds `--stack`;
  update-config covers auto-mode questions. Startup adds 2 Haiku side requests.

**Off the stub wire (CHANGELOG or binary strings), not in Claudin:** auto mode tells Claude to
stop only the programs it started (2.1.341); new Stop reminders (the Stop covers skipped calls,
a message queued before the Stop does not answer it, offer once instead of resuming). MEMORY.md
stopped being presented as instructions in 2.1.348; Claudin already frames the indexes as
background context (`src/memory/instructions/claudemd.ts`).
