// Dart: a library stub at the old path exports the new one, so an import of
// either names the same declarations. A `part of` file is not a library — its
// `part` directive must follow it — so its importers are rewritten.

import { relativeFromStub } from 'src/tools/RefactorTool/move/shims/relative.js'
import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const DART_RE = /\.dart$/
const PART_OF_RE = /^[ \t]*part[ \t]+of\b/m

export const dartShim: ShimRow = {
  id: 'dart',

  appliesTo(path: string): boolean {
    return DART_RE.test(path)
  },

  shim({ move, importers, text }) {
    if (text !== null && PART_OF_RE.test(text)) return { cannot: 'a `part of` file belongs to its library, which names it by path' }
    const quote = importers.find(importer => importer.quote !== '')?.quote ?? "'"
    return { content: `export ${quote}${relativeFromStub(move.from, move.to)}${quote};\n`, says: 'exports' }
  },
}
