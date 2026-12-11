---
name: loadagentsdir-cover-failedfiles-order-flake
description: loadAgentsDir.cover failedFiles order flakes under full bun test (12-08, 12-09); expected sorted, received not
type: project
paths:
  - "src/tools/AgentTool/loadAgentsDir.cover.test.ts"
---

**Symptom:** `getAgentDefinitionsWithOverrides over real .claudin/agents fixtures > loads project agents,
reports malformed named files…` failed with `res.failedFiles` holding the same two entries in the other
order (`num-name.md` before `no-desc.md`).

**Where:** the `toEqual([...])` on `failedFiles` in `src/tools/AgentTool/loadAgentsDir.cover.test.ts`
(~line 595), which assumes the order the agent files are discovered in.

**Repro:** not on demand. Seen in 1 of 3 full `bun test` runs on 2026-12-08 (branch
`feat/foreign-harness-choice`, which touches nothing that file loads); the file passed 3/3 alone and
together with `src/tools/AgentTool`, `src/platform/foreignConfig` and `src/skills`.

Seen again 2026-12-09 in a local full run on `fix/use-input-stale-handler` (#397), same swapped order;
the file passed alone. The assertion sorts the EXPECTED array by path (`localeCompare`) but compares it
with `res.failedFiles` unsorted, so any change in discovery/completion order turns it red.

**Status:** open, 2026-12-09. Not in CI so far.

**Why not fixed:** out of scope of the branch that saw it. When it shows up again, re-run the file alone
before calling it a regression; the robust fix is to compare `failedFiles` order-insensitively.
