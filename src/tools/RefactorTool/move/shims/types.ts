// The contract between `reexport` on a file move and the languages that can
// keep a moved file importable at its old path. A row writes the stub that
// stands at the old path and hands the module on; where its language cannot
// alias the file exactly, it says why, and the file's importers are rewritten
// as they would be without `reexport`.
//
// A language whose module tree aliases the file in place (Rust: the old
// parent's `mod x;` becomes a `pub use`) does it in its name adapter's
// structural pass (references/names/), and needs no row.

import type { MoveContext, MovedFile } from 'src/tools/RefactorTool/references/types.js'

/** One staying file's import of the moved file, as it was written. */
export type ShimImporter = {
  file: string
  /** The specifier (or module name) as the importer wrote it, quotes excluded. */
  written: string
  /** The quote around it, '' when it had none. */
  quote: string
}

export type ShimRequest = {
  /** The moved file (or directory), before and after. */
  move: MovedFile
  /** The staying files' imports that reach it. */
  importers: readonly ShimImporter[]
  /** The moved file's text before the move; null for a directory or a file that could not be read. */
  text: string | null
  ctx: MoveContext
}

export type ShimResult =
  /**
   * The stub, and what the result says it does. It is written at the old
   * path, or at `path` when the old path is a directory (a Go package).
   */
  | { content: string; says: string; path?: string; note?: string }
  /** Why the old path cannot stand in for this file: its importers are rewritten instead. */
  | { cannot: string }

export interface ShimRow {
  readonly id: string
  /** Whether this row speaks for the moved path (by its extension, or what a directory holds). */
  appliesTo(path: string, ctx: MoveContext): boolean
  shim(request: ShimRequest): ShimResult
}
