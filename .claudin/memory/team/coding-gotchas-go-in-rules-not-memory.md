---
name: coding-gotchas-go-in-rules-not-memory
description: Durable coding gotchas go in path-scoped .claudin/rules/, not in team memory
type: feedback
---

In this repo, a durable **coding gotcha or invariant** belongs in a
`.claudin/rules/*.md` file (auto-loaded when an edited file matches the rule's
`paths`), NOT as a team memory. Team `memory/team/` is reserved for project state,
decisions, and external references that are not coding rules. Current rules
(2026-12-30): `ink-tui.md` (forked Ink renderer), `cache.md` (the prompt cache) with
six companions that load on their own paths (`cache-loop`, `cache-relief`,
`cache-sessions`, `cache-subagents`, `cache-read-gate`, `cache-claude-shim`),
`testing.md` (mock leaks, known full-suite flakes, typecheck baseline,
break-and-restore) with six more (`testing-ink`, `-mcp`, `-providers`, `-scripts`,
`-toolchains`, `-types`), `build-system.md` + `typescript-patterns.md`
(feature()/`--compile` constraints), `code-design.md` (seams, read before write),
`search-strategy.md` (module map), and `git-conventions.md`, the one rule with no
`paths`, so always-on. `agent-safety.md` was deleted on 2026-09-24
([[dogfood-without-repo-steering]]). Repeatable procedures go in a skill (e.g.
`/add-provider-preset`), not a memory.

**Why:** On 2026-07-17 the user directed a consolidation of ~28 team+private
memories into these rules/skills. Rules reach the point of use with far less
always-on context than an unbounded team-memory index, and path-scoping means the
gotcha only loads when you edit the relevant subsystem. A rule with no `paths`
frontmatter is always-on — keep that to repo facts such as the commit-title
format, never to steering how Claudin behaves ([[dogfood-without-repo-steering]]).

**How to apply:** When you learn a durable coding gotcha (renderer internals, cache
invariants, test-mock hazards, worktree/sub-agent safety, build/compile
constraints), add or extend the matching rule in `.claudin/rules/` rather than
writing a team memory. Keep team memory for state/decisions/references. When
consolidating, on close read keep "shipped X" memories that carry an opt-out env
var or an open follow-up (not purely derivable), and surface that rather than
deleting as "derivable".

**`name:` is the filename slug (since 2026-12-10).** On 2026-08-07 the user chose
to keep the prose titles most files carried (`name: Node engine floor raised to
22.12.0`), since the `[[…]]` links resolve against the FILENAME and every link
pointed at an existing file. On 2026-12-10 they reversed it: every memory was
brought to the current format (on the docs/memory-format branch), and `name:` now
equals the filename without `.md`, as the memory template asks. The prose title's
job moved to `description:`, which is the index line. Links are unaffected —
`memoryLinks.ts` resolves `[[x]]` by filename and by `name:` alike.
