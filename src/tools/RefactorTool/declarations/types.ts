// The contract between a declaration move and the code that knows a
// language's imports. The engine (move/moveDeclarations.ts) cuts the blocks
// and finds the files that mention a moved name; an adapter decides what the
// three sides need for the code to keep compiling:
//
//   - the destination: the imports the moved code uses, and its header when
//     it is new (a Go `package`, a PHP `namespace`, a Kotlin `package`);
//   - the source: imports the cut left unused go, the moved names it still
//     uses are imported back, or re-exported when `reexport` is set;
//   - every other file importing a moved name from the source: pointed at the
//     destination (these are the excludable sites).
//
// A language without an adapter still moves its code; the result lists the
// files that use a moved name, since nobody rewrote their imports.

import type { OutlineLang, SymbolEntry } from 'src/tools/shared/codeOutline/types.js'
import type { DeclarationBlock } from 'src/tools/RefactorTool/declarations/blocks.js'
import type { Resolvers } from 'src/tools/RefactorTool/references/index.js'
import type {
  CandidateFile,
  ReferenceEdit,
  SkippedReference,
} from 'src/tools/RefactorTool/references/types.js'

export type DeclarationPlanParams = {
  /** Project root: the session's cwd. */
  root: string
  lang: OutlineLang
  /** The source file, its text as read and with the blocks cut. */
  source: { absPath: string; text: string; afterCut: string }
  /** The destination, with its text when it already exists. */
  dest: { absPath: string; text: string | null }
  blocks: readonly DeclarationBlock[]
  /** The blocks as they land: in source order, one blank line apart. */
  blockText: string
  /** Every top-level declaration of the source, moved or not. */
  topLevel: readonly SymbolEntry[]
  /** The names that move. */
  moved: readonly string[]
  reexport: boolean
  /** Other files that mention a moved name as a whole word (source and destination excluded). */
  candidates: readonly CandidateFile[]
  /** How a file names another: asked when a specifier is re-spelled (spelling.ts). */
  resolvers: Resolvers
  /**
   * The tree as the move sees it — the disk, or inside a batch the disk under
   * what the earlier entries planned. Anything an adapter reads goes through these.
   */
  fileExists(absPath: string): boolean
  dirExists(absPath: string): boolean
  /** The names of the files directly in a directory, sorted. */
  listDir(absPath: string): string[]
  readConfig(absPath: string): string | null
}

export type DeclarationPlan = {
  /** The source's final text. */
  source: string
  /** The destination's final text, the moved blocks included. */
  destination: string
  /** Rewrites in other files: an import of a moved name pointed at the destination. */
  importerEdits: ReferenceEdit[]
  skipped: SkippedReference[]
  /** Said in the result: a visibility raised, a circular import, a header guessed. */
  warnings: string[]
}

export interface DeclarationAdapter {
  readonly id: string
  appliesTo(lang: OutlineLang): boolean
  plan(params: DeclarationPlanParams): DeclarationPlan | { error: string }
  /**
   * The names a module exports and the modules it hands on whole (`export *`),
   * for the check that a split source still exports what it did; absent where
   * a language has no such list to keep.
   */
  exportsOf?(text: string, lang: OutlineLang): { names: ReadonlySet<string>; stars: ReadonlySet<string> }
}
