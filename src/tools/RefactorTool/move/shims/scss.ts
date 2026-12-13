// Sass and CSS: a stylesheet stub at the old path hands the new one on. Sass
// forwards its members (`@forward`, which an `@import` of the stub also sees);
// plain CSS imports it. The stub names it the way Sass resolves a module:
// without the partial's `_` and the extension.

import { basename, dirname, join } from 'path'

import { relativeFromStub } from 'src/tools/RefactorTool/move/shims/relative.js'
import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const STYLE_RE = /\.(?:scss|sass|css)$/
const SASS_RE = /\.(?:scss|sass)$/
const PARTIAL_PREFIX_RE = /^_/

/** A Sass module's name: its path without the partial's `_` and without the extension. */
function moduleName(path: string): string {
  return join(dirname(path), basename(path).replace(PARTIAL_PREFIX_RE, '').replace(SASS_RE, ''))
}

export const scssShim: ShimRow = {
  id: 'scss',

  appliesTo(path: string): boolean {
    return STYLE_RE.test(path)
  },

  shim({ move, importers }) {
    const quote = importers.find(importer => importer.quote !== '')?.quote ?? "'"
    if (!SASS_RE.test(move.to)) {
      return { content: `@import ${quote}${relativeFromStub(move.from, move.to)}${quote};\n`, says: 'imports' }
    }
    const spec = `${quote}${relativeFromStub(move.from, moduleName(move.to))}${quote}`
    // The indented syntax has no semicolons.
    return { content: move.from.endsWith('.sass') ? `@forward ${spec}\n` : `@forward ${spec};\n`, says: 'forwards' }
  },
}
