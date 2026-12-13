// Python: a stub module at the old path imports everything from the new one.
// `import *` leaves out what a module keeps private (a `_name`, or a name its
// `__all__` does not list), so the stub imports those by name, and imports
// `__all__` itself when there is one, so a star import of the old module still
// takes what it did. The new module is named the way the importers named the
// old one: relatively when every one of them did, absolutely otherwise.
//
// Module strings (`mock.patch("a.b.f")`) are rewritten to the new module — a
// patch must reach the code — so what the stub cannot carry is an attribute
// assigned through the old module: that rebinds the stub's name only.

import { dirname } from 'path'

import { maskSourceForLang, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import {
  dottedName,
  modulePathOf,
  moveIndex,
  packageRootOf,
  relativeName,
  rootsFor,
} from 'src/tools/RefactorTool/references/names/python.js'
import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const PY_RE = /\.pyi?$/
const ASSIGNMENT_RE = /^([A-Za-z_]\w*)[ \t]*(?::[^=\n]*)?=(?!=)/gm
const ALL_RE = /^__all__[ \t]*(?::[^=\n]*)?=[ \t]*[[(]([^\])]*)[\])]/m
const STRING_RE = /(['"])([A-Za-z_]\w*)\1/g
const DUNDER_RE = /^__\w+__$/

/** The top-level names of a module: its functions, classes and assignments. */
function topLevelNames(text: string): Set<string> {
  const names = new Set(scanSymbols(text, 'python').filter(entry => entry.depth === 0).map(entry => entry.name))
  const masked = maskSourceForLang(text, 'python') ?? text
  for (const match of masked.matchAll(ASSIGNMENT_RE)) names.add(match[1]!)
  return names
}

/** What `from m import *` leaves behind: names outside `__all__`, or private ones when it has none. */
function starMisses(text: string): { names: string[]; hasAll: boolean } {
  const names = [...topLevelNames(text)].filter(name => !DUNDER_RE.test(name))
  const all = ALL_RE.exec(text)
  if (!all) return { names: names.filter(name => name.startsWith('_')), hasAll: false }
  const listed = new Set([...all[1]!.matchAll(STRING_RE)].map(match => match[2]!))
  return { names: names.filter(name => !listed.has(name)), hasAll: true }
}

export const pythonShim: ShimRow = {
  id: 'python',

  appliesTo(path: string): boolean {
    return PY_RE.test(path)
  },

  shim({ move, importers, text, ctx }) {
    const index = moveIndex(ctx)
    const roots = rootsFor(move.from, index)
    const target = modulePathOf(move.to)
    const relativeOnly = importers.length > 0 && importers.every(importer => importer.written.startsWith('.'))
    const relativeSpelling = relativeName(dirname(move.from), target, packageRootOf(dirname(move.from), roots, index))
    const name = (relativeOnly ? relativeSpelling : null) ?? dottedName(target, roots) ?? relativeSpelling
    if (name === null) return { cannot: 'its new place has no module name under an import root' }
    const lines = [`from ${name} import *  # noqa: F401,F403`]
    const misses = starMisses(text ?? '')
    if (misses.names.length > 0) {
      lines.push(`from ${name} import ${misses.names.sort().map(n => `${n} as ${n}`).join(', ')}  # noqa: F401`)
    }
    if (misses.hasAll) lines.push(`from ${name} import __all__ as __all__  # noqa: F401`)
    return {
      content: `${lines.join('\n')}\n`,
      says: 're-exports',
      note: 'an attribute assigned through the old module changes the stub only',
    }
  },
}
