// Ruby: a stub at the old path requires the new file relative to itself, so it
// works however its importers reached the old one (`require_relative`, or
// `require` through the load path): Ruby records the loaded file by its
// absolute path, and loads it once either way.

import { relativeFromStub } from 'src/tools/RefactorTool/move/shims/relative.js'
import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const RUBY_RE = /\.rb$/

export const rubyShim: ShimRow = {
  id: 'ruby',

  appliesTo(path: string): boolean {
    return RUBY_RE.test(path)
  },

  shim({ move, importers }) {
    const quote = importers.find(importer => importer.quote !== '')?.quote ?? "'"
    const rel = relativeFromStub(move.from, move.to.replace(RUBY_RE, ''))
    return { content: `require_relative ${quote}${rel}${quote}\n`, says: 'requires' }
  },
}
