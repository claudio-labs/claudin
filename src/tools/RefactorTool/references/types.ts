// The contract between a Refactor move and the code that finds what refers to
// the moved files. Two kinds of resolver read one candidate file at a time:
//
//   - the path resolver (paths.ts + the rules table, rules.ts) for every text
//     file: a reference that is a path — a TS/JS specifier, a Go import, a C
//     include, a Markdown link, a Rust `include_str!` — resolves against the
//     tree BEFORE the move, and is rewritten only when it lands on a moved file;
//   - a name adapter (names/*.ts) where a language names modules by something
//     derived from the path: Python's dotted modules, Rust's `mod` tree and
//     `crate::` paths, JVM packages, PHP namespaces.
//
// Neither writes anything. They return edits against the LF-normalized text of
// the file as it is now; plan.ts re-checks each edit's `before` and commits the
// whole move atomically.

import type { OutlineLang } from 'src/tools/shared/codeOutline/types.js'

/** One file a move relocates, both ends absolute. A directory move lists every file under it. */
export type MovedFile = { from: string; to: string }

/**
 * The world a resolver sees: the tree BEFORE the move, and where each moved
 * file lands. In a repair (the files were already moved by `git mv` or `mv`),
 * `fileExists`/`dirExists` still answer for the old layout, so a resolver
 * never needs to know which case it is in.
 */
export type MoveContext = {
  /** Project root: where root-relative paths resolve and the scan starts (the session's cwd). */
  root: string
  moves: readonly MovedFile[]
  /** from → to, for every moved file. */
  destinationOf: ReadonlyMap<string, string>
  /** from → to, for every moved directory (a `./dir` specifier naming its index moves with it). */
  movedDirs: ReadonlyMap<string, string>
  /** Whether a file exists in the pre-move tree. */
  fileExists(absPath: string): boolean
  /** Whether a directory exists in the pre-move tree. */
  dirExists(absPath: string): boolean
  /** A config file's text — tsconfig.json, go.mod, Cargo.toml, composer.json, pyproject.toml — or null. */
  readConfig(absPath: string): string | null
}

/** What a resolver asks of the tree, apart from the move itself: a declaration move asks it too. */
export type TreeReader = Pick<MoveContext, 'fileExists' | 'dirExists' | 'readConfig'>

/**
 * How a reference names the file. The kind is shown in the preview and decides
 * nothing else: every kind is applied, and every one can be excluded.
 */
export type ReferenceKind =
  /** A module specifier where the language imports: `from '…'`, `import(…)`, `require`, `mock.module`, `use`, `#include`. */
  | 'import'
  /** A string in code that names the file exactly: `join(import.meta.dir, 'x.ts')`, `include_str!("…")`. */
  | 'path'
  /** The file's full path in prose, a comment or a config value. */
  | 'mention'
  /** A line that declares where a file sits: `mod x;`, `package a.b;`, `namespace A\B;`. */
  | 'declaration'

/** One rewrite inside one file. */
export type ReferenceEdit = {
  /** The file holding the reference, at its path BEFORE the move. */
  file: string
  /** Offset into the file's LF-normalized text. */
  offset: number
  /** The text at `offset` now; plan.ts refuses the batch if the file no longer holds it. */
  before: string
  after: string
  kind: ReferenceKind
  /**
   * The moved files (or moved directories) — paths BEFORE the move — this
   * rewrite follows. Set on a reference TO what moves; absent on one a moved
   * file makes to what stays. `reexport` keeps an import pointing at a shim
   * instead when every one of its targets got one.
   */
  targets?: readonly string[]
  /**
   * The reference must reach the new path even with `reexport`: a mock
   * replaces the module it names, an augmentation extends it, so a stub at
   * the old path cannot stand in (rules.ts `followsMove`).
   */
  followsMove?: true
}

/** A reference found and deliberately left alone. */
export type SkippedReference = {
  file: string
  offset: number
  text: string
  /** Why, for the model: "computed specifier", "alias the resolver cannot read", … */
  reason: string
}

export type FileReferences = { edits: ReferenceEdit[]; skipped: SkippedReference[] }

/** A file the move has to create, e.g. a Rust parent module that did not exist. */
export type CreatedFile = { absPath: string; content: string }

/** What a resolver reads: one file that may refer to a moved file, or is one. */
export type CandidateFile = {
  /** Its path BEFORE the move — the identity edits are keyed by. */
  absPath: string
  /** LF-normalized text. */
  source: string
  /** The outline language (`detectOutlineLangFromPath`), null for one it does not know. */
  lang: OutlineLang | null
}

/** Code for a language whose references are names derived from paths, not paths. */
export interface NameAdapter {
  readonly id: string
  /** Whether this adapter reads the file. */
  appliesTo(file: CandidateFile): boolean
  /**
   * Fixed strings (ripgrep -F) one of which every file that could refer to a
   * moved file contains; [] when no moved file is this language's.
   */
  searchTerms(ctx: MoveContext): string[]
  /** The references in one file, including a moved file's own (`super::`, `package`). */
  references(file: CandidateFile, ctx: MoveContext): FileReferences
  /**
   * Changes outside any one referencing file: Rust parent `mod` lines, a new
   * parent module. With `reexport` a pass may keep a moved module reachable
   * at its old path in the module tree (Rust: the old parent's `mod x;`
   * becomes a `pub use`).
   */
  structural?(ctx: MoveContext, options?: { reexport: boolean }): FileReferences & {
    created: CreatedFile[]
    warnings?: string[]
    /** With `reexport`: the moved files (paths before) the module tree still reaches at their old path. */
    aliased?: string[]
  }
}
