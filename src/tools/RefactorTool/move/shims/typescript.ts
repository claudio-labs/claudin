// TS/JS: a stub at the old path re-exports the new one. `export *` hands on
// every named export (types included) but not `default`, so a module with a
// default export gets the second line; a CommonJS module is required and
// handed on whole, a TypeScript `export =` module imported and assigned. The
// stub names the new file the way its importers named the old one: with
// `.js`, `.ts`, or no extension.
//
// A mock, a `declare module` and a `/// <reference path>` are never left on a
// stub — they act on the module they name (rules.ts `followsMove`) — so they
// follow the move, and a mock still reaches code that imports either path.

import { dirname, relative, sep } from 'path'

import { detectOutlineLangFromPath, maskSourceForLang } from 'src/tools/shared/codeOutline/scanSymbols.js'
import {
  type ExtensionStyle,
  extensionStyleOf,
  moduleExports,
  relativeSpecifier,
} from 'src/tools/RefactorTool/declarations/adapters/typescript.js'
import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'

const TS_JS_RE = /\.(?:[cm]?[jt]sx?)$/
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/
const COMMONJS_RE = /(?<![\p{L}\p{N}_$.])(?:module\s*\.\s*exports\b|exports\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*\s*=(?!=))/u
const EXPORT_ASSIGN_RE = /(?<![\p{L}\p{N}_$.])export\s*=(?!=)/u
const ES_SYNTAX_RE = /(?<![\p{L}\p{N}_$.])(?:import|export)(?![\p{L}\p{N}_$])/u
const SEMICOLON_LINE_RE = /;[ \t]*$/m

/** `to` as the stub at `from` imports it: a declaration file by its module name, the rest by `style`. */
function stubSpecifier(from: string, to: string, style: ExtensionStyle): string {
  if (!DECLARATION_FILE_RE.test(to)) return relativeSpecifier(from, to, style)
  const stem = to.replace(DECLARATION_FILE_RE, '')
  const rel = relative(dirname(from), stem).split(sep).join('/')
  const spec = rel.startsWith('.') ? rel : `./${rel}`
  return style === 'none' ? spec : `${spec}.js`
}

export const typescriptShim: ShimRow = {
  id: 'typescript',

  appliesTo(path: string): boolean {
    return TS_JS_RE.test(path)
  },

  shim({ move, importers, text }) {
    const style = extensionStyleOf(importers.map(importer => importer.written)) ?? 'js'
    const quote = importers.find(importer => importer.quote !== '')?.quote ?? "'"
    const spec = `${quote}${stubSpecifier(move.from, move.to, style)}${quote}`
    const lang = detectOutlineLangFromPath(move.from) ?? 'typescript'
    const source = text ?? ''
    const masked = maskSourceForLang(source, lang) ?? source
    const semi = SEMICOLON_LINE_RE.test(masked) ? ';' : ''
    const says = 're-exports'
    if (EXPORT_ASSIGN_RE.test(masked)) {
      return { content: `import m = require(${spec})${semi}\nexport = m${semi}\n`, says }
    }
    if (COMMONJS_RE.test(masked) && !ES_SYNTAX_RE.test(masked)) {
      return { content: `module.exports = require(${spec})${semi}\n`, says }
    }
    const lines = [`export * from ${spec}${semi}`]
    if (moduleExports(source, lang).names.has('default')) lines.push(`export { default } from ${spec}${semi}`)
    return { content: `${lines.join('\n')}\n`, says }
  },
}
