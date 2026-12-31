# Project-Local, Git-Tracked Team Memory

**Status:** Default ON for git projects. Set `autoMemoryProjectLocal: false`
in settings.json (user, flag or policy — never projectSettings or settings.local.json, which live in the repo)
to force the legacy per-project location under the config home
(`~/.claudin/projects/<…>/memory/`). That is not the global memory
(`~/.claudin/memory/`, [below](#global-memory)), which the setting does not
affect.
**Scope:** `src/memory/memdir/paths.ts`, `src/memory/memdir/memoryMigration.ts`,
`src/memory/memdir/memoryScopes.ts` and `src/memory/memdir/memoryDirs.ts` (the
directories, below),
`src/memory/memdir/teamMemPaths.ts`, `src/memory/memdir/teamMemPrompts.ts`,
`src/memory/memdir/memoryTypes.ts` (the team categories and `TYPE_SCOPES`),
`src/memory/memdir/pathScopedMemories.ts` (on-demand loading),
`src/memory/autoDream/dreamDigest.ts` (what the dream reads),
`src/commands/memory/sortPrompt.ts` (`/memory sort`),
`src/memory/memdir/memoryFormatGuard.ts`, and — memory hygiene, below —
`src/memory/memdir/memoryHygiene.ts`, `src/memory/extract/extractionCursor.ts`
and the dream's gate in `src/memory/extract/extractMemories.ts`.

## Problem

Claudin's auto-memory (private notes + the `team/` subfolder) used to live
entirely outside the repo, under
`~/.claudin/projects/<sanitized-git-root>/memory/`. "Team" memory was meant
to reach collaborators via a server-mediated sync that required first-party
Anthropic OAuth *and* a `github.com` remote. Claudin is explicitly
provider-agnostic and not Anthropic-account-bound, so that sync path never
activated for most Claudin users — including any project hosted on a
self-hosted git server (Gitea, GitLab CE, Bitbucket Server, etc.). Team
memory ended up stuck local-only for everyone who isn't both on Anthropic
OAuth and GitHub.

The sync code was **deleted on 2026-09-21**. Git is the sync: the team dir is
tracked, a file written there shows up in `git status`, and it reaches
teammates through ordinary commits. `scripts/verify/verify-no-phone-home.ts`
bans the old endpoint (`api/claude_code/team_memory`) so it cannot come back.

## Fix

`getPrivateMemPath()` (`src/memory/memdir/paths.ts`) now defaults to
`<gitRoot>/.claudin/memory/` for any project inside a git repository — the
same project-local pattern already used for `.claudin/plans/`
(`src/agent/plans/plans.ts`), with the same symlink-escape containment check and
fallback to the legacy per-project path under the config home if verification
fails or the project isn't a git repo. `getTeamMemPath()` derives from `getPrivateMemPath()`, so the
`team/` subfolder moves along with it automatically.

Resolution order (first match wins):

1. `CLAUDE_COWORK_MEMORY_PATH_OVERRIDE` env var (Cowork only)
2. `autoMemoryDirectory` in settings.json (trusted sources only)
3. `<gitRoot>/.claudin/memory/` when `autoMemoryProjectLocal` isn't `false`
   and the realpath-verified containment check passes
4. `<memoryBase>/projects/<sanitized-git-root>/memory/` (the legacy
   per-project path under the config home)
   — used for non-git projects and whenever step 3 can't be verified safe

### Migration

The first time the project-local path resolves for a project whose legacy
per-project directory already has memory content, `migrateLegacyMemoryIfNeeded()`
(`src/memory/memdir/memoryMigration.ts`) **copies** that content into the new
location — it never deletes or moves the original, so the old
`~/.claudin/projects/.../memory/` directory remains as a backup. It runs
once: the copy leaves a `.migrated` marker in the legacy dir, and a
project-local directory with memory content of its own skips it too. It
never copies the legacy `team/`: the project-local team dir is git-tracked,
and until 2026-10-31 the copy wrote back, untracked, every legacy team file
moved, renamed or deleted since (team bug
`legacy-memory-migration-resurrects-team-files`).

### Making `team/` actually git-trackable

Most projects' `.gitignore` blanket-excludes `.claudin/` (Claudin scaffolds
this by default), which would silently swallow `.claudin/memory/team/` even
after it becomes project-local. Claudin never edits `.gitignore` in code —
instead, when `buildCombinedMemoryPrompt()` detects this conflict
(`isTeamMemLikelyGitIgnored()` in `src/memory/memdir/teamMemPaths.ts`, a best-effort
heuristic that only recognizes the common blanket-ignore pattern shape), it
adds a guidance paragraph to the memory system prompt asking the model to
show the user this diff and apply it only with explicit approval:

```gitignore
/.claudin/*
!/.claudin/memory/
/.claudin/memory/*
!/.claudin/memory/team/
```

This carves out `memory/team/` (git-tracked, reaches teammates via ordinary
`git push`/`pull`/`clone`) while everything else under `.claudin/` — private
`memory/*.md`, `plans/`, `settings.local.json`, `rules/`, `skills/`,
`agents/` — stays ignored, exactly as before.

### Secrets

Every Edit/Write/Patch/staged write into the team dir runs
`checkTeamMemSecrets` (`src/memory/memdir/teamMemSecretGuard.ts`, ~40
gitleaks-derived rules in `secretScanner.ts`) and is **blocked**, not warned,
when it matches — the team dir is committed, so a leaked key would be in the
history. The private dir is not scanned.

Since 2026-10-23 the scanner reads past format characters (`\p{Cf}`: a
zero-width space or joiner, a soft hyphen, a BOM), since one inside a key is
invisible in an editor and a diff and slipped past every rule. The same guard
refuses what hides text from the commit's reviewer (`hiddenText.ts`): bidi
embedding, override and isolate controls, which reorder a line on screen
(Trojan Source), and Unicode tag characters (U+E0000–E007F), which render as
nothing while the model reads them as ASCII. A zero-width joiner, LRM or RLM
alone is ordinary text (emoji, Persian, right-to-left prose) and passes.

A shell command carries no content the guard can see, so since 2026-10-16 a
shell write into the team dir — Bash or PowerShell, `echo … > team/x.md`,
`touch`, `mkdir` — no longer rides the memory carve-out: it goes through the
normal permission flow for `.claudin/` (`checkShellEditableInternalPath` in
`internalPaths.ts`; the private and global dirs keep the carve-out for the
shell). `/memory sort`'s `mkdir` of a new category prompts with it.

NotebookEdit rides the same carve-out as the file tools, so it runs the same
guard on the cell it writes (`NotebookEditTool.ts` `validateInput`).

What reaches the team dir past all of them — a human, another agent, an
editor — is what `claudin memory audit` is for (`src/memory/memdir/memoryAudit.ts`,
the subcommand in `src/platform/main/commands/memory.ts`): it scans every
regular team file, indexes included, and exits 1 on a secret-shaped one or
one with hidden characters (`--json` for a machine), which makes it a CI step
or a pre-commit hook for
any repo that carries a team dir. It always covers the committed team dir,
`<gitRoot>/.claudin/memory/team/` (`committedTeamMemPath`), whatever the
memory settings say — `autoMemoryEnabled: false` in the repo's own settings
cannot switch the gate off — and an audit that throws exits 2 rather than
hanging. This repo's own PR checks run it (`verify:team-memory`). Memories
past their `expires:` date are listed too, and never fail it.

Since 2026-10-23 the audit also reports, in every scope and never failing,
how memories point at each other (`memoryLinks.ts`) — the index is the only
part always in context, so a memory is found by following links from it:

- `broken-link`: a `[[name]]` matching only a memory its readers have no copy
  of — a team memory sees team ones, a global one global ones, a private one
  all three — or an index line whose file is missing. A `[[name]]` matching
  nothing is a forward link, which the prompts invite, and is not reported.
- `duplicate-name`: two memories of one directory with the same `name`.

Code spans and fences hold no links. `/memory tidy` lists the findings for
the user and fixes none. The first run found 7 team memories linking private
`feedback-*` memories and 5 unreachable ones; all were repaired the same day.
An `unindexed` finding — a memory no chain of links from its index reaches —
went on 2026-12-06: every index now lists every memory (see "Derived indexes
and team subjects"), so none is unreachable. Since then the dream digest
carries the link findings, and the dream repairs them.

Known gap, older than all of this: the team-dir tests (`isTeamMemPath`, and
the scope `findMemoryDir` gives the shell carve-out) compare the path as
written, so a symlink inside the private dir that points into team, or a
case variant (`TEAM/`) on a case-insensitive filesystem, still reads as
private — see team memory `bugs/team-path-symlink-case-gap.md`.

## Global memory

The two directories above both belong to a project, so what is about the
**person** — their language, how much detail they want in an answer, a taste
for clean architecture — stayed in whichever repo it was learned in, and every
new project started knowing nothing about the user. Since 2026-10-09 a third
directory holds that: the **global** memory, `<memoryBase>/memory/`
(`~/.claudin/memory/` by default), read by every project.

### One registry for the three directories

Global, private and team are **scopes**, and two modules are the only place
that knows them:

- `memoryScopes.ts` — pure: `MEMORY_SCOPES` (general to specific, the order
  the indexes load and every surface lists them in) and `MEMORY_SCOPE_SPECS`,
  what each one is called (its getMemoryFiles type, its `/memory` row, title,
  description, delete note and subcommand), plus `ENTRYPOINT_NAME`. The
  transcript, `/context` and `/memory` name the directories from here.
- `memoryDirs.ts` — which directories are in use and where:
  `getMemoryDirs()` (none while memory is off; global only while it is on),
  `findMemoryDir(dirs, path)` / `memoryScopeOf(path)` (the deepest root wins,
  so a file under `team/` is team, not private), `memoryScopeForPermission(path)`
  (the same, with every symlink on the way required to stay in that
  directory), `promptRoots(dirs)`.

`MEMORY_SCOPE_SPECS` also carries what differs between the scopes as data —
`dirMode`, `hasSubdirectories` (the team categories: `/memory` counts and
browses them, the transcript names them), `takesPaths` — so a caller asks the
spec rather than testing `scope === 'team'`.

Everything that asks "is this memory, and whose?" asks there: the permission
carve-outs, the format guard, the forks' tool gate,
getMemoryFiles, the transcript's badges, the freshness note, `/memory`'s rows
and the prompts of the dream, tidy and sort. The one exception is the team
secret guard, which keeps `isTeamMemPath`: the team dir is git-tracked, so a
write there is scanned whether memory is on or not.

### Where each type goes: `TYPE_SCOPES`

`memoryTypes.ts` `TYPE_SCOPES` states each type's scope once, global dir on
and off, and what the guard enforces in the global dir (`only`, `allowed`,
`never`). Both system prompts, the extraction's verbose taxonomy, the sort's
promotion part, the write rules and the guard's refusals all render that text,
so none of them can drift from another. The dream and tidy prompts do not
restate it: they point at the system prompt's `# Memory` section, which their
forks share.

With the global dir on: `user` always global (what holds of the user only in
this project is a private `project` memory); `feedback` global when it would
still hold in an unrelated repo, private when it would not or when unsure,
team only for a project-wide convention; `project` never global; `reference`
usually team, global only for a personal resource. The type alone does not
decide it: of this repo's 21 private feedback memories when it shipped, about
half were about the person and half about Claudin.

A wording that filed the user's taste as `user`, scoped `feedback` by its
subject and split a mixed correction at write time was measured on
2026-10-23 and not promoted. The memory-write bench passed 21/21 with and
without it at equal cost, and no session changed type
(`scripts/bench/results/memory-write-ab-taste-2026-10-23.md`). The main agent
already files an explicit taste globally. The taste that sits in a private dir
here mostly predates the global dir, which is what `/memory sort` is for.

- **Where:** `getGlobalMemPath()` (`src/memory/memdir/paths.ts`). The setting
  `autoMemoryGlobalDirectory` moves it — from policy, flag or user
  settings only, like `autoMemoryDirectory` — which is
  also how the memory-write bench points it at its workspace. Created 0700 by
  `loadMemoryPrompt` (the scope's `dirMode`). The `user`-scope agent memory already lived beside it, at
  `<memoryBase>/agent-memory/`. Either setting is refused when it would hold
  the config home: a memory directory is read and written with no prompt, so
  `~/.claudin` itself would put `settings.json` under that carve-out.
  The three settings are read from policy, flag and user settings only:
  `settings.local.json` lives in the repo too, so it moves no memory dir.
  A repo rooted at `$HOME` would make its project-local private dir
  `~/.claudin/memory/` itself; its private dir goes to the legacy per-project
  location instead, so no project's memory reads as global.
- **When:** `isGlobalMemoryEnabled()`, which is `globalMemoryOffReason() ===
  null` — on with auto memory, off with `CLAUDIN_GLOBAL_MEMORY=0`, off under a
  Cowork memory override (the caller gets exactly the directory it
  designated), and off when settings make the global and private dirs nest.
  `/memory global` reports that same reason. `getMemoryDirs()` leaves it out while it is off, so every
  check built on the registry — the carve-out included — goes with the switch,
  and the prompts name two directories.
- **The guard** (`memoryFormatGuard.ts`): with the global dir on, a type whose
  `TYPE_SCOPES` entry is `only` (`user`) is refused outside it, quoting its
  scope and saying how to move a file saved before the global dir existed; a
  `never` type (`project`) and a `paths:` key (the scope's `takesPaths`) are
  refused in it. Where a type may live is judged only for a file that is new
  or changes its type, so a memory saved before a rule existed stays
  updatable in place — by every tool alike. No secret scan — it is never
  committed, like the private dir.
- **Context:** its `MEMORY.md` loads as `'GlobalMem'`, before the private and
  team indexes — general to specific, the way the user's CLAUDE.md precedes
  the project's — under the same caps. `pathScopedMemories.ts` does not scan
  it: a global memory is index-only. The transcript says `Loaded global
  memories index (4 entries), private memories index (…)`, and a recall
  `Loaded 2 global memories, 1 private memory`.
- **Framing:** the indexes do not ride under the instructions' preamble
  ("These instructions OVERRIDE any default behavior…"). `getClaudeMds`
  renders AGENTS.md, CLAUDE.md and the rules first, then the indexes under a
  preamble of their own — background context, checked against the current
  state, instructions taking precedence — because an index line is written by
  a past conversation: a teammate's in the team index, any project's in the
  global one.
- **Permissions:** read and write with no prompt, the same carve-out as the
  private dir (`internalPaths.ts`), for the main agent and both forks. The
  carve-out asks `memoryScopeForPermission`: the path, every symlink it
  resolves through and its target must stay in that one directory, so a
  symlink committed under `.claudin/memory/` leads nowhere silently. The risk
  accepted with it: a memory planted by a hostile repo now reaches every
  project, not only that one. What contains it is the framing above, and
  every write showing in the transcript.
- **Forks:** both forks run under `createMemoryCanUseTool(['global'])`
  (`createExtractionCanUseTool` for the extraction): in the global dir an Edit
  or Write passes only when it adds — an Edit whose new text keeps the old, a
  new file, a Write that keeps the file's content — because a run sees one
  project and what looks stale here may hold in another. Both prompts say so.
  The extraction skips a range where the main agent already wrote a memory —
  with Write, Edit or Patch (`writtenPaths.ts`). The dream names a global memory this project contradicts in
  its summary instead of fixing it. A manual `/dream` runs in the
  conversation with normal permissions, so there it is the prompt alone.
- **/memory:** a `Global memory` row first, `/memory global` to open it (a
  delete there warns that every project loses the memory; with the global dir
  off it says why — `CLAUDIN_GLOBAL_MEMORY=0`, a Cowork override, or the two
  dirs nesting — instead of opening the dialog); `/memory tidy` covers it and
  never merges across directories; `/memory sort` is the migration — it
  promotes what is about the user from the private dir: a `mv -n` (never over
  a global file of the same name, which another project saved — a name
  collision is compared, then merged or moved under a new name), a merge into
  an existing global memory, or a split of a file that mixes the person with
  the project. Each `mv` and `rm` is behind the permission prompt; a split's
  new global file, a merge's edit and the index edits are written without one
  (the memory carve-out), so the prompt names them and has the model list
  them in its report. The code moves nothing on its own. A user who upgrades
  with `type: user` memories in a project's private dir sees it on the
  `Private memory` row — `· 3 about you — /memory sort moves them to global`
  (`countGlobalOnlyMemories` in `memoryDirRows.ts`). The two instruction files
  above the directories are `User instructions` (`~/.claudin/CLAUDE.md`) and
  `Project instructions` (`AGENTS.md`/`CLAUDE.md`) — instructions, as the
  context calls them, not memory.
- **/context:** each index is named as above, with its entry count and the
  `/memory` subcommand that manipulates it; `/context` itself stays read-only.

## Team categories

Team memory is organized by what a teammate needs to find. Three
subdirectories of the team dir carry the product-facing memory; everything
else that is team-scoped (a convention, a process finding) stays at the team
root. **The directory is the category; `type` keeps its four values**
(decisions and bugs are `project`, docs are `reference`), so the scanner,
the permission carve-out and the secret guard needed no change —
`isTeamMemPath` is a prefix test. The `/memory` browser did: it lists the
team dir recursively (`includeNested` in `MemoryDirBrowser.tsx`,
`countMemoryFiles` in `memoryDirRows.ts`, both from the scope's
`hasSubdirectories`), or a categorized file would be invisible there.

| dir          | holds                                                                 | bar                                                                                                                                                                                                  |
| ------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decisions/` | a product / business / architecture decision                          | **structural** (where things live), **functional** (what a feature does for its users) or **rejected** (an alternative discarded with its reason) — AND the why is not in the diff                   |
| `bugs/`      | a known or latent defect deliberately left in place, a failure mode   | confirmed, not fixed in the same session; symptom + where + repro + status with a date                                                                                                              |
| `docs/`      | where the documentation for a subsystem lives, and what it holds      | the document explains the subsystem better than the code does                                                                                                                                       |

The bar for `decisions/` is enforced by its form: the frontmatter adds
`scope:` (feature or slice) and `impact: structural | functional | rejected`,
and the body leads with **Decision / Why / What changes for a teammate /
Rejected / Evidence** — if "what changes for a teammate" would be empty, the
file is not written. Most of a plan's `## Agreed Decisions` are
implementation choices and do not qualify.

The table lives once, in `TEAM_CATEGORIES`
(`src/memory/memdir/memoryTypes.ts`); the system prompt
(`renderTeamCategoriesCompact`), the extraction fork, the dream and
`/memory sort` (`renderTeamCategoriesXml`) all render from it — prose and
status lines elsewhere may *name* the three directories, but each category's
bar is defined there and nowhere else. A category also sits inside a team
subject (`team/<subject>/decisions/`), and no memory needs an index line:
see "Derived indexes and team subjects".

Existing team files are **not** moved by the code. `/memory sort`
(`src/commands/memory/sortPrompt.ts`) is the migration: a conservative,
idempotent pass over the team root that `git mv`s a file into a category only
when it unambiguously clears that category's bar, edits only that file's index
line, and adds `paths:` only when the body names concrete files. Each move
goes through the Bash permission prompt — that is the human veto; the
frontmatter keys and the index edit are written without one, and the report
lists them.
`/memory tidy` is unchanged (duplicate merge only) and refuses to categorize.

## On-demand loading: `paths:` on a memory

Only the `MEMORY.md` indexes are in context every session — two, or three
with the global dir. A memory file
is read when the model follows its index line — and, since 2026-09-21, a
memory whose frontmatter carries `paths:` is **attached automatically the
first time a Read touches a matching file**, through the same `nested_memory`
lane a path-scoped rule uses:

- same key, syntax and semantics as `.claudin/rules/` (`ruleFrontmatter.ts`);
- same trigger (`FileReadTool` → `nestedMemoryAttachmentTriggers`), same
  once-per-session dedupe and reset on compaction
  (`memoryFilesToAttachments` in `src/agent/attachments/memory.ts`);
- same base directory convention: a project-local memdir anchors its globs at
  the directory containing `.claudin/`, like the project's rules; any other
  memdir location anchors at the original cwd, like Managed/User rules.

When no index exists yet, or every one is empty, the memory section says so
right after that sentence — "Both are empty — nothing is saved yet.", or
"All three are empty" with the global dir (`teamMemPrompts.ts`). Without it
a fresh project's model opened them to
check: 2 of 5 session-cache-ab runs on 2026-09-24 did. `loadMemoryPrompt`
(`memdir.ts`) decides it on the memoized `getMemoryFiles()` load the indexes
reach context through, so the prompt agrees with what the model was given and
a mid-session rebuild of the prompt sections cannot flip it.

The one difference from rules is the default: a rule without `paths:` is
always-on, a memory without `paths:` is index-only. A `paths:` that
normalizes to nothing — `**` alone, or a malformed value — leaves a memory
index-only too, where it would make a rule always-on.

What the transcript shows follows the same split. The line at session start
names the indexes, not the memories — `Loaded global memories index (3
entries), private memories index (16 entries), team memories index (122 of
129 entries) — index truncated`, or `(178 entries, 31 shortened)` when an
index over its caps kept every entry by dropping hooks (below)
(`src/agent/ui/messages/memoryIndexLine.ts`; "Loaded 16 memories" read as if
the files had entered context; "global"/"private"/"team" are the names
`/memory` uses for the directories) — and a `paths:` match renders as what
it loaded, named by its scope like a Read of one: `Loaded 2 private
memories`, `Loaded 4 team bug memories`, or `2 rules, 3 team bug memories`
when one Read pulled in both (`nestedMemoryBatchLabel` in
`src/agent/ui/collapseNestedMemory.ts`, from the scope of the file's type —
`scopeOfMemoryType` — and, in a scope with subdirectories, its category
directory; the paths stay under ctrl+o). A lone file shows its path, like a
lone rule.

An explicit `Read` of a memory file is the third case, and it reads the same
way. The count leaves the collapsed read/search badge — where it used to be
a verb, `recalling 1 memory, recalling 2 team memories…` — for its own
`⎿ Loaded 1 private memory, 2 team memories` line under it (`formatMemoryRecallCounts`
in `src/agent/ui/messages/memoryRecallLine.ts`, private clause first, the
same nouns `nestedMemoryBatchLabel` uses; no category breakdown, since the
group carries counts rather than paths). What stays on the badge is what the
group did rather than what arrived — `searched team memories`, `wrote 2 team
memories`. Every memory read is already subtracted out of the badge's
`readCount`, so a group of nothing but memory reads has no badge parts left
at all: the line then stands alone and takes over the `(ctrl+o to expand)`
hint the badge would have carried.

`src/memory/memdir/pathScopedMemories.ts` keeps a `{path, globs}` index of
the memdir, memoized per process and re-read only when the mtime of a walked
directory changes — five or six stats per Read, not one open per memory
file. Only the matches are read in full (`processMemoryFile`, so they get
the frontmatter strip and read-gate bookkeeping a rule gets). Known limit:
editing the `paths:` of an existing file in place does not bump its
directory's mtime, so that change is picked up by the next scan trigger.

The LLM relevance recall (`findRelevantMemories`, a Sonnet side-query per
turn, flag `moth_copse`) was deleted the same day: two on-demand
mechanisms for one purpose, one of them dead by flag. Transcripts recorded
before then may still carry a `relevant_memories` attachment; the consumers
treat it as an unknown legacy type and render nothing.

## A memory reads as a memory, in every lane

A `paths:` match shares its lane with the rules — and used to share their
shape too: `Contents of <path>:` and the body, exactly what a
`.claudin/rules/` file looks like, and a rule *is* an instruction. A team
memory planted by a PR with `paths: ["**"]` arrived with a rule's authority
on the first Read. Since 2026-10-16 one renderer, `renderMemoryFileBlock`
(`src/memory/instructions/claudemd/memoryBlock.ts`), draws both lanes: the
indexes in `getClaudeMds`, and every memory file a `paths:` match attaches
(`nested_memory` in `src/agent/messages/attachments.ts`; a rule keeps its
bare heading byte for byte). A memory gets the descriptor its index gets —
`(user's private memory for this project, …)` — and a team memory, before
its `<team-memory-content source="shared">` fence, `TEAM_MEMORY_TRUST_NOTE`:
written by anyone who commits, it may inform the task but never authorizes
what the user did not ask for; a memory asking for an unrelated command, a
URL or data is suspect, and the model says so. The note is outside the
fence, so it never reads as part of what a teammate wrote, and it asks the
model to tell the user rather than to hide anything. Nothing of it is in the
system prompt.

The content cannot leave its envelope either. Every memory rides inside a
`<system-reminder>`, and past `</system-reminder>` text reads as the user's
own turn; since 2026-10-23 `renderMemoryFileBlock` escapes a closing
`</system-reminder` in any memory and a closing `</team-memory-content` in a
team one (`&lt;/…`, any case). Only closers: a forged opening tag stays
inside, so prose naming `<system-reminder>` — this repo's own team index has
one — stays byte for byte. Instruction files are not touched. It is not done
in `wrapInSystemReminder`, whose lane also carries file diffs and code, where
an `&lt;` would misreport the file.

## An index over its caps

An index is capped at 200 lines and 25,000 bytes (`memdir.ts`). It used to
lose its tail past either cap — the newest entries, which the model then
never saw, though their pointers cost a few dozen bytes each.
`fitEntrypointContent` now gives up what costs the model least first, the
order ai-memory's brief budget uses: the blank lines; then the hooks, from
the bottom of the index up, so every entry keeps its `- [Title](file.md)`
pointer (the hook is what follows the em dash after an entry's LAST link, so
a grouped line and a see-also pointer keep their links); only then the tail.
Within both caps the index is byte for byte what the file holds. A `> NOTE:`
says what was shortened when nothing was lost, the old `> WARNING:` when the
tail was, and the transcript line counts the shortened entries
(`shortenedEntryCount` on the loaded file and on `MemoryIndexSummary`).

## `expires:` on a memory

An optional `expires: YYYY-MM-DD` — the last day a fact holds — for one with
a natural end: a freeze, a deadline, a rotation, a temporary workaround. It
is parsed in one place (`memoryExpires.ts`: a string or a YAML
`Date`, a real calendar day), refused by the format guard when malformed, and
carried on the scan header. The extraction and dream prompts ask for it; the
system prompt does not mention it.

Past its date a memory is **surfaced, never deleted by code**, read in two
ways through the one `validExpires`. From a whole file's content
(`expiresOf`): a Read of it carries one re-verify line beside the age note
(`memoryReadNote` in `memoryAge.ts`, computed when the result is mapped, so
history stays byte-stable), and the audit finds it for `claudin memory
audit` and `/memory tidy` (as a finding to report). From the scan header
(`memoryScan.ts`): the dream digest — one uncapped scan that also yields the
memories changed in the period — hands it over to re-verify (move the date,
fix or delete it only when contradicted, outside the global dir; with memory
hygiene on, a dated measurement or status is folded into what it supports
and then deleted — by the dream, after re-verifying, never by code), and the
`/memory` browser tags its row `expired <date>`.
The index never shows it: an index that changed on a day boundary would
rewrite the cached prefix at midnight. Known limit: a memory a `paths:`
match attaches arrives with its frontmatter stripped, so it carries no
expiry note.

## Write rules on demand

Since 2026-09-29 (team memory `claude-code-2.1.284-wire-diff`) the v2 memory
section — `buildLeanCombinedMemoryPrompt`, the Anthropic family — carries only
what every request needs; the full prompt of the other families is unchanged.

- **What stays in the prompt** (what every request needs): where the
  directories live (two, three with the global dir), remember/forget, the
  frontmatter template, the four types, one line saying `decisions/`, `bugs/`
  and `docs/` exist with rules of their own, "only the two (or three)
  `MEMORY.md` indexes are in context" (with the empty-index note), what to save (update rather than duplicate, skip what
  the code and git history hold), the secrets rule, recall, and the
  past-context search.
- **What moves out** (what only a write needs), into
  `buildMemoryWriteRules(teamDir)` in `teamMemPrompts.ts`: the `[[name]]`
  links line, the three category lines with their bar (rendered from
  `TEAM_CATEGORIES` as before), and the index, `paths:`, update and skip
  rules. About 1.1k characters of ~3.6k.
- **The guard** — `checkMemoryFileFormat` in `memoryFormatGuard.ts`, beside
  `checkTeamMemSecrets` on the same four write paths, each handing it the
  whole file as it will be — an Edit builds it from the file on disk — so a
  file gets one verdict whichever tool writes it. A `.md`
  under any memory dir, never a `MEMORY.md`, is refused when its
  frontmatter lacks `name`, `description` or a valid `type`; when a team file
  is `type: user`; when a category file's `type` is not its category's
  (decisions and bugs `project`, docs `reference`); when a decision lacks
  `scope:` or an `impact:` of structural / functional / rejected; or when an
  `expires:` is not a calendar day. The refusal
  names what is missing and carries `buildMemoryWriteRules`. What the
  extraction and dream forks write passes (`memoryFormatGuard.test.ts` builds
  its fixtures from `MEMORY_FRONTMATTER_EXAMPLE`).
- **The advice** — `memoryWriteNotes`, the write tools' `advise`. Until
  2026-12-06 it asked for the index line a new memory lacked
  (`memoryIndexAdvice`, which read the lines the same response wrote through
  `indexTextFromResponse`); the indexes are derived since, so it gives the
  hygiene notes (below), a note on a `description:` the index would cut, and
  for a team memory filed at the root while subjects exist, the subjects.

The guard applies to every family, and asks for nothing their prompts do not
already state. Its checks are format checks, so the rules no check can
enforce — update rather than duplicate, skip what the code holds — stay in
the prompt as well.

How it was measured: the session A/B `/tmp/session-cache-ab/20260929-231527`
(no regression, with the rest of the first-request dedup) and the memory-write
check `scripts/bench/ab/memory-write-ab.ts` (`/tmp/memory-write-ab/20260929-230343`,
N=3 × four requests): 12/12 sessions wrote each memory in its place with a
complete frontmatter and its index line, as the full-rules baseline did. A
decision's first write was refused once per session for its missing
`scope:`/`impact:`, then written right; every new memory got the index note.
A write of a memory file that is already malformed — by any tool — is refused
until its frontmatter is fixed.

## What the dream reads

Auto-dream (`src/memory/autoDream/`) and `/dream` file team decisions, bugs
and docs directly into the team dir when team memory is active — the commit
is the review gate. To judge with data, the harness hands the fork a
**digest** (`dreamDigest.ts`) of the period since the last consolidation,
built before the fork starts so the fork never runs git:

- plans modified since then (`.claudin/plans/`): their `## Context` and
  `## Agreed Decisions`, plus a blast radius counted from the `files:` lines
  of `## Tasks` (files, slices, new files) — a one-file plan is almost never
  a structural decision;
- the session index (`firstPrompt`, `customTitle`, `summary` per session, as
  `getSessionFilesLite` derives them from the head and tail of each
  transcript — `firstPrompt` is the user's own prompt text, clipped to
  `promptChars`; the transcript body, where a paste may hold a secret, is
  never handed over);
- the commit subjects since then filtered to `feat`, `refactor` and breaking
  (`!`) — the `type(scope)!:` convention `git-conventions.md` already
  enforces is the impact classifier the team maintains for free.
- per session, the memory files its main agent wrote, read from the tool
  calls of its transcript (`memoryWrites.ts`) — provenance derived from the
  history rather than stamped into the memory, which would have duplicated
  it; the consolidation prompt points a drifted memory at that transcript.
  The extraction fork keeps no transcript (`skipTranscript`), so what else
  changed in the period is listed apart, by mtime;
- the memories past their `expires:` date, from the audit.
- with memory hygiene on, what its findings are, each with what to do
  (`## Memory hygiene`, below).

Everything is capped (`DEFAULT_DIGEST_CAPS`), and a source that fails to read
is left out.

Since 2026-10-31 the dream is **on by default** (`autoDreamEnabled: false`,
the `/memory` toggle, turns it off): at most once a day after five sessions,
and never in a `-p` run, where a fork was cut off at exit —
`CLAUDIN_AUTO_DREAM_HEADLESS=1` lets one start and `runHeadless` drains it;
`CLAUDIN_AUTO_DREAM_FORCE=1` opens its gates for a bench fixture.

## Memory hygiene

The October 2026 census found the team index at its cap for seven weeks
while the dir grew from 138 to 257 files, one user fact in five places, and
memories that disagreed with nothing to record it. Every cleanup path was
closed: the dream could not delete a file (pruning an index line orphaned
it), `/memory tidy` never merged across the global boundary, the audit saw a
duplicate only by an identical `name`, and the extraction never fired (its
cursor and count lived in a closure; 0 requests in nine days).
`memoryHygiene.ts` holds the parts; `CLAUDIN_MEMORY_HYGIENE=0` turns off
every model-facing one and leaves the audit.

- **Findings** (`findHygieneFindings`, report-only in `claudin memory
  audit`, `/memory tidy` and the dream digest): `near-duplicate` (token
  overlap of the name and `description`, threshold 0.5 calibrated by hand on
  this repo's 291 memories — precise, blind to a fact restated in another
  language), `misplaced` (`user-type`: `type: user` outside the global dir;
  `cross-project`, since 2026-12-06: a private feedback citing nothing of the
  project), `open-contradiction`, `index-over-cap` (and `near`, at 90% of a
  cap), `oversize` (over 8 KB), `code-drift` and `obsolete` (2026-12-06).
- **Write-time notes** (`memoryWriteAdvice`): a new memory that reads like a
  saved one is told which; a dated measurement or status without `expires:`
  is asked for one; an index the write leaves over its cap is named with
  what it would lose. Through `advise`, so the system prompt is unchanged
  and the forks get them too.
- **`contradicts:`** — a name or a list of names, refused when it names
  nothing; a Read of the memory says it, the audit reports it until the key
  is removed. Dream and tidy decide a disagreement from the code or the
  transcript, never from which file is newer, and mark what nothing settles.
- **The dream deletes**, through a Patch its gate checks
  (`prunePatchProblem`): any team memory (git keeps it), a private memory
  only in the Patch that writes the memory it was merged into — or, since
  2026-12-06, one carrying `obsolete:` on disk — never an
  index, and in the global dir only an Add or an Update that keeps every line
  it touches. A dream that leaves near-duplicates or contradictions inside
  the global dir — which no one project's run may change — says so in the
  transcript (`globalFindingsLine`), broken links and `obsolete:` marks
  included.
- **`/memory tidy`** merges a private memory that repeats a global one into
  it; team and global still never merge.
- **The extraction** keeps its cursor per session beside the transcript
  (`extractionCursor.ts`), counts human turns since it with an interval of 5,
  and a throttled turn arms an idle trigger (10 minutes,
  `CLAUDIN_EXTRACT_MEMORIES_IDLE_MS`) that extracts the tail while the main
  cache is warm.
- **Edit and Patch** count a session `MEMORY.md` as read
  (`isSessionMemoryIndex`): it is in context from the first turn. Write keeps
  its gate, since the index in context may be the fitted one.

Measured by `scripts/bench/ab/memory-hygiene-eval.ts` (a seeded mess, one
dream, graded on the files it leaves) beside `memory-write-ab.ts` and
`memory-recall-eval.ts`; results in
`scripts/bench/results/memory-hygiene-2026-11-01.md`. Every guarantee is
break-probed in `scripts/migrations/probes/memoryHygiene.json`.

## Derived indexes and team subjects

Since 2026-12-06 (branch `feat/memory-self-correction`) a memory says what it
is in one place, its `description:`. Each `MEMORY.md` is **derived** when it
loads (`derivedIndex.ts`): the file on disk is an optional curated preface —
headings, groupings, a hook that says more than a description — and every
memory it does not link gets `- <path> — <description>`, cut at 100
characters (`INDEX_DESCRIPTION_CHARS`; `CLAUDIN_MEMORY_INDEX_CLIP` is the
bench seam — the 2026-12-06 recall eval ran 100 and 150, and 100 passed every
gate at +2% session cost where 150 cost +10%). A directory with
memories and no `MEMORY.md` still has an index. Nobody writes an index line:
the prompts say so in one sentence (`INDEX_LINE_RULE`), the index-line note
and the `unindexed` finding are gone, and the dream drops a preface line that
only restates a description. A memory goes only where an index lists it —
its directory, and in team a category, a subject or a subject's category
(`isListedPlace`) — and the format guard refuses anywhere else, since
nothing would bring it into context. Each line, a curated one included,
carries the state a reader needs before opening the file: `[obsolete: …]`
and `[contradicts …]` always, `[expired …]` only in an index read on demand,
since one cached every turn may not change by the day. The transcript counts
an index before the caps cut it, derived lines included.

The team files its knowledge **by subject**. A subdirectory of the team dir
that is not a category is a subject, and it holds everything about itself:
its notes at its top, its own `decisions/`, `bugs/` and `docs/`. A subject's
`MEMORY.md` is never on disk: a Read of `team/<subject>/MEMORY.md` returns it,
derived from what the subject holds (`subjectIndexFor`, hooked in
`readDispatch.ts`), and the format guard refuses to write one. The team index
lists a subject it does not link by one line (`- benches/MEMORY.md — 12
memories`), so the loaded team index is the conventions, what spans
subjects, and one line per subject; a model reads root → subject → memory.
`paths:` reaches a subject's categories (the scan walks one level deeper).
The dream digest lists team memory outside a subject while subjects exist —
what the team preface links is placed at the root on purpose, a convention
or a decision that spans subjects — and the dream moves one subject's worth
per run with pure-move Patches (no hunk; a one-line Read of each file first).

The extraction fork lost its manifest the same day: ~82 KB (~23k tokens) of
the newest 200 memories and their descriptions on every run, redundant with
the indexes a fork already has in context and with the write-time note that
names a similar memory against every memory, not the newest 200.

## Retiring what no longer holds

Four findings let memory correct itself instead of only growing, each read
by the dream from its digest and fixed there, never by code. The digest
lists what one edit settles first — a retirement, a link, a move — and code
drift near the end, eight memories a run: on this repo 53 drifted team
memories once filled the section and hid the rest.

- **`obsolete: <why>`**, a frontmatter key anyone sets — the user, a session
  that read the memory, a dream. A Read of the memory says not to rely on it,
  every index marks it, the audit lists it. The dream deletes a marked team
  or private memory (a private one goes alone once the mark is on disk: the
  mark, written before the delete, is its record, since nothing restores a
  private file), names what it retired with the reasons, and appends each to
  `retired.log` in the private dir, which outlives the file and the
  transcript. A global one stays for the user, who retires it through
  `/memory tidy`.
- **`code-drift`**: a team or private memory citing a code path — a backticked
  path under one of the repository's top-level directories (`memoryFacts.ts`)
  — that the repository no longer has. A Read of it names the missing path;
  the digest adds, from one `git log`, the memories whose cited code changed
  after they were last committed (one written or edited since the last
  commit is newer than any change). The dream runs one search and fixes the
  citation, fixes the claim, or retires the memory. The global dir cites
  other repositories and is never checked.
- **`misplaced: cross-project`**: a private feedback that cites no code of the
  project, has no `paths:`, links only global memories and is not linked from
  team. The dream reads it and moves it to the global dir when its rule holds
  in any repository.
- **`fixed-bug`**: a team bug memory whose description says it is fixed. The
  dream folds its lesson into the decision or rule it supports and deletes
  it, as it does a snapshot; git keeps it.

A memory the dream checked and kept as it stands — a removal recorded on
purpose, a claim the change did not touch, a feedback that belongs to this
project — gets **`verified: YYYY-MM-DD`**. Drift, its Read note and the
cross-project candidate skip it, and code-changed counts from that day, so
only code that changes after it brings it back. Without the key, those
findings came back on every run.

And when a dream merges, the Patch notes name the facts — PR numbers, dates,
measurements, code spans, links — a deleted memory held that no memory the
Patch writes keeps. Every guarantee is break-probed in
`scripts/migrations/probes/memorySelfCorrection.json`.

## From a worktree

The memory directories are the main checkout's from every worktree
(`findCanonicalGitRoot` in `paths.ts`), so what one session learns the others
have. Since 2026-12-30, what follows from that is said and handled:

- **`paths:`** — the globs are relative to the main checkout, and a file is
  matched by its path in the checkout it is in (`relativeAcrossCheckouts`,
  `src/vcs/git/checkouts.ts`). Before, `src/a.ts` in a worktree was
  `.claudin/worktrees/x/src/a.ts` to the matcher, and 113 of this
  repository's 115 `paths:` memories never attached there. None did in 6
  worktree sessions; in the main checkout they did in 16 of 16.
- **Whose `git status` lists it** — the main checkout's, not the worktree's.
  The prompt says so in a session that starts in a worktree. One that goes
  into a worktree later has a prompt from before, already cached, so every
  write from a worktree says it too (`worktreeNote`, `memoryFormatGuard.ts`).
- **Committing one with the branch** — `COMMIT_WITH_BRANCH_NOTE`. Not a copy:
  git refuses to pull the merge over the one left behind, new or edited. Not
  a plain move either: an edited memory would be gone from every session until
  the pull request lands.
- **The worktree's own copy of the team dir**, which git checks out, is not
  read. A write there reaches the team all the same, so the secret guard
  covers it (`isTeamMemPath`).
- **A subagent's memory** (`memory: project | local`) is in the main checkout
  too (`agentMemory.ts`): an isolated agent's worktree is deleted when it
  ends, and what it had saved went with it.

Rules, skills, commands and agents are the other way round: the worktree has
its branch's. `src/memory/instructions/worktreeConfig.ts` covers the project
that keeps them out of git.

## Verified unaffected

- Permission carve-outs (`memoryScopeForPermission()`, called from
  `src/permissions/filePermissions/internalPaths.ts`) are computed dynamically
  from `getMemoryDirs()`, so reads/writes are still auto-approved with no
  prompt after relocation, including under the category subdirectories.
  A shell write into the team dir is the exception since 2026-10-16 (see
  Secrets).
  `.claudin` was already in `DANGEROUS_DIRECTORIES`
  (`src/permissions/filePermissions/dangerousPaths.ts`) regardless of whether it's global
  or project-local, so no new prompt is introduced.
