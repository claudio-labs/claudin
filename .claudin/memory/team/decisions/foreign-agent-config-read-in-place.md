---
name: foreign-agent-config-read-in-place
description: Since 2026-12-07 Claudin reads other agents' PROJECT config in place (rules, skills, commands, agents, instruction files, .claude hooks) over the /import adapters; foreignAgents setting, AGENTS.md prevails, links/copies load once, global scope stays /import-only
type: project
scope: architecture
impact: structural
---

Branch `feat/foreign-agent-config-in-place` (2026-12-07). A repo laid out for Claude Code,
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
- **Ours shadows theirs at the same level** (name for skills/commands/agents, relative path for
  rules); **a link loads its original once** (the entry at the realpath wins and its origin
  decides variable translation); **a foreign copy with the same bytes loads once**. Our own
  entries are never compared with each other, so a `.claudin`-only project is unchanged.
- **`CLAUDE_*` only for Claude Code files**: `${CLAUDE_SKILL_DIR}`/`${CLAUDE_SESSION_ID}` are
  rewritten to ours; `.claude/settings*.json` hooks run with `CLAUDE_PROJECT_DIR` too.
  `claudeVars.ts` is envNaming's one exemption (bucket E) — never spell those names elsewhere.
- **Cursor "Agent Requested" / "Manual" rules are skills** (model-invocable / user-only), in
  place and in `/import`, instead of being refused.
- **opencode `instructions`: only entries inside the project**; URLs, `~/` and outside paths are
  reported by `/init`, never read or fetched.
- **`/import` skips what is read in place** for enabled agents and says so in the tree.
- **`/init` appends a discovery block** (`report.ts`): what loads, what is off, links/copies,
  what only `/import` can copy.

**Why:** the user's goal is "Claudin understands the skills and rules of other harnesses", not a
one-shot migration; a copy goes stale and doubles what a multi-agent repo has to maintain.

**How to apply:** a new surface or agent goes into its adapter's `project` field, not into a
loader. Shipped with it: the symlinked-memory-file double load fix (`processing.ts`, red test
first). Pinned, not fixed: file-level symlinks among *our own* agents/commands still load twice
(`markdownConfigLoader` dedups by `lstat`), and the skill watcher only watches the cwd's dirs.
