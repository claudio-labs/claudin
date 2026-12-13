// PHP: a class file under PSR-4 leaves a stub at its old path that aliases the
// class from its new namespace — the autoloader finds the stub by the old
// name, and `::class` loads the new file. A stub included by path loads the
// class the same way. A file with no class of its name (functions, a config
// array) is included by path: its stub includes the new file and returns what
// it returns; included by namespace, its functions cannot be aliased, and its
// importers are rewritten.

import { basename, dirname, extname, relative } from 'path'

import { scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import { composerFor, namespaceOf } from 'src/tools/RefactorTool/references/names/php.js'
import { relativeFromStub } from 'src/tools/RefactorTool/move/shims/relative.js'
import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const PHP_RE = /\.php$/
const CLASS_KINDS = new Set(['class', 'interface', 'trait', 'enum'])

export const phpShim: ShimRow = {
  id: 'php',

  appliesTo(path: string): boolean {
    return PHP_RE.test(path)
  },

  shim({ move, importers, text, ctx }) {
    const stem = basename(move.from, extname(move.from))
    const declaresClass = scanSymbols(text ?? '', 'php').some(entry => entry.depth === 0 && entry.name === stem && CLASS_KINDS.has(entry.kind))
    if (declaresClass) {
      const rel = (path: string): string => relative(ctx.root, path) || '.'
      const composer = composerFor(dirname(move.from), ctx, rel)
      const roots = composer && 'roots' in composer ? composer.roots : []
      const oldNs = namespaceOf(dirname(move.from), roots)
      const newNs = namespaceOf(dirname(move.to), roots)
      if (oldNs !== null && newNs !== null) {
        const newName = [...newNs, basename(move.to, extname(move.to))].join('\\')
        const oldName = [...oldNs, stem].join('\\')
        return { content: `<?php\n\nclass_alias(\\${newName}::class, '${oldName}');\n`, says: 'aliases' }
      }
    }
    if (importers.some(importer => importer.written.endsWith('.php'))) {
      return { content: `<?php\n\nreturn require_once __DIR__ . '/${relativeFromStub(move.from, move.to)}';\n`, says: 'includes' }
    }
    return { cannot: 'PHP cannot alias a function or a constant into another namespace' }
  },
}
