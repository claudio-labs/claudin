// `reexport` on a file move: keep each moved file importable at its old path,
// so the files that import it there need no change. The rule is one: an
// import rewrite in a file that stays is dropped when every moved file it
// reaches got an alias — a stub from its language's row (this table), or the
// module tree's own (a name adapter's structural pass, `scan.aliased`). Every
// other rewrite is kept: a path string, a doc mention, a moved file's own
// imports, and a mock or augmentation, which act on the module they name.
//
// A stub goes only where a staying file imports the moved file: nothing is
// left behind for a file nobody reached by its old path.

import { relative } from 'path'

import { cShim } from 'src/tools/RefactorTool/move/shims/c.js'
import { dartShim } from 'src/tools/RefactorTool/move/shims/dart.js'
import { goShim } from 'src/tools/RefactorTool/move/shims/go.js'
import { javaShim, kotlinShim, scalaShim } from 'src/tools/RefactorTool/move/shims/jvm.js'
import { luaShim } from 'src/tools/RefactorTool/move/shims/lua.js'
import { phpShim } from 'src/tools/RefactorTool/move/shims/php.js'
import { pythonShim } from 'src/tools/RefactorTool/move/shims/python.js'
import { rubyShim } from 'src/tools/RefactorTool/move/shims/ruby.js'
import { scssShim } from 'src/tools/RefactorTool/move/shims/scss.js'
import { shellShim } from 'src/tools/RefactorTool/move/shims/shell.js'
import { typescriptShim } from 'src/tools/RefactorTool/move/shims/typescript.js'
import type { ShimImporter, ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'
import type { ReferenceScan } from 'src/tools/RefactorTool/references/index.js'
import type { CreatedFile, MoveContext, ReferenceEdit } from 'src/tools/RefactorTool/references/types.js'

export const SHIM_ROWS: readonly ShimRow[] = [
  typescriptShim,
  pythonShim,
  goShim,
  cShim,
  rubyShim,
  luaShim,
  shellShim,
  dartShim,
  scssShim,
  phpShim,
  kotlinShim,
  scalaShim,
  javaShim,
]

export type ShimOutcome = {
  /** The scan's edits, less the import rewrites a shim makes unnecessary. */
  edits: ReferenceEdit[]
  /** The stubs, written at the old paths after the moves. */
  stubs: CreatedFile[]
  /** For the result: what keeps each old path importable, and what could not. */
  lines: string[]
}

const QUOTES = new Set(['"', "'", '`'])

function display(path: string, root: string): string {
  const rel = relative(root, path)
  return rel && !rel.startsWith('..') ? rel : path
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

/**
 * In a repair the old paths are already free (`from` gone is what makes it
 * one), so a stub lands there as it does after a move; the commit refuses one
 * whose path was taken in between.
 */
export function applyShims(scan: ReferenceScan, ctx: MoveContext, rows: readonly ShimRow[] = SHIM_ROWS): ShimOutcome {
  const moved = new Set(ctx.moves.map(move => move.from))
  const staysImport = (edit: ReferenceEdit): boolean =>
    edit.kind === 'import' && edit.targets !== undefined && edit.targets.length > 0 && !moved.has(edit.file)

  const importersOf = new Map<string, ReferenceEdit[]>()
  for (const edit of scan.edits) {
    if (!staysImport(edit)) continue
    for (const target of edit.targets!) importersOf.set(target, [...(importersOf.get(target) ?? []), edit])
  }

  const aliased = new Set(scan.aliased)
  const stubs: CreatedFile[] = []
  const kept: string[] = []
  const rewritten: string[] = []
  for (const target of [...new Set([...importersOf.keys(), ...scan.aliased])].sort()) {
    const to = ctx.destinationOf.get(target) ?? ctx.movedDirs.get(target)
    if (to === undefined) continue
    const edits = importersOf.get(target) ?? []
    const files = new Set(edits.map(edit => edit.file)).size
    if (aliased.has(target)) {
      kept.push(`  ${display(target, ctx.root)} → ${display(to, ctx.root)}: its old module path still resolves (${plural(files, 'importer')} left as they are)`)
      continue
    }
    const row = rows.find(candidate => candidate.appliesTo(target, ctx))
    if (!row) {
      rewritten.push(`  ${display(target, ctx.root)}: nothing in its language stands in for a moved file; ${plural(files, 'importer')} rewritten`)
      continue
    }
    const importers: ShimImporter[] = edits.map(edit => {
      const before = scan.sources.get(edit.file)?.[edit.offset - 1] ?? ''
      return { file: edit.file, written: edit.before, quote: QUOTES.has(before) ? before : '' }
    })
    const result = row.shim({ move: { from: target, to }, importers, text: ctx.readConfig(target), ctx })
    if ('cannot' in result) {
      rewritten.push(`  ${display(target, ctx.root)}: ${result.cannot}; ${plural(files, 'importer')} rewritten`)
      continue
    }
    stubs.push({ absPath: result.path ?? target, content: result.content })
    aliased.add(target)
    kept.push(
      `  ${display(result.path ?? target, ctx.root)} ${result.says} ${display(to, ctx.root)} (${plural(files, 'importer')} left as they are${
        result.note ? `; ${result.note}` : ''
      })`,
    )
  }

  const lines: string[] = []
  if (kept.length > 0) lines.push('Kept the old paths importable:', ...kept)
  if (rewritten.length > 0) lines.push('Rewritten anyway — no alias for these in their language:', ...rewritten)
  return {
    edits: scan.edits.filter(edit => !(staysImport(edit) && edit.targets!.every(target => aliased.has(target)))),
    stubs,
    lines,
  }
}
