# Refactor tool — 2026-12-13, branch feat/refactor-tool

What the branch measured before shipping `Rename` → `Refactor` (team decision
`tools/decisions/refactor-tool.md`). Two kinds of evidence: replays of moves that history already
made, with no model, and headless sessions of real refactors on Sonnet 5.5 (the plan's fine-comb).

## Replays — `REFACTOR_REPLAY=1 bun test scripts/bench/tokens/refactor-replay.test.ts`

A worktree of the commit's parent; the commit's renames replayed as Refactor moves (a directory
that moved whole is one call) or a split as declaration moves; the project's compiler before and
after.

| commit | what moved | Refactor calls | failed | compiler before → after |
|---|---|---|---|---|
| ferrous-dns #425 (d694ea39) | 23 repositories, `database/`, `query_log_repository/`, 80 migrations (Rust) | 100 | 0 | `cargo check` 0 → **0** errors |
| claudin #88 (d5220e1c), `src/utils/bash/` | one directory, 51 importer lines (TS) | 1 | 0 | `tsc` unchanged; 51/51 replay lines match the commit (precision 1.0) |
| claudin #216 (a72074a2) | `permissionSetup.ts` split into ten siblings, `reexport` (TS) | 10 | 0 | `tsc` 13 → **13** errors |

Bugs these found before any model ran: a private Rust module still reached by its old parent
(E0603), a `use` group whose rewritten child was missed, an import between two declarations
carried into the moved block.

## Fine-comb on Sonnet 5.5 — `scripts/bench/ab/refactor-cases-ab.ts`

Three real cases on worktrees of their parents (the ferrous-dns #425 reorganisation, the #216
split, the #396 `readForeignAgents` → `readHarness` rename). *natural*: the prompt a user would
write; *directed*: the same plus "Use the Refactor tool for the moves and renames." Clean = Refactor
used, none of its calls failed, every check green. Costs are API-priced.

| round | build change | case | reading | Refactor | failed | how reached | checks | cost |
|---|---|---|---|---|---|---|---|---|
| 1 | first build | rust-persistence | natural | 0 | — | (git mv + sed; the note timed out) | ✓ | $1.04 |
| 1 | | ts-split | natural | 0 | — | (13 KB generator script; 40 min timeout) | ✓ | ~$3.60 |
| 1 | | ts-rename | natural | 4 | 0 | ToolSearch | ✓ | $0.49 |
| 2 | declaration call form; one scan per note; no note for gitignored paths | rust-persistence | natural | 0 | — | 5 notes, all passed over | ✓ | $1.08 |
| 2 | | ts-split | natural | 0 | — | (by hand, 86 turns) | ✓ | $8.26 |
| 2 | | ts-rename | natural | 2 | 0 | ToolSearch | ✓ | $0.68 |
| 3 | | rust-persistence | directed | 23 | 1 | call form | ✓ | $1.74 |
| 3 | | ts-split | directed | 13 | 0 | ToolSearch | ✓ | $8.10 |
| 4 | a directory into its own subdirectory; memory off in the sessions | rust-persistence | directed | 102 | 2 | call form | ✓ | $2.19 |
| 4 | | ts-split | directed | 14 | 0 | ToolSearch | ✓ | $5.51 |
| 5 | paths read as Patch's, searches from the session root; `"<file or directory>"` in the form | rust-persistence | directed | 21 | 0 | call form | ✓ | $1.39 |
| 6 | | rust-persistence | directed | 21 | 0 | call form | ✓ | $2.08 |

Every case is clean in two rounds in a row: ts-rename (1, 2), ts-split (3, 4), rust-persistence
(5, 6). From round 5 on, `migrations/` → `migrations/sqlite/` is one call. Spent: about $36.80
API-priced, against the plan's $40 cap.

What each failure was, and what changed:
- round 3, `cannot move migrations into itself`: the prompt asks for every SQL file of
  `migrations/` to go into `migrations/sqlite/`. Now one call does it.
- round 4, `… does not exist, and nothing is at …` (twice): the model had run
  `cd crates/infrastructure/src`, then sent root-relative paths. Paths now read as Patch reads
  them (the shell's cwd, then the session root), and every search starts at the session root.
- round 4, 80 calls for 80 migration files: a directed session calls Refactor from its call form
  and never loads the description. The form now says `"from": "<file or directory>"`.

Two findings about the natural reading:
- **The move note does not convert.** In round 2, 5 notes, each with the exact call filled in,
  arrived after `git mv`. Sonnet had planned the move and a `sed` pass before running anything,
  and kept to that plan. This matches team memory `tool-result-nudges-benched-zero-adoption`.
- **Where Sonnet does reach Refactor on its own:** the rename (2 of 2 rounds, through
  ToolSearch) and the fixture's move and rename (through the call form). It does not for a
  reorganisation it plans in bulk, nor for a split.

The split's cost is mostly verification, not the split. A worktree of this repo loads the user's
own memories, and one of them prescribes a differential build check after any split: about 50 of
the 92 turns in the round-3 directed session. With memory off (round 4) the same session cost
$5.51 instead of $8.10.

## Review round — three read-only agents after a green suite

Eleven bugs, each reproduced by a failing test before its fix:

| # | what went wrong | fix |
|---|---|---|
| 1 | a move or rename the user approved at the permission prompt was refused in `call()`: only an automatic allow was put on record | every decision but a deny records the approved file set |
| 2 | a call the planner refuses asked for permission first, and failed only after the user answered | a planner refusal allows the call, and `call()` reports it without writing |
| 3 | a TS declaration moved without its decorators and doc comment | leading trivia travels with the block |
| 4 | an `export *` barrel was missed when the split's source was re-exported by path | files that name the source by path are candidates too |
| 5–8 | a directory move left a nested `.git` behind, failed on a symlink to a directory, lost empty subdirectories and rewrote gitignored build output | each moves as it is, unread, listed in the result |
| 9 | a case-only rename (`Foo.ts` → `foo.ts`) on a case-insensitive disk read as a clobber, and a rollback could delete the file | one file under two names is renamed, both ways |
| 10 | a failed batch left behind the directories it had created | the rollback removes them |
| 11 | the move note's 5 s budget did not stop the scan | the deadline is checked per file and ripgrep is aborted |

Dogfood: the adapters' move into `declarations/adapters/` was made with Refactor. It listed 23
template literals as "computed specifier" that named no moved path; a computed literal is now listed
only when its static prefix names one.

## Live adoption across models — `--cases=fixture`, tool deferred

The fixture's three prompts (a move with three importers, a rename across four files, a split into
a sibling the source re-exports), one session each, from a config dir holding only that provider's
profile (no user settings, memory off), capped at 25 turns. Only providers with credit left on
2026-12-13 ran.

On every wire but Anthropic's, a deferred tool is not in `tools`: the client-side gateway sends
`CallTool {name, arguments}` instead, and its description says to load a tool with ToolSearch
first. The transcript records the unwrapped call, so a Refactor call reads as one.

| model | case | reading | Refactor | failed | reached | instead | checks | turns |
|---|---|---|---|---|---|---|---|---|
| Codex gpt-6-luna (free plan) | move | natural | 0 | — | — | one Patch: Move to + the 3 importers | ✓ | 11 |
| | rename | natural | 1 | 0 | ToolSearch | | ✓ | 6 |
| | split | natural | 0 | — | — | Patch Add, then Edit to re-export | ✓ | 8 |
| | move | directed | 1 | 0 | ToolSearch | | ✓ | 7 |
| | split | directed | 1 (`symbol`, `reexport`) | 0 | ToolSearch | | ✓ | 7 |

Codex ranks 1/3 unasked, the same split as Sonnet 5.5: the rename through Refactor, the move and the
split by hand. Told to, it calls both move forms right the first time. Its hand move was one atomic
Patch rewriting the three importers, as cheap as a Refactor call at this size, and no move note
fired because the patch left no importer behind. Before each first Refactor call it ran
`ToolSearch select:Refactor`, although the listing gives the tool a call form. 39 requests took the
free plan's 30-day window from 31% to 32%.

That ToolSearch was not the gateway's doing. With its description reworded to say a tool shown
with a call form needs no load, ten sessions per text on the fixture rename gave Refactor 1 of 10
with either text, and a ToolSearch before Typecheck in 3 of 10 (old) against 4 of 10 (new). The
rewording was reverted: a prompt change on every non-Anthropic wire that moves nothing.

## Cross-CLI A/B — Claude Code 2.1.346 against claudindev

`refactor-cases-ab.ts --cli=claude` against claudindev unasked and told to use Refactor
(`--directed`). Sonnet 5.5, effort high, `--isolated` (no MCP server, no user settings), memory and
background tasks off, both CLIs on one Max account and both writing at the 1h TTL. The fixture three
times per arm, the real cases once. Cost is list price from each run's usage, merged per message
from the stream and the transcript; turns are requests.

| case | Claude Code | claudindev, unasked | claudindev, told |
|---|---|---|---|
| fixture move | $0.05 [0.05–0.10], 4 turns | **$0.03** [0.03–0.03], 2 turns, Refactor 3/3 | $0.03, 2 turns |
| fixture rename | $0.05 [0.05–0.09], 4 turns | **$0.04** [0.04–0.04], 4 turns, Refactor 3/3 | $0.04, 3 turns |
| fixture split | **$0.04** [0.04–0.04], 3 turns | $0.07 [0.06–0.08], 7 turns, Refactor 3/3 | $0.06, 5 turns |
| fixture split, `reexport` in the call form | | $0.05 [0.05–0.05], 4 turns, Refactor 3/3 | $0.05 [0.04–0.05], 4 turns |
| #396 two-name rename | $0.09, 3 turns: `git grep` + `sed` | $0.08, 5 turns: `sed` | $0.07, 5 turns, 2 Refactor |
| #425 Rust reorganisation | $0.35, 8 turns: a script | $0.35, 11 turns: `git mv` + a script | $0.53, 16 turns, 21 Refactor; $0.60 on the fixed build |
| #216 split into ten siblings, fixed build | $0.55, 10 turns: a script | $0.55, 11 turns: a script | **$0.48**, 19 turns, 10 Refactor |

Every run was green. What it says:
- On a small refactor Refactor is the cheaper path: the move −40% and the rename −20% against
  Claude Code, ranges apart. The split cost +75% until the declaration call form named
  `reexport`: six of six sessions had left it out, rewritten the importer the prompt said to keep,
  then reverted it and written the re-export by hand. With it, four turns and $0.05.
- On the real cases the three arms sit within about 15%, except the Rust case told to use
  Refactor: its 21 moves go out in five messages (14–15 calls in one), and what costs more is the
  git diff and cat turns the model spends checking them afterwards.
- Unasked, Sonnet reached Refactor in 12 of 12 fixture sessions and 0 of 3 real ones: a two-name
  rename, a reorganisation of twenty files and a split into ten siblings each went to one shell
  script, as in the fine-comb.
- Context: the first request carried 15.8k tokens on claudindev against 17.8k on Claude Code on the
  fixture, and 19.7–24.9k against 19.8–24.2k on the real cases, where this repo's rules load.

Found and fixed in the round: a crate-relative specifier that climbs out of its crate was listed
instead of rewritten (#425's eighteen `sqlx::migrate!("../../migrations")`, patched by hand in both
told runs; 48 references rewritten on the fixed build), `reexport` in the call form, and the case
runner's cargo target, which grew to 19 GB on the tmpfs `/tmp` and filled it mid-run: Claude Code's
first Rust run ($0.57) spent its session on the full disk and was run again.

Spent: about $6.50 at list price for the Anthropic sessions; the Max windows went from 28% to 43%
(5 hours, this session's own use included) and 37% to 39% (week); Codex's free window 31% to 38%.

## Batches — `moves`, `renames`, `reexport` on a file move

Told to use Refactor, the model sent the #216 split as eight calls in a row (the same source file
each time) and the #425 reorganisation as five rounds of calls with `git diff` between them. Each
form is now a list: `moves` of files (merged into one plan and one scan), a split as one `from` with
a sibling per entry (each planned on the texts the ones before it planned, one atomic write), and
`renames`. `reexport` on a file move keeps the old path importable through a shim, one row per
language (`move/shims/`); where a language has no alias for what moved, its importers are rewritten
and the result says why.

Replays (no model): #216 as one call writes the tree its ten calls write, byte for byte, `tsc` 13 →
13; #425 as one call of 100 moves checks with 0 errors, and with `reexport` too, changing 19 files
in place instead of 52.

Live, Sonnet 5.5, effort high, `--isolated`, memory off, N=3 per arm. *new* is the batch build,
*old* the build before it (3ffb38f2), both told to use Refactor unless "unasked". Median cost
[range], median turns, Refactor calls per session.

| case | old, told | new, told | new, unasked |
|---|---|---|---|
| fixture move | $0.035, 3 turns | **$0.032**, 2 turns | $0.032, 2 turns, Refactor 3/3 |
| fixture split | $0.046, 4 turns | $0.046, 4 turns | $0.047, 4 turns, Refactor 1/3 → **2/3** with the single form back |
| #396 two-name rename | $0.074, 2 calls | $0.074, 1 call | $0.071, `sed` 3/3 |
| #216 split into ten siblings | $0.672 [0.60–0.71], 18 turns, 10–11 calls | **$0.503** [0.40–0.81], 12 turns, 1–7 calls | $0.573, a script 3/3 |
| #425 Rust reorganisation | $0.589 [0.55–0.63], 20 turns, 21–23 calls | $0.564 [0.55–0.78], 18 turns, 3–4 calls | $0.361, a script 3/3 |
| #425, after the three fixes below | | **$0.41** [0.36–0.49], 14 turns, 3 calls | |

All 51 sessions were green; Refactor failed twice (a split entry naming a type the source no longer
declared, refused with the list of what it still declares; a glob, then refused).

What the round changed after reading them:
- **A glob in `from`.** Every told #425 run listed the 80 migrations one entry each (~5k output
  tokens) or tried `migrations/*.sql`, which was refused, or read as a repair of the whole `to`
  directory when that existed. A glob in the last part of `from` now moves each match into `to`.
- **The directory a batch empties.** Its own references (`sqlx::migrate!("../../migrations")`) did
  not follow, and each run `sed`-ed them; they follow now, as for a directory move.
- **No alias for a module no other crate can reach.** With `reexport` a `pub(crate)` module kept a
  `pub use` nobody used, and the model deleted two by hand; only a `pub` module, or one its parent
  names, keeps one.
- **The single declaration form came back.** With the batch split form alone, the small split
  unasked reached Refactor in 1 of 3 sessions (two Writes instead), against 6 of 6 with the single
  form before; with both listed, 2 of 3. Five call forms, about 50 tokens more in the cached
  listing.

With those, the told #425 run costs $0.41 against $0.59 on the old build (−30%), every run using
the glob. Unasked, the bulk cases still go to one shell script and the rename to `sed`.

Spent: $12.93 at list price (45 sessions, then 6 to verify the fixes); the Max windows went from
0% to 23% (5 hours) and 43% to 45% (week).

## Second review round — five lenses, then the fixes

Five read-only agents (bugs and regressions, elegance, the repo's standards, the solution as a whole,
performance) read the branch after a green suite; every fix below was reproduced by a failing test
first, then committed by area.

| found | fix |
|---|---|
| a path with `[` (`app/[id]/page.tsx`, a Next.js route) was read as a glob and refused | a path that exists is literal first; an unmatched `[…]` stays as written, so a route already moved is a repair |
| a glob with an absolute `to/` moved its own destination into itself | the destination is matched without its trailing slash |
| a directory moved to another name of itself (case-only on a case-insensitive disk) went into itself; a submodule lost its `.git` link | both refused, with the two calls or the `git mv` that work |
| a deny rule on a file inside a gitignored directory did not stop the directory moving, and such a file reached team memory unread | the paths inside a unit are checked (10,000 at most, refused past that under an Edit deny or ask rule); `stageAsIs` runs the memory guards where a unit lands in memory |
| an allow rule written for the old `Rename` let the model move files unprompted | it reads as `Refactor(rename)`; deny and ask rules for `Rename` keep covering the whole tool |
| an interrupt during the permission pass read as an allow | it stops the decision (AbortError); a refusal only the plan sees is logged |
| the Dockerfile `COPY`/`ADD` context was quadratic: 6 s on one long `RUN` line, 128 s on a 213 KB file | the tokens are read inside each instruction line |
| a Go `type IDs []string` read as a generic type, so its package got no stub | a generic needs a type parameter list |
| every file a move wrote joined the read state, so a later `cargo fmt` sent 28–53 changed-file diffs into the next request ($0.04–0.08 a session) | only files the model had read join it |
| the #216 split left sibling ↔ barrel import circles, a stray `eslint-enable` and export lines far past the print width, each fixed by hand in the told runs | an importer the source re-exports from imports the new file; a disable moves with its enable; a long list breaks as the file breaks its lists |
| a Kotlin or Go split entry did not see the file an earlier entry of the batch created | the adapters list directories through the plan's view |
| the result made the model `cat` a created `mod.rs`, diff `lib.rs` and scroll an 80-line headline for one glob | short created files are shown whole, each structural rewrite as `before → after`, files moved between the same two directories as one line |

Runtime, on this repo (same edits before and after):

| | before | after |
|---|---|---|
| `resolveMoves`, 2,000 entries | 6.2 s | 51 ms |
| path mentions of 2,000 moved files over 200 candidates | 1.3 s | 0.19 s |
| scan for moving `report.ts` / `path.ts` / `src/shared/text` | 2.2 / 4.2 / 4.9 s | 0.8 / 2.7 / 2.3 s |
| `call()` after the permission pass (it planned again; it now takes the kept plan while the tree holds) | 0.7 / 2.3 / 2.2 s | 21 / 33 / 43 ms |
| move note for `git mv src/shared/fs …` | none at its 5 s budget | 490 importers in 3.0 s |

Design: one call lifecycle in `plan.ts` (`selectSites`, `decideWrite`, `commitApproved`) for the
three engines; a single declaration move is a batch of one; the export check is an adapter hook;
Patch stages through the shared `stageAdd`/`stageMove`; `targets` and `followsMove` say what an edit
reaches; one `refuse`, `display` and `lineStartOf`.

Replays on the final code: #216 as one call and as ten write the same tree, `tsc` 13 → 13, no
sibling importing the barrel, no stray directive, no line past 92 columns; #425 as one batch and with
`reexport`, `cargo check` 0 → 0; #88's `src/utils/bash/` move, 51 of 51 replay lines agreeing with
the commit. Break-probe: the 33 guards of the round and the 139 earlier ones all go red.

**Call forms, tried and not kept.** The batch forms took a file, directory or glob per entry, ended
their lists in `…` and showed `"then": ["<check command>"]`. Sonnet 5.5, effort high, isolated,
N=3, with the round's fixes:

| case | before the round | trial forms |
|---|---|---|
| #425 told | $0.41 [0.36–0.49], 3 calls | $0.41 [0.36–0.44], 2–3 calls |
| #216 told | $0.50 [0.40–0.81], 1–7 calls | $0.44 [0.44–0.54], 1–2 calls |
| small split unasked | Refactor 2/3 | 0/3 (1/3 with the old forms on the same build) |

`then` went into none of the 11 Refactor calls, and every Rust run still sent its glob as a call of
its own; the #216 gain reads as the split fixes' (no circles or directives left to fix by hand), not
measured apart from the forms. The unasked split dropped, so the forms stayed as they were.

Spent: $2.93 at list price (12 sessions).
