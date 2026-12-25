---
name: refactor-tool
description: Rename became Refactor (v1.2.6, 2026-12-13) — moves files, dirs, declarations with references
type: project
scope: tools/RefactorTool
impact: functional
---

**Decision:** (user, plan of 2026-12-12; shipped in #404, released in v1.2.6 on 2026-12-13). The identifier-rename tool is
`Refactor` on the wire, with `operation: "rename" | "move"`. `move` takes a file or a directory (`from` →
`to`, every reference rewritten in the same atomic batch), or top-level declarations (`symbol`, comma
list, `from` file → `to` file, `reexport` for a barrel split). `from` gone and `to` present is a
**repair**: the call after a `git mv`/`mv` only rewrites what still points at the old path.
- **Batches (user, 2026-12-13):** `moves` lists file moves (one plan, one scan) or a split (one `from`, a
  sibling per entry, planned in order on one draft), `renames` lists renames; a glob in `from` moves each
  match. `reexport` on a file move keeps the old path importable through a shim, one row per language in
  `move/shims/` (TS/JS, Rust, Python, Go, C, Ruby, Lua, shell, Dart, Sass, PHP, Kotlin, Scala); where a
  language cannot alias what moved, its importers are rewritten and the result says why.
- **Old name kept:** `Rename` is the tool's alias and an entry in `LEGACY_TOOL_NAME_ALIASES`, the
  `apply_patch` → `Patch` recipe ([[patch-tool-rename]]): rules, hook matchers, resumed transcripts and a
  saved Collapse edits list (now Collapse tools) keep working.
- **Still deferred**, listed with five call forms (file/glob move, files batch, declaration move, split
  batch, rename list); Bash's tool list names it; Patch says its `*** Move to:` changes nothing that imports
  the file. The single declaration form stays beside the split: without it the small split unasked reached
  Refactor 1/3 instead of 6/6. Open lists, glob entries and `then` in the batch forms were tried and not
  kept (12-13): `then` went into 0 of 11 calls, the glob was still sent alone, the small split unasked
  fell to 0/3.
- **Permissions:** a rule may name one operation (`Refactor(rename)`, `Refactor(move)`); an allow rule
  written for `Rename` reads as `Refactor(rename)` (it never granted a move), its deny and ask rules cover
  the whole tool. What a directory move carries unread (gitignored, `.git`, links) is still checked
  against the rules and the memory guards.
- **The move note:** a Bash `git mv`/`mv`/`rm`, a Git-tool `git mv`/`git rm` or a Patch that deletes or
  moves a file others import gets the filled-in Refactor call appended (counted before the command
  runs, one scan per call, 5 s budget, gitignored paths skipped). `CLAUDIN_BASH_REDIRECT=refuse`
  refuses once like the other lanes; `CLAUDIN_DISABLE_REFACTOR_REDIRECT=1` turns it off.
- **References** come from one path resolver for every text file (rules table per language) plus name
  adapters where a module's name derives from its path (Rust `mod`/`use`, Python, JVM, PHP).
  Declaration imports have adapters for TS/JS, Python, Rust, Go, Kotlin and PHP; another language moves
  its code and lists who uses it.

**Why:** the census ([[census-2026-12-12-moves-renames]]) found `Rename` called once in six months, and
the cost of moves sitting in the importers fixed by hand afterwards, and in barrel splits re-sent as code.

**What changes for a teammate:**
- A census or bench counts both `Rename` and `Refactor`.
- `Tool.advise` may return a Promise; `callForm` may be a list.
- `commitStagedChanges` sends `workspace/didRenameFiles` for every committed move, Patch's included, and
  with `onlyFilesAlreadyRead` (Refactor) registers only files the model had read: the changed-files
  watcher diffed every file a move wrote on each later change (28–53 snippets after a `cargo fmt`).
- `call()` takes the plan its permission pass made while `observedDisk` says the tree still answers the
  same (0.7–2.3 s of planning → 21–43 ms here); a test of `call()` alone still plans.
- Replays: `REFACTOR_REPLAY=1 bun test scripts/bench/tokens/refactor-replay.test.ts` replays a commit's
  moves and compiles the result; model runs are `scripts/bench/ab/refactor-cases-ab.ts`.

**Rejected:** an LSP-backed rename (needs a server per language; plugin-only here); a TS compiler API
codemod (TS 7 has none, [[typescript-7-no-classic-compiler-api]]); two tools `Rename` + `Move` (two
schemas); one call mixing file and declaration moves, or `exclude` across split entries (each plans on
what the other writes; refused with the calls that work); eager listing (~1k tokens a request for a tool
under 0.2% of calls).

**Evidence:**
- Engine replays without a model: ferrous-dns #425 (100 moves, Rust) and the bash-utils group of claudin
  #88 (TS) leave their compiler where it was; #216's split as ten declaration moves leaves tsc at its 13
  errors.
- Sonnet 5.5 fine-comb, `scripts/bench/results/refactor-tool-2026-12-13.md`: every real case clean in
  two rounds in a row (Refactor used, none of its calls failed, checks green), ~$36.80 API-priced. Told
  to use the tool, Sonnet calls it right; unasked, it reaches it for renames (ToolSearch) but not for a
  reorganisation it plans in bulk or a split — the move note, 5 times in one session, was passed over.
- The three-agent review after a green suite found 11 bugs, each pinned red before its fix (list in the
  results file). The ones worth remembering: an approval given at the permission prompt was never put on
  record, so `call()` refused the move the user had just allowed; and a directory walk read a nested
  `.git`, symlinks and gitignored build output as source.
- Against Claude Code 2.1.346 (same model, effort and account; `refactor-cases-ab.ts --cli=claude`): on the
  small fixture Refactor is the cheaper path (move −40%, rename −20%); on the three real cases all arms land
  within ~15%, Sonnet writes one shell script for bulk work unless told to use the tool, and told, the
  ten-sibling split is the cheapest arm (−13%). Results file, section "Cross-CLI A/B".
- Dogfood: moving the declaration adapters into `declarations/adapters/` was itself a Refactor call. It
  listed 23 template literals as "computed specifier" though none named a moved path; a computed literal
  is now listed only when its static prefix does.
- Batches, Sonnet 5.5 told to use Refactor, N=3 against the build before them: the #216 split $0.67 →
  $0.50 (18 → 12 turns), the #425 reorganisation $0.59 → $0.41 (20 → 14 turns, 3 calls) once a glob
  replaced its 80-entry list. Results file, section "Batches".
- A second review (five lenses, 12-13) found a `[` route path read as a glob, unit contents skipping
  deny rules and the team-memory guard, the legacy allow widened to moves, an interrupt read as an
  allow, a quadratic Dockerfile context, and the split's barrel circles; each fixed after a red test,
  33 new break-probes red. Told #216 then cost $0.44 [0.44–0.54]. Results file, "Second review round".
