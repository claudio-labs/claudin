// Go: a package directory that moved leaves a stub package at its old import
// path, under its old package name, aliasing what it exported: `type T =
// moved.T` (methods come with the alias), `const C = moved.C`, and `var F =
// moved.F` for a function. A variable cannot be aliased — a `var V =
// moved.V` is a copy, and writes to one never reach the other — nor can a
// generic function or type without instantiating it, nor an API that changes
// with build tags; such a package has its importers rewritten.

import { basename, dirname, join, relative, sep } from 'path'

import { maskSourceForLang, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type { ShimRow } from 'src/tools/RefactorTool/move/shims/types.js'
import type { MoveContext } from 'src/tools/RefactorTool/references/types.js'

const GO_FILE_RE = /\.go$/
const TEST_FILE_RE = /_test\.go$/
const PACKAGE_RE = /^[ \t]*package[ \t]+([A-Za-z_]\w*)/m
const BUILD_TAG_RE = /^\/\/(?:go:build|[ \t]*\+build)\b/m
const EXPORTED_RE = /^[A-Z]/
/**
 * A type parameter list after the name: `[T any]`, `[K, V any]`. Not an
 * array or slice type, whose bracket holds nothing, a length or a constant
 * (`type IDs []string`, `type Buf [Size]byte`).
 */
const GENERIC_RE = /^(?:type|func)[ \t]+\w+[ \t]*\[[ \t]*[A-Za-z_]\w*(?:[ \t]*,|[ \t]+[^\]\s])/
const RECEIVER_RE = /^func[ \t]*\(/
/** A top-level `const`/`var`: one spec, or the `(` of a group. */
const VALUE_DECL_RE = /^(const|var)[ \t]+(\()?/gm
const LEADING_NAME_RE = /^[ \t]*([A-Za-z_]\w*)/
const NAME_THEN_TYPE_RE = /^[ \t]*[A-Za-z_]\w*[ \t]+\S/

type Api = { types: string[]; consts: string[]; funcs: string[]; vars: string[]; generic: string[] }

/** `A, B int = 1, 2` → A, B: the identifiers before the type or the `=`. */
function specNames(spec: string): string[] {
  const names: string[] = []
  for (const part of spec.split('=')[0]!.split(',')) {
    const name = LEADING_NAME_RE.exec(part)?.[1]
    if (!name) break
    names.push(name)
    if (NAME_THEN_TYPE_RE.test(part)) break
  }
  return names
}

/** The names a top-level `const`/`var` of the masked text binds, by keyword; a group is read to its `)`. */
function valueNames(masked: string): Array<{ keyword: 'const' | 'var'; name: string }> {
  const out: Array<{ keyword: 'const' | 'var'; name: string }> = []
  for (const match of masked.matchAll(VALUE_DECL_RE)) {
    const keyword = match[1] as 'const' | 'var'
    const start = match.index + match[0].length
    if (!match[2]) {
      const end = masked.indexOf('\n', start)
      for (const name of specNames(masked.slice(start, end < 0 ? masked.length : end))) out.push({ keyword, name })
      continue
    }
    let depth = 1
    let end = start
    for (; end < masked.length && depth > 0; end++) {
      if (masked[end] === '(') depth++
      else if (masked[end] === ')') depth--
    }
    for (const line of masked.slice(start, end - 1).split('\n')) {
      for (const name of specNames(line)) out.push({ keyword, name })
    }
  }
  return out
}

function apiOf(texts: readonly string[]): Api {
  const api: Api = { types: [], consts: [], funcs: [], vars: [], generic: [] }
  for (const text of texts) {
    for (const entry of scanSymbols(text, 'go')) {
      if (entry.depth !== 0 || !EXPORTED_RE.test(entry.name) || RECEIVER_RE.test(entry.signature)) continue
      if (GENERIC_RE.test(entry.signature)) api.generic.push(entry.name)
      else if (entry.signature.startsWith('type')) api.types.push(entry.name)
      else if (entry.signature.startsWith('func')) api.funcs.push(entry.name)
    }
    for (const { keyword, name } of valueNames(maskSourceForLang(text, 'go') ?? text)) {
      if (EXPORTED_RE.test(name)) (keyword === 'const' ? api.consts : api.vars).push(name)
    }
  }
  return api
}

/** The directory holding the go.mod a package belongs to. */
function moduleRoot(dir: string, ctx: MoveContext): string | null {
  for (let current = dir; ; current = dirname(current)) {
    if (ctx.readConfig(join(current, 'go.mod')) !== null) return current
    if (current === ctx.root || dirname(current) === current) return null
  }
}

const slashed = (path: string): string => path.split(sep).join('/')

export const goShim: ShimRow = {
  id: 'go',

  appliesTo(path: string, ctx: MoveContext): boolean {
    return ctx.moves.some(move => dirname(move.from) === path && GO_FILE_RE.test(move.from))
  },

  shim({ move, importers, ctx }) {
    const files = ctx.moves.filter(file => dirname(file.from) === move.from && GO_FILE_RE.test(file.from) && !TEST_FILE_RE.test(file.from))
    const texts = files.map(file => ctx.readConfig(file.from) ?? '')
    if (texts.some(text => BUILD_TAG_RE.test(text))) return { cannot: 'its files build per platform, so no one stub fits every build' }
    const pkg = texts.map(text => PACKAGE_RE.exec(maskSourceForLang(text, 'go') ?? text)?.[1]).find(Boolean)
    if (!pkg || pkg === 'main') return { cannot: 'a main package is not imported' }
    const modRoot = moduleRoot(move.from, ctx)
    const written = importers[0]?.written
    const oldRel = modRoot ? slashed(relative(modRoot, move.from)) : null
    if (!modRoot || !written || !oldRel || !written.endsWith(oldRel)) return { cannot: 'its import path does not follow its go.mod' }
    const newPath = `${written.slice(0, written.length - oldRel.length)}${slashed(relative(modRoot, move.to))}`
    const api = apiOf(texts)
    if (api.vars.length > 0) return { cannot: `it exports variables (${api.vars.join(', ')}), which an alias would copy` }
    if (api.generic.length > 0) return { cannot: `it exports generic ${api.generic.join(', ')}, which an alias would have to instantiate` }
    const lines = [
      ...api.types.map(name => `type ${name} = moved.${name}`),
      ...api.consts.map(name => `const ${name} = moved.${name}`),
      ...api.funcs.map(name => `var ${name} = moved.${name}`),
    ]
    if (lines.length === 0) return { cannot: 'it exports nothing an alias could keep' }
    return {
      content: `package ${pkg}\n\nimport moved "${newPath}"\n\n${lines.join('\n')}\n`,
      says: 'aliases',
      path: join(move.from, `${basename(move.from)}.go`),
    }
  },
}
