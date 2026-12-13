// Lua: a stub at the old path returns the new module. A module is named under
// the root its importers' name reached the old file from (`require("a.b")` is
// a/b.lua under that root), so the new name is the new file under the same
// root; one outside it, or not a valid name, has its importers rewritten.

import { relative, sep } from 'path'

import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const LUA_RE = /\.lua$/
const INIT_RE = /[/\\]init\.lua$/
const NAME_SEPARATOR_RE = /[./]/
const SEGMENT_RE = /^[A-Za-z_][\w-]*$/

/** The module path of a file: its stem, or its directory for an `init.lua`. */
function stemOf(file: string): string {
  return INIT_RE.test(file) ? file.replace(INIT_RE, '') : file.replace(LUA_RE, '')
}

export const luaShim: ShimRow = {
  id: 'lua',

  appliesTo(path: string): boolean {
    return LUA_RE.test(path)
  },

  shim({ move, importers, ctx }) {
    const named = importers.find(importer => importer.written !== '' && !importer.written.endsWith('.lua'))
    if (!named) return { cannot: 'its importers name it by path, which a module cannot stand in for' }
    const oldStem = stemOf(move.from)
    const segments = named.written.split(NAME_SEPARATOR_RE)
    const suffix = segments.join(sep)
    if (!oldStem.endsWith(`${sep}${suffix}`)) return { cannot: `the name ${named.written} does not end its old path` }
    const root = oldStem.slice(0, oldStem.length - suffix.length - 1)
    const rel = relative(root, stemOf(move.to))
    const parts = rel.split(sep)
    if (rel.startsWith('..') || !parts.every(part => SEGMENT_RE.test(part))) {
      return { cannot: `its new place is not a module under ${relative(ctx.root, root) || '.'}` }
    }
    const name = parts.join(named.written.includes('/') ? '/' : '.')
    const quote = named.quote || '"'
    return { content: `return require(${quote}${name}${quote})\n`, says: 'requires' }
  },
}
