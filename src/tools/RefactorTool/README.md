# src/tools/RefactorTool — move and rename code, references included

One tool, `Refactor` on the wire (`Rename` until 2026-12-12, still answered to
as an alias), three jobs:

- `rename` — an identifier, by whole word, strings and comments skipped.
- `move` of a file or a directory — every reference that resolves on disk to a
  moved file is rewritten, in every text file of the project. When `from` is
  gone and `to` exists, the move already happened (`git mv`, `mv`, a Patch):
  only the references are rewritten (repair mode).
- `move` with `symbol` — top-level declarations cut from one file into another,
  with the imports of the source, the destination and every importer fixed;
  `reexport` leaves the source re-exporting them instead of touching importers.

Each comes as a batch too, a list of the single form: `moves` for files and
directories (merged into one plan and one reference scan, as a directory move
already is) or for a split (one top-level `from`, a sibling per entry, each
planned on the texts the ones before it planned), and `renames`. A single call
is a list of one. A glob in the last part of `from` (`migrations/*.sql`) is
one entry per match, and a directory a batch empties into one new directory
moves its own references, as a directory move does. With `reexport`, a moved
file stays importable at its old path (`move/shims/`) and the files importing
it there are left alone.

The engine is lexical, on the codeOutline mask: TypeScript 7 has no compiler
API and LSP is plugin-only. It rewrites only what resolves to a moved target;
what it cannot resolve (a computed specifier, an alias it cannot read, a bare
file name in prose) is listed in the result and left alone.

## Layout

```
RefactorTool.ts        schema, validation, permissions, dispatch
input.ts               which operation an input is, forgiving shapes included
prompt.ts              names and the static description
plan.ts                THE write path of every operation (see below)
UI.tsx                 the result, on Patch's renderer (tools/shared/stagedWrite/ui/)
rename/                findSites.ts matches, rename.ts plans, renderPreview.ts
move/
  files.ts             from/to resolution, directory expansion, repair, units
  moveFiles.ts         a file or directory move: context, scan, plan
  moveDeclarations.ts  a declaration move: blocks, candidates, adapter, plan
  report.ts            the result text
  shims/               `reexport` on a file move: one row per language (the stub at the old path)
references/            what refers to a moved file
  index.ts             candidate search (ripgrep over the resolvers' terms), caps, deadline (a partial scan)
  paths.ts             the path resolver, for every text file
  rules.ts             one row per language: contexts, extensions, index files, bases
  tsconfig.ts          tsconfig/jsconfig `paths`, `baseUrl` and `extends`
  names/               languages that name modules: rust.ts, python.ts, jvm.ts, php.ts
  registry.ts          the resolvers a move asks
declarations/
  blocks.ts            the top-level blocks, their docs and decorators, the refusals
  adapters/            imports per language: typescript, python, rust, go, kotlin, php
  registry.ts          the adapters a declaration move asks
advice/                the note Bash, Git and Patch add when a move breaks importers
```

## Adding a language

Each extension point is a row in a table or a registry:

1. **Its references are paths** (an include, a `require`, a link): a `PathRule`
   in `references/rules.ts` — the module contexts (a `lead` regex before a
   string literal, or a `pattern` over the text), extensions, index files and
   the bases a bare path is tried against (`file`, `package`, `root`, `crate`,
   `include`, `lib`, `lua`). `paths.ts` does not change; add a fixture group to
   `rules.test.ts`.
2. **Its references are names derived from the path** (a dotted module, a
   package, a namespace): a `NameAdapter` (`references/types.ts`) in
   `references/names/`, appended to `references/registry.ts`. Its `structural`
   hook covers what no referencing file holds, such as Rust's parent `mod`
   lines and a parent module the move has to create.
3. **Its declarations move with their imports**: a `DeclarationAdapter`
   (`declarations/types.ts`) in `declarations/adapters/`, appended to
   `declarations/registry.ts`. Without one the code still moves, and the result
   lists the files that use a moved name. It reads the tree only through its
   params (`fileExists`, `dirExists`, `listDir`, `readConfig`, `resolvers`):
   inside a batch they are the disk under what the earlier entries planned.
   Its optional `exportsOf` lets a split be checked to keep the source's
   exports.
4. **A moved file can stay importable at its old path**: a `ShimRow`
   (`move/shims/types.ts`) in `move/shims/`, appended to `SHIM_ROWS` in
   `move/shims/index.ts` — the stub that hands the module on, or why its
   language cannot alias the file (its importers are then rewritten). A
   language whose module tree aliases in place does it in its name adapter's
   `structural` hook instead (Rust's `pub use`). Pin the stub in
   `shims.test.ts`, and where the toolchain exists, build it in `rows.test.ts`.

A language with none of them still has its files moved and exact full-path
mentions of them rewritten.

## What holds for every operation

- One write path. An engine returns planned files; `plan.ts` runs the rest
  of a call the same way for all three (`selectSites`, `decideWrite`,
  `commitApproved`): it stages one `StagedChange` per file and commits them
  through `commitStagedChanges`, which rolls the whole batch back on a failure
  and moves the file history and the language server's documents
  (`workspace/didRenameFiles`). The read state takes only the files the model
  had read. A cap is a refusal, never a half-applied move.
- The permission decision is recorded over the file set it was taken on. The
  permission pass plans through `observedDisk`, which records every answer the
  disk gave it; `call()` takes that plan while the disk answers the same (and a
  file move still resolves the same), and otherwise plans again and refuses a
  file that started referring in between.
- A rule can name one operation: `Refactor(rename)`, `Refactor(move)`. An
  allow rule written for the old `Rename` reads as `Refactor(rename)` (it never
  granted a move); a deny or ask rule for `Rename` covers the whole tool.
- Refused, naming the call that works instead: a method (not top level), a
  Java or PHP class as a declaration (move its file), a default export, a lone
  Go file into another package, a destination that exists (except a case-only
  rename of one file), `reexport` for a language without an adapter.
- A batch refuses entries that touch one another: a source named twice or
  inside another, a chain (one lands where another leaves), two on one
  destination, half a repair; a batch mixing file and declaration moves; and
  `exclude` across declaration entries. A rename list refuses a name given
  twice, a chain or swap, and two names into one.
- Inside a moved directory, a `.git`, a symlink, an empty directory and a
  gitignored path move as they are, unread: no file history, so a rewind
  leaves them moved. The permission check still reads the paths inside them
  (up to 10,000; past that, a move under an Edit deny or ask rule is refused),
  and one landing in a memory directory is judged like any write there.

## Switches

- `CLAUDIN_DISABLE_REFACTOR_REDIRECT=1` — no move note in Bash, Git or Patch,
  and no refusal in refuse mode.
- `CLAUDIN_BASH_REDIRECT=refuse` — the note becomes a one-time refusal (error
  code 17), as for every Bash lane.
- `CLAUDIN_DISABLE_TOOL_REMINDERS=1` — no tool appends advice, this note included.

## Benches and probes

- `scripts/bench/tokens/refactor-replay.ts` — replays a historical commit's
  moves with the engine, no model, and compares its reference lines and the
  project's compiler with what the commit did.
- `scripts/bench/ab/refactor-cases-ab.ts` — headless sessions on three real
  refactors and a small fixture project, per model: whether the model reached
  Refactor and how, its failed calls, and whether the project still compiles.
- `scripts/migrations/probes/refactorTool.json`, `refactorPins.json` and
  `refactorWiring.json`, `refactorBatch.json` — the break-probe specs for these
  suites.
