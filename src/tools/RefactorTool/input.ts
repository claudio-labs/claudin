// What a Refactor call asks for. Two verbs on one schema — `rename` an
// identifier, `move` a file, a directory or declarations — and a batch of
// either is a list of the single form (`moves`, `renames`), so a single call
// is a list of one and each engine keeps one path. The schema lives in
// RefactorTool.ts; this module classifies a parsed input into the request
// each engine runs, and refuses one that names the wrong fields with the
// call it should have been.

import { isValidIdentifier } from 'src/tools/RefactorTool/rename/findSites.js'
import type { RenameInput, RenamePair } from 'src/tools/RefactorTool/rename/rename.js'
import type { MoveEntry } from 'src/tools/RefactorTool/move/files.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'

type RefactorOperation = 'rename' | 'move'

/** One entry of `moves`: a single move's fields. */
export type MoveInputEntry = { from?: string; symbol?: string; to: string }

export type RefactorInput = {
  operation: RefactorOperation
  symbol?: string
  from?: string
  to?: string
  moves?: readonly MoveInputEntry[]
  renames?: ReadonlyArray<{ symbol: string; to: string }>
  reexport?: boolean
  scope?: string
  mode?: 'apply' | 'preview'
  exclude?: string[]
  sitesToken?: string
  then?: readonly string[] | null
}

export type RefactorRequest =
  | { kind: 'rename'; rename: RenameInput }
  | ({ kind: 'moveFiles' } & MoveTarget)
  | ({ kind: 'moveDeclarations'; reexport: boolean } & DeclarationTarget)

/** What a file move moves: one `from` → `to`, or a batch. */
export type MoveTarget = { from: string; to: string } | { moves: MoveEntry[] }

/** One declaration move: the names, the file they leave (found when absent), the file they land in. */
export type DeclarationEntry = { symbols: string[]; from?: string; to: string }

/** What a declaration move moves: one entry, or a batch (a split: one source, several destinations). */
export type DeclarationTarget = DeclarationEntry | { entries: DeclarationEntry[] }

/** `symbol` lists several declarations the way `scope` lists globs. */
const LIST_SEPARATOR_RE = /[\s,]+/

/** A rename whose `symbol` is a path is a file move (see `classifyRefactorInput`). */
const PATH_LIKE_RE = /[/\\]|\.[A-Za-z0-9]+$/

export function symbolList(symbol: string): string[] {
  return symbol.split(LIST_SEPARATOR_RE).filter(Boolean)
}

function refuse(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

function blank(value: string | undefined): boolean {
  return value === undefined || value.trim() === ''
}

/** `symbol` as the list of declarations it names, or the refusal of a name that is not one. */
function declarationNames(symbol: string): string[] | { error: string } {
  const symbols = symbolList(symbol)
  const bad = symbols.find(name => !isValidIdentifier(name))
  if (bad !== undefined) {
    return refuse(
      `"${bad}" is not an identifier. \`symbol\` names the declarations to move (functions, classes, types), separated by commas; to move a file, leave \`symbol\` out and pass its path in \`from\`.`,
    )
  }
  return symbols
}

/** `moves`, each entry classified as a file move or a declaration move. */
function classifyMoves(input: RefactorInput): RefactorRequest | { error: string } {
  const moves = input.moves!
  if (moves.length === 0) return refuse('`moves` is empty: list each move as {"from": <path>, "to": <path>}.')
  if (input.symbol !== undefined || input.to !== undefined) {
    return refuse('`moves` lists every move, each with its own `to` (and `symbol` for declarations); leave the single `symbol`/`to` out.')
  }
  const declarations = moves.filter(entry => !blank(entry.symbol))
  if (declarations.length > 0 && declarations.length < moves.length) {
    return refuse(
      'one call moves files and declarations, not both: send the file moves ({"from", "to"}) in one call and the declaration moves ({"symbol", "from", "to"}) in another.',
    )
  }
  const defaultFrom = blank(input.from) ? undefined : input.from!.trim()
  if (declarations.length === 0) {
    if (defaultFrom !== undefined) {
      return refuse('a top-level `from` is the source of declaration moves; for file moves give each entry its own `from`.')
    }
    if (input.reexport !== undefined) {
      return refuse('`reexport` keeps a moved declaration exported from its old file, so it needs `symbol`.')
    }
    const files: MoveEntry[] = []
    for (const entry of moves) {
      if (blank(entry.from) || blank(entry.to)) return refuse('each file move in `moves` takes `from` (the file or directory) and `to`.')
      if (entry.from!.trim() === entry.to.trim()) return refuse(`\`from\` and \`to\` are the same path (${entry.from}).`)
      files.push({ from: entry.from!.trim(), to: entry.to.trim() })
    }
    return { kind: 'moveFiles', moves: files }
  }
  if (moves.length > 1 && input.exclude?.length) {
    return refuse(
      '`exclude` takes site ids from a preview of one move; in a batch each entry is planned on top of the ones before, so preview and exclude one declaration move at a time.',
    )
  }
  const entries: DeclarationEntry[] = []
  for (const entry of moves) {
    if (blank(entry.to)) return refuse('each declaration move in `moves` takes `symbol` and `to` (and `from`, or a top-level `from`).')
    const symbols = declarationNames(entry.symbol!)
    if ('error' in symbols) return symbols
    const from = blank(entry.from) ? defaultFrom : entry.from!.trim()
    entries.push({ symbols, ...(from !== undefined && { from }), to: entry.to.trim() })
  }
  const reexport = input.reexport === true
  return entries.length === 1 ? { kind: 'moveDeclarations', ...entries[0]!, reexport } : { kind: 'moveDeclarations', entries, reexport }
}

/** The options a rename carries beyond its pairs. */
function renameOptions(input: RefactorInput): Omit<RenameInput, 'symbol' | 'replacement' | 'pairs'> {
  return {
    ...(input.scope !== undefined && { scope: input.scope }),
    ...(input.mode !== undefined && { mode: input.mode }),
    ...(input.exclude !== undefined && { exclude: input.exclude }),
    ...(input.sitesToken !== undefined && { sitesToken: input.sitesToken }),
  }
}

/** `renames`: identifiers renamed in one write, each entry a single rename's `symbol` and `to`. */
function classifyRenames(input: RefactorInput): RefactorRequest | { error: string } {
  const renames = input.renames!
  if (renames.length === 0) return refuse('`renames` is empty: list each rename as {"symbol": <name>, "to": <new name>}.')
  if (input.symbol !== undefined || input.to !== undefined) {
    return refuse('`renames` lists every rename, each with its own `symbol` and `to`; leave the single `symbol`/`to` out.')
  }
  if (input.from !== undefined || input.reexport !== undefined) {
    return refuse('`from` and `reexport` belong to operation "move". Each rename takes `symbol` and `to`.')
  }
  const pairs: RenamePair[] = []
  for (const entry of renames) {
    if (blank(entry.symbol) || blank(entry.to)) {
      return refuse('each rename in `renames` takes `symbol` (the identifier) and `to` (its new name).')
    }
    pairs.push({ symbol: entry.symbol.trim(), replacement: entry.to.trim() })
  }
  const first = pairs[0]!
  return {
    kind: 'rename',
    rename: { symbol: first.symbol, replacement: first.replacement, ...(pairs.length > 1 && { pairs }), ...renameOptions(input) },
  }
}

/**
 * The request an input asks for, or the reason it cannot be one.
 *
 * `pathExists` makes one input forgiving: a `rename` whose `symbol` is not an
 * identifier but names an existing file is a file rename, which is a move.
 */
export function classifyRefactorInput(
  input: RefactorInput,
  pathExists: (path: string) => boolean,
): RefactorRequest | { error: string } {
  if (input.exclude?.length && !input.sitesToken) {
    return refuse(
      '`exclude` needs the `sitesToken` from the preview that produced those ids — site ids are only stable within one preview.',
    )
  }
  if (input.moves !== undefined) {
    if (input.operation !== 'move') return refuse('`moves` belongs to operation "move"; a list of renames is `renames`.')
    return classifyMoves(input)
  }
  if (input.renames !== undefined) {
    if (input.operation !== 'rename') return refuse('`renames` belongs to operation "rename"; a list of moves is `moves`.')
    return classifyRenames(input)
  }
  if (blank(input.to)) {
    return refuse('`to` is required: the new name for a rename, the destination path for a move.')
  }
  const to = input.to!.trim()

  if (input.operation === 'rename') {
    if (blank(input.symbol)) {
      return refuse('a rename takes `symbol` (the identifier) and `to` (its new name).')
    }
    const symbol = input.symbol!.trim()
    if (!isValidIdentifier(symbol) && PATH_LIKE_RE.test(symbol) && pathExists(symbol)) {
      return { kind: 'moveFiles', from: symbol, to }
    }
    if (input.from !== undefined || input.reexport !== undefined) {
      return refuse(
        '`from` and `reexport` belong to operation "move". A rename takes `symbol` and `to`; to move a file, use {"operation": "move", "from": <path>, "to": <path>}.',
      )
    }
    return {
      kind: 'rename',
      rename: { symbol, replacement: to, ...renameOptions(input) },
    }
  }

  if (!blank(input.symbol)) {
    const symbols = declarationNames(input.symbol!)
    if ('error' in symbols) return symbols
    return {
      kind: 'moveDeclarations',
      symbols,
      ...(!blank(input.from) && { from: input.from!.trim() }),
      to,
      reexport: input.reexport === true,
    }
  }
  if (input.reexport !== undefined) {
    return refuse('`reexport` keeps a moved declaration exported from its old file, so it needs `symbol`.')
  }
  if (blank(input.from)) {
    return refuse(
      'a move takes `from` (the file or directory to move) and `to` (where it goes). To move declarations instead, name them in `symbol`.',
    )
  }
  if (input.from!.trim() === to) {
    return refuse('`from` and `to` are the same path.')
  }
  return { kind: 'moveFiles', from: input.from!.trim(), to }
}
