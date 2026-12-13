// C/C++: a header stub at the old path includes the new one. A quoted include
// searches the including file's directory first, so the stub names the new
// header from its own directory, whatever base its importers used.

import { relativeFromStub } from 'src/tools/RefactorTool/move/shims/relative.js'
import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const HEADER_RE = /\.(?:h|hh|hpp|hxx|h\+\+|inl|ipp|tpp)$/i

export const cShim: ShimRow = {
  id: 'c',

  appliesTo(path: string): boolean {
    return HEADER_RE.test(path)
  },

  shim({ move }) {
    return { content: `#include "${relativeFromStub(move.from, move.to)}"\n`, says: 'includes' }
  },
}
