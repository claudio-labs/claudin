// What a Refactor call asks for. Two verbs on one flat schema — `rename` an
// identifier, `move` a file, a directory or declarations — so every provider's
// strict-schema shim takes it, and the call reads like the request it serves.
// The schema lives in RefactorTool.ts; this module classifies a parsed input
// into the request each engine runs, and refuses one that names the wrong
// fields with the call it should have been.

import { isValidIdentifier } from 'src/tools/RefactorTool/rename/findSites.js'
import type { RenameInput } from 'src/tools/RefactorTool/rename/rename.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'

export type RefactorOperation = 'rename' | 'move'

export type RefactorInput = {
  operation: RefactorOperation
  symbol?: string
  from?: string
  to: string
  reexport?: boolean
  scope?: string
  mode?: 'apply' | 'preview'
  exclude?: string[]
  sitesToken?: string
  then?: readonly string[] | null
}

export type RefactorRequest =
  | { kind: 'rename'; rename: RenameInput }
  | { kind: 'moveFiles'; from: string; to: string }
  | { kind: 'moveDeclarations'; symbols: string[]; from?: string; to: string; reexport: boolean }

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
  if (blank(input.to)) {
    return refuse('`to` is required: the new name for a rename, the destination path for a move.')
  }

  if (input.operation === 'rename') {
    if (blank(input.symbol)) {
      return refuse('a rename takes `symbol` (the identifier) and `to` (its new name).')
    }
    const symbol = input.symbol!.trim()
    if (!isValidIdentifier(symbol) && PATH_LIKE_RE.test(symbol) && pathExists(symbol)) {
      return { kind: 'moveFiles', from: symbol, to: input.to.trim() }
    }
    if (input.from !== undefined || input.reexport !== undefined) {
      return refuse(
        '`from` and `reexport` belong to operation "move". A rename takes `symbol` and `to`; to move a file, use {"operation": "move", "from": <path>, "to": <path>}.',
      )
    }
    return {
      kind: 'rename',
      rename: {
        symbol,
        replacement: input.to.trim(),
        ...(input.scope !== undefined && { scope: input.scope }),
        ...(input.mode !== undefined && { mode: input.mode }),
        ...(input.exclude !== undefined && { exclude: input.exclude }),
        ...(input.sitesToken !== undefined && { sitesToken: input.sitesToken }),
      },
    }
  }

  if (!blank(input.symbol)) {
    const symbols = symbolList(input.symbol!)
    const bad = symbols.find(name => !isValidIdentifier(name))
    if (bad !== undefined) {
      return refuse(
        `"${bad}" is not an identifier. \`symbol\` names the declarations to move (functions, classes, types), separated by commas; to move a file, leave \`symbol\` out and pass its path in \`from\`.`,
      )
    }
    return {
      kind: 'moveDeclarations',
      symbols,
      ...(!blank(input.from) && { from: input.from!.trim() }),
      to: input.to.trim(),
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
  if (input.from!.trim() === input.to.trim()) {
    return refuse('`from` and `to` are the same path.')
  }
  return { kind: 'moveFiles', from: input.from!.trim(), to: input.to.trim() }
}
