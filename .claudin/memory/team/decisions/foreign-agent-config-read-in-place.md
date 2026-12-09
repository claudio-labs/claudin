---
name: foreign-agent-config-read-in-place
description: Since 2026-12-07 Claudin reads other agents' PROJECT config in place (rules, skills, commands, agents, instruction files, .claude hooks) over the /import adapters; foreignAgents setting, AGENTS.md prevails, links/copies load once, global scope stays /import-only
type: project
scope: platform/foreignConfig, platform/import, memory/instructions, skills, lifecycleHooks
impact: structural
---

Branch `feat/foreign-agent-config-in-place` (2026-12-07), merged as #392 on 2026-12-08. A repo laid out for Claude Code,
openclaude, opencode, Codex, Gemini, Qwen, Kimi or Cursor now works without copying anything:
`src/platform/foreignConfig/` reads it on every load, built on the `/import` adapters.

**Decided with the user (plan `fluttering-swimming-key`):**
- **All 8 `/import` agents, project scope only.** `~/.claude`, `~/.config/opencode` etc. stay
  `/import` + the startup migration.
- **Two lanes per adapter** (`ProjectSurfaces` in `src/platform/import/types.ts`): `verbatim`
  dirs already in our format go through the normal loaders (so nesting, `paths:`, links, watch,
  `--add-dir`, nested discovery all work); `translated` reuses the `/import` translators in memory
  (Cursor `.mdc`, opencode/Qwen agents and commands, Gemini TOML commands). A new agent is one
  adapter row and serves both `/import` and the in-place read.
- **Root instruction file: one per directory, AGENTS.md prevails** — then CLAUDE.md,
  `.claude/CLAUDE.md`, GEMINI.md (or `context.fileName`), QWEN.md (`projectInstructions.ts`).
- **On by default**; `foreignAgents: [...]` in settings.json picks agents, `[]` turns it off.
  Superseded before release by the scalar `harness` setting ([[foreign-harness-choice]]).
- **Ours shadows theirs at the same level** (name for skills/commands/agents, relative path for
  rules); **a link loads its original once** (the entry at the realpath wins and its origin
  decides variable translation); **a foreign copy with the same bytes loads once**. Our own
  entries are never compared with each other, so a `.claudin`-only project is unchanged.
- **`CLAUDE_*` only for Claude Code files**: `${CLAUDE_SKILL_DIR}`/`${CLAUDE_SESSION_ID}` are
  rewritten to ours; `.claude/settings*.json` hooks run with `CLAUDE_PROJECT_DIR` too.
  `claudeVars.ts` is envNaming's one exemption (bucket E).
- **Cursor "Agent Requested" / "Manual" rules are skills** (model-invocable / user-only), in
  place and in `/import`, instead of being refused.
- **opencode `instructions`: only entries inside the project**; URLs, `~/` and outside paths are
  reported by `/init`, never read or fetched.
- **`/import` skips what is read in place** for enabled agents and says so in the tree.
- **`/init` appends a discovery block** (`report.ts`): what loads, what is off, links/copies,
  what only `/import` can copy.
- **The home directory is no project**: `~/.claude/` there is Claude Code's user config, so
  nothing is read in place at `$HOME` or above (`isProjectDir`).
- **A repo cannot point outside itself**: Gemini's `context.fileName` counts only as a bare file
  name; opencode entries must resolve inside the project; opencode globs are anchored at their
  directory.
- **Hooks run with the folder's trust, like ours**; the trust dialog names every settings file
  whose hooks will run, `.claudin` and `.claude` alike.
- **A symlinked instruction file keeps the path it was found by** (so `/memory` edits the link);
  its content still loads once.

**Why:** the user's goal is "Claudin understands the skills and rules of other harnesses", not a
one-shot migration; a copy goes stale and doubles what a multi-agent repo has to maintain.

**How to apply:** a new surface or agent goes into its adapter's `project` field
(`verbatim`, `translated`, `instructionFile`, `listedInstructions`, `claudeCode`, `watch`), not
into a loader. A 3-agent review round found 6 bugs and 3 design gaps after a green suite; all
fixed on the branch with red tests first. What it left open is in
[[foreign-config-latent-bugs-pinned-2026-12-07]].
