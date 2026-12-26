---
name: foreign-harness-choice
description: "One `harness` per project: startup picker, /harness, its file leads AGENTS.md, /import global-only"
type: project
scope: platform/foreignConfig, platform/import, memory/instructions, skills, commands/harness
impact: structural
verified: 2026-12-25
---

**Decision:** Branch `feat/foreign-harness-choice` (2026-12-08), the follow-up to
[[foreign-agent-config-read-in-place]] (#392). Reading EVERY agent's project config by default
filled the context of repos set up for several agents with rules and skills that say the same
thing several times.

**Decided with the user (plan `zany-stirring-bubble`):**
- **A scalar `harness` replaced the `foreignAgents` array** before it shipped (no tag held #392):
  an agent id, `all` or `none`. The array was UNIONED across settings layers, so a local file
  could never narrow it; a scalar follows normal precedence. `.catch(undefined)`: a typo reads
  as unset instead of dropping the whole settings file.
- **Asked at interactive startup** (after trust, every provider, never headless) when 2+ agents
  have config from the cwd up to the git root and nothing chose one. Saved to
  `.claudin/settings.local.json` (personal). Esc = decide later, asked again next session.
- **The chosen agent's instruction file leads AGENTS.md** (`{leading, trailing}` in
  `projectInstructions.ts`); unset/`all`/`none` keep the #392 order.
- **`.agents/skills` is vendor-neutral** (`NEUTRAL_ORIGIN`), read whatever the harness.
- **`/harness`** changes it live through `applySettingsChange` → `foreignConfig/refresh.ts`;
  `/init` asks the same question before Phase 1 (the model writes the value).
- **`/import` copies only user (global) config.** Project config is `/harness` + `/init`.
  Other agents' project MCP servers and settings are neither copied nor read (accepted gap;
  reading them for the chosen harness would be a separate feature).

**Why:** the user's words — "em um cenário de múltiplos harnesses o contexto vai ficar enorme".

**What changes for a teammate:** what an agent contributes is listed once, in `foreignConfig/harnesses.ts`
(`findProjectConfig`, over `getProjectLevelsUpToHome`): the picker, `/harness` and `/init`'s
report all read it, so a new surface goes there and into the adapter, not into a third walk. A
3-agent review found 6 bugs after a green suite (unreadable folder crashed startup, typo dropped
the settings file, no question from a subfolder, nested skills survived a switch, concurrent
`rewatch()` leaked a watcher, `/harness` misreported under `--settings`); all fixed, with probes
in `scripts/migrations/probes/harnessChoice.json`. Still open: the picker's token estimate omits
the per-file wrapper text; the settings watcher only watches dirs that held a settings file at
startup, so an external edit of a NEW `settings.local.json` applies next session (`/harness`
always applies at once); Kimi has no project surface, so `/harness kimi` reads like `none`.

**Rejected:** none recorded.

**Evidence:** none recorded.
