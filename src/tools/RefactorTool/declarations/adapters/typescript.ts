// TypeScript and JavaScript imports for a declaration move. The engine cut the
// blocks; this decides what the three sides need to keep compiling:
//
//   - the destination imports what the moved code used, each specifier
//     re-spelled from where the code lands (spelling.ts asks the file-move
//     resolvers, so relative stays relative and an alias stays an alias), and
//     imports from the source what stayed there, exporting it if it was not;
//   - the source drops the imports only the moved code used, and imports back
//     (or, with `reexport`, re-exports) the moved names it still needs;
//   - every other file importing a moved name from the source is pointed at
//     the destination; a statement mixing moved and staying names is split.
//
// Statements are read off the string/comment mask, not a parser: TypeScript 7
// has no compiler API to ask. Which file a specifier names is never guessed
// here either — the resolvers answer it, by the edit they would make if that
// file moved. What cannot be rewritten with certainty (a namespace or default
// import read through, a mock of the source, a dynamic import) is listed.

import { basename, dirname, extname, join, relative, sep } from 'path'

import type { SymbolEntry, OutlineLang } from 'src/tools/shared/codeOutline/types.js'
import { maskSourceForLang, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { applyEdits, type FileEdit } from 'src/tools/RefactorTool/plan.js'
import type {
  DeclarationAdapter,
  DeclarationPlan,
  DeclarationPlanParams,
} from 'src/tools/RefactorTool/declarations/types.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'
import { editWithin, namedPaths, respell } from 'src/tools/RefactorTool/declarations/adapters/spelling.js'
import {
  type AliasConfig,
  type AliasMatch,
  aliasMatches,
  type ConfigReader,
  nearestAliasConfig,
  specifierThroughAlias,
} from 'src/tools/RefactorTool/references/tsconfig.js'
import type { CandidateFile, ReferenceEdit, SkippedReference } from 'src/tools/RefactorTool/references/types.js'

const TS_LANGS: ReadonlySet<OutlineLang> = new Set<OutlineLang>(['typescript', 'javascript'])
const TYPE_KINDS: ReadonlySet<string> = new Set(['type', 'interface'])

const IDENT = '[\\p{L}_$][\\p{L}\\p{N}_$]*'
const IDENTIFIER_RE = new RegExp(`(?<![\\p{L}\\p{N}_$])${IDENT}`, 'gu')
const WORD_AT_RE = new RegExp(IDENT, 'uy')
const KEYWORD_RE = /(?<![\p{L}\p{N}_$.])(import|export)(?![\p{L}\p{N}_$])/gu
/** One entry of `{ … }`, on the mask: `[type] name [as alias]`. */
const ITEM_RE = new RegExp(`^(?:(type)\\s+(?=${IDENT}))?(${IDENT})(?:\\s+as\\s+(${IDENT}))?$`, 'u')
/** `obj.prop` / `obj?.prop`, for a namespace or default import read through. */
const MEMBER_RE = new RegExp(`(?<![\\p{L}\\p{N}_$.])(${IDENT})\\s*\\??\\.\\s*(${IDENT})`, 'gu')
const EXPORTED_RE = /^export\s/
const EXPORT_DEFAULT_RE = /^export\s+default\b/
const DEFAULT_EXPORT_STATEMENT_RE = /(?<![\p{L}\p{N}_$.])export\s+default(?![\p{L}\p{N}_$])/u
const EXPORT_DEFAULT_NAME_RE = new RegExp(`(?<![\\p{L}\\p{N}_$.])export\\s+default\\s+(${IDENT})\\s*(?:;|$)`, 'gmu')
const COMMONJS_RE = /(?<![\p{L}\p{N}_$.])(?:module\s*\.\s*exports\b|exports\s*\.\s*[\p{L}_$][\p{L}\p{N}_$]*\s*=(?!=)|export\s*=(?!=))/u
const DIRECTIVE_LINE_RE = /^\s*(['"])use [^'"\n]*\1\s*;?\s*$/
const SEMICOLON_LINE_RE = /;[ \t]*$/m
const INDENT_RE = /^[ \t]*/
const WHITESPACE_RE = /\s/
const TRAILING_NEWLINE_RE = /\n$/
const LEADING_NEWLINES_RE = /^\n+/
const BLANK_RUN_RE = /\n{3,}/
const BLANK_RUNS_RE = /\n{3,}/g
const TRAILING_NEWLINES_RE = /\n*$/
/** A `/* eslint-disable x *\/` and its `eslint-enable` with nothing but blank lines between. */
const EMPTY_LINT_PAIR_RE =
  /^[ \t]*\/\*\s*eslint-disable(?![-\w])\s*([^*]*?)\s*\*\/[ \t]*\n(?:[ \t]*\n)*[ \t]*\/\*\s*eslint-enable(?![-\w])\s*\1\s*\*\/[ \t]*\n/gm
const JS_EXT_RE = /^\.[mc]?jsx?$/
const TS_EXT_RE = /^\.[mc]?tsx?$/
const MOCK_LEAD_RE = /(?:mock\.module|jest\.\w+|vi\.\w+)\s*\(\s*$/
const DYNAMIC_IMPORT_LEAD_RE = /(?<![\w$.])import\s*\(\s*$/
const REQUIRE_LEAD_RE = /(?<![\w$.])require(?:\.resolve)?\s*\(\s*$/
const DECLARE_MODULE_LEAD_RE = /(?<![\w$.])declare\s+module\s*$/
const LEAD_CHARS = 200

/** `.ts` imports as `.js` once compiled; the `m`/`c` variants keep their flavour. */
const EMITTED_EXTENSION: Readonly<Record<string, string>> = { '.ts': '.js', '.tsx': '.js', '.mts': '.mjs', '.cts': '.cjs' }
/** Extensions a bundler or `moduleResolution: bundler` lets a specifier leave out. */
const OMITTABLE_EXTENSIONS: ReadonlySet<string> = new Set(['.ts', '.tsx', '.js', '.jsx'])
/** What a TypeScript specifier may leave off the file it names. */
const MODULE_SUFFIXES = ['', '.ts', '.tsx', '.d.ts', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.jsx']

// ---------------------------------------------------------------------------
// Specifier spelling where no import exists to re-spell
// ---------------------------------------------------------------------------

/** How a file's relative specifiers end: `./x.js`, `./x.ts` or `./x`. */
export type ExtensionStyle = 'js' | 'ts' | 'none'

/** The style most of `specs` end in; null when none ends in a code extension or none at all. */
function styleOf(specs: readonly string[]): ExtensionStyle | null {
  let js = 0
  let ts = 0
  let none = 0
  for (const spec of specs) {
    const ext = extname(spec)
    if (JS_EXT_RE.test(ext)) js++
    else if (TS_EXT_RE.test(ext)) ts++
    else if (ext === '') none++
  }
  if (js + ts + none === 0) return null
  if (js >= ts && js >= none) return 'js'
  return none >= ts ? 'none' : 'ts'
}

function isDotRelative(spec: string): boolean {
  return spec.startsWith('./') || spec.startsWith('../')
}

/**
 * The style most of `specs` use: relative ones first, then any ending in a
 * code extension (an alias like `src/x.js`); null when none tells.
 */
export function extensionStyleOf(specs: readonly string[]): ExtensionStyle | null {
  const relativeSpecs = specs.filter(isDotRelative)
  if (relativeSpecs.length > 0) return styleOf(relativeSpecs)
  return styleOf(specs.filter(spec => JS_EXT_RE.test(extname(spec)) || TS_EXT_RE.test(extname(spec))))
}

/** A specifier naming a file by its real extension (`x.ts`), ending the way `style` says. */
function withExtensionStyle(spec: string, style: ExtensionStyle): string {
  if (style === 'ts') return spec
  const ext = extname(spec)
  const stem = spec.slice(0, spec.length - ext.length)
  if (style === 'none' && OMITTABLE_EXTENSIONS.has(ext)) return stem
  return `${stem}${EMITTED_EXTENSION[ext] ?? ext}`
}

/** `toFile` as `fromFile` would import it with a relative specifier in `style`. */
export function relativeSpecifier(fromFile: string, toFile: string, style: ExtensionStyle): string {
  const rel = relative(dirname(fromFile), toFile).split(sep).join('/')
  return withExtensionStyle(isDotRelative(rel) ? rel : `./${rel}`, style)
}

/** What spelling through an alias reads: the tsconfig chain, and which files exist. */
type AliasWorld = {
  reader: ConfigReader
  memo: Map<string, AliasConfig | null>
  fileExists(absPath: string): boolean
}

function existsAsModule(path: string, fileExists: (absPath: string) => boolean): boolean {
  const ext = extname(path)
  const stems = JS_EXT_RE.test(ext) ? [path, path.slice(0, path.length - ext.length)] : [path]
  return stems.some(stem => MODULE_SUFFIXES.some(suffix => fileExists(`${stem}${suffix}`)))
}

/**
 * How a file whose imports are `specs` names an in-project module: relative
 * when one of them is relative; through its tsconfig alias when one of them
 * reaches an existing file that way (`spec` is `target` spelled through it,
 * or null when no alias it uses covers `target`); undefined when the specs
 * tell neither (packages only, or none).
 */
function aliasSpelling(world: AliasWorld, importerPath: string, specs: readonly string[], target: string): string | null | undefined {
  if (specs.some(isDotRelative)) return null
  const config = nearestAliasConfig(dirname(importerPath), world.reader, world.memo)
  if (config === null || config.aliases.length === 0) return undefined
  const through: AliasMatch[] = []
  const aliased: string[] = []
  for (const spec of specs) {
    const matches = aliasMatches(spec, config).filter(match => existsAsModule(match.path, world.fileExists))
    if (matches.length === 0) continue
    through.push(...matches)
    aliased.push(spec)
  }
  if (through.length === 0) return undefined
  const style = styleOf(aliased) ?? 'js'
  for (const { alias, target: aliasTarget } of through) {
    const spec = specifierThroughAlias(alias, aliasTarget, target)
    // The longest-prefix rule may hand the spelling to another alias: keep it only if it comes back here.
    if (spec === null || !aliasMatches(spec, config).some(match => match.path === target)) continue
    return aliasTarget.suffix === '' ? withExtensionStyle(spec, style) : spec
  }
  return null
}

/**
 * A NEW import of `target` in `importerPath`: spelled the way the first of
 * `pools` that tells (the file's imports, or the ones it is about to get)
 * names in-project modules — through the alias, or relative in `relativeStyle`.
 */
function newSpecifier(
  world: AliasWorld,
  importerPath: string,
  pools: ReadonlyArray<readonly string[]>,
  target: string,
  relativeStyle: ExtensionStyle,
): string {
  for (const pool of pools) {
    const spelled = aliasSpelling(world, importerPath, pool, target)
    if (spelled === undefined) continue
    if (spelled !== null) return spelled
    break
  }
  return relativeSpecifier(importerPath, target, relativeStyle)
}

// ---------------------------------------------------------------------------
// Reading import and export statements off the mask
// ---------------------------------------------------------------------------

type Item = {
  /** Left of `as`: what an import takes, or what a local `export { … }` exports. */
  name: string
  /** Right of `as`, or `name`. */
  as: string
  typeOnly: boolean
  /** The entry's source text, `type` and `as` included. */
  text: string
  start: number
  end: number
}

type BraceStyle = { multiline: boolean; indent: string; closeIndent: string; padded: boolean; trailingComma: boolean }

type Spec = { start: number; end: number; text: string; quote: string }

type Statement = {
  keyword: 'import' | 'export'
  start: number
  end: number
  typeOnly: boolean
  defaultLocal: string | null
  namespace: string | null
  /** `export *` / `export * as ns`. */
  star: boolean
  named: Item[] | null
  braceStyle: BraceStyle | null
  /** The bindings between the keyword (and `type`) and `from`; null for `import 'x'`. */
  clause: { start: number; end: number } | null
  /** The module specifier, quotes excluded; null for a local `export { … }`. */
  spec: Spec | null
  semicolon: boolean
}

function isQuote(ch: string | undefined): boolean {
  return ch === "'" || ch === '"'
}

/** Past whitespace and comments: the source read where the mask says code. */
function skipTrivia(source: string, masked: string, at: number): number {
  let p = at
  while (p < source.length) {
    const ch = source[p]
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      p++
      continue
    }
    if (ch === '/' && masked[p] === ' ') {
      if (source[p + 1] === '/') {
        const nl = source.indexOf('\n', p)
        p = nl === -1 ? source.length : nl
        continue
      }
      if (source[p + 1] === '*') {
        const close = source.indexOf('*/', p + 2)
        p = close === -1 ? source.length : close + 2
        continue
      }
    }
    break
  }
  return p
}

function wordAt(source: string, at: number): string | null {
  WORD_AT_RE.lastIndex = at
  return WORD_AT_RE.exec(source)?.[0] ?? null
}

function readSpec(source: string, at: number): Spec | null {
  const quote = source[at]
  if (quote === undefined || !isQuote(quote)) return null
  for (let p = at + 1; p < source.length; p++) {
    const ch = source[p]
    if (ch === '\\') {
      p++
      continue
    }
    if (ch === '\n') return null
    if (ch === quote) return { start: at + 1, end: p, text: source.slice(at + 1, p), quote }
  }
  return null
}

function lineStartOf(text: string, offset: number): number {
  return offset <= 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1
}

function indentOf(text: string, offset: number): string {
  return INDENT_RE.exec(text.slice(lineStartOf(text, offset), offset))?.[0] ?? ''
}

function parseItem(source: string, masked: string, from: number, to: number): Item | 'empty' | null {
  if (skipTrivia(source, masked, from) >= to) return 'empty'
  let a = from
  let b = to
  while (a < b && WHITESPACE_RE.test(masked[a] ?? '')) a++
  while (b > a && WHITESPACE_RE.test(masked[b - 1] ?? '')) b--
  // A string-named entry (`"a-b" as ab`) is blank on the mask: not read.
  const match = ITEM_RE.exec(masked.slice(a, b))
  if (!match) return null
  const name = match[2] ?? ''
  return { name, as: match[3] ?? name, typeOnly: match[1] !== undefined, text: source.slice(a, b), start: a, end: b }
}

function parseBraces(
  source: string,
  masked: string,
  open: number,
): { items: Item[]; close: number; style: BraceStyle } | null {
  const close = masked.indexOf('}', open + 1)
  if (close === -1) return null
  const items: Item[] = []
  let segment = open + 1
  for (let p = open + 1; p <= close; p++) {
    if (p !== close && masked[p] !== ',') continue
    const item = parseItem(source, masked, segment, p)
    if (item === null) return null
    if (item !== 'empty') items.push(item)
    segment = p + 1
  }
  const inner = source.slice(open + 1, close)
  const multiline = inner.includes('\n')
  const last = items[items.length - 1]
  let indent = '  '
  let closeIndent = ''
  if (multiline && last) {
    const lead = source.slice(lineStartOf(source, last.start), last.start)
    if (lead.trim() === '') indent = lead
    const beforeClose = source.slice(lineStartOf(source, close), close)
    if (beforeClose.trim() === '') closeIndent = beforeClose
  }
  return {
    items,
    close,
    style: {
      multiline,
      indent,
      closeIndent,
      padded: multiline || inner.startsWith(' '),
      trailingComma: masked.slice(open + 1, close).trimEnd().endsWith(','),
    },
  }
}

/** Import attributes, then a `;` on the same line. */
function finishStatement(source: string, masked: string, stmt: Statement, after: number): Statement {
  let p = after
  const q = skipTrivia(source, masked, p)
  const word = wordAt(source, q)
  if (stmt.spec !== null && (word === 'with' || word === 'assert')) {
    const open = skipTrivia(source, masked, q + word.length)
    const close = source[open] === '{' ? masked.indexOf('}', open) : -1
    if (close !== -1) p = close + 1
  }
  let r = p
  while (source[r] === ' ' || source[r] === '\t') r++
  if (source[r] === ';') {
    stmt.semicolon = true
    p = r + 1
  }
  stmt.end = p
  return stmt
}

function parseStatementAt(source: string, masked: string, at: number, keyword: 'import' | 'export'): Statement | null {
  const stmt: Statement = {
    keyword,
    start: at,
    end: at,
    typeOnly: false,
    defaultLocal: null,
    namespace: null,
    star: false,
    named: null,
    braceStyle: null,
    clause: null,
    spec: null,
    semicolon: false,
  }
  let p = skipTrivia(source, masked, at + keyword.length)
  if (keyword === 'import') {
    if (source[p] === '(' || source[p] === '.') return null
    if (isQuote(source[p])) {
      const spec = readSpec(source, p)
      if (spec === null) return null
      stmt.spec = spec
      return finishStatement(source, masked, stmt, spec.end + 1)
    }
  }
  if (wordAt(source, p) === 'type') {
    const q = skipTrivia(source, masked, p + 4)
    const next = wordAt(source, q)
    // `import type from './x'` and `import type, { … }` bind a default named `type`.
    const modifier =
      source[q] === '{' ||
      source[q] === '*' ||
      (keyword === 'import' && next !== null && !(next === 'from' && isQuote(source[skipTrivia(source, masked, q + 4)])))
    if (modifier) {
      stmt.typeOnly = true
      p = q
    }
  }
  const clauseStart = p
  let clauseEnd = p
  if (keyword === 'import') {
    const local = wordAt(source, p)
    if (local !== null) {
      stmt.defaultLocal = local
      clauseEnd = p + local.length
      p = skipTrivia(source, masked, clauseEnd)
      // `import x = require('…')`: TypeScript's CommonJS form, not read.
      if (source[p] === '=') return null
      if (source[p] === ',') p = skipTrivia(source, masked, p + 1)
    }
  }
  if (source[p] === '*') {
    clauseEnd = p + 1
    const q = skipTrivia(source, masked, clauseEnd)
    if (wordAt(source, q) === 'as') {
      const r = skipTrivia(source, masked, q + 2)
      const ns = wordAt(source, r)
      if (ns === null) return null
      stmt.namespace = ns
      clauseEnd = r + ns.length
    } else if (keyword === 'import') {
      return null
    }
    stmt.star = keyword === 'export'
    p = skipTrivia(source, masked, clauseEnd)
  } else if (source[p] === '{') {
    const braces = parseBraces(source, masked, p)
    if (braces === null) return null
    stmt.named = braces.items
    stmt.braceStyle = braces.style
    clauseEnd = braces.close + 1
    p = skipTrivia(source, masked, clauseEnd)
  } else if (keyword === 'export' || stmt.defaultLocal === null) {
    return null
  }
  stmt.clause = { start: clauseStart, end: clauseEnd }
  if (wordAt(source, p) === 'from') {
    const spec = readSpec(source, skipTrivia(source, masked, p + 4))
    if (spec === null) return null
    stmt.spec = spec
    return finishStatement(source, masked, stmt, spec.end + 1)
  }
  // A local `export { a, b as c }`.
  if (keyword === 'export' && stmt.named !== null) return finishStatement(source, masked, stmt, clauseEnd)
  return null
}

/** Every top-level import, `export … from` and local `export { … }`, in order. */
function parseStatements(source: string, masked: string): Statement[] {
  const statements: Statement[] = []
  let depth = 0
  let scanned = 0
  let cursor = 0
  for (const match of masked.matchAll(KEYWORD_RE)) {
    const at = match.index
    for (; scanned < at; scanned++) {
      const ch = masked[scanned]
      if (ch === '{') depth++
      else if (ch === '}') depth--
    }
    if (at < cursor || depth !== 0) continue
    const stmt = parseStatementAt(source, masked, at, match[1] === 'import' ? 'import' : 'export')
    if (stmt !== null) {
      statements.push(stmt)
      cursor = stmt.end
    }
  }
  return statements
}

/**
 * What a TS/JS module exports by name — its `export` declarations, the names
 * of its `export { … }` (local or from another module), an `export * as ns` —
 * and the modules a bare `export * from` hands on whole, whose names only
 * they know.
 */
export function moduleExports(text: string, lang: OutlineLang): { names: Set<string>; stars: Set<string> } {
  const names = new Set<string>()
  for (const entry of topLevelOf(text, lang)) {
    if (EXPORT_DEFAULT_RE.test(entry.signature)) names.add('default')
    else if (EXPORTED_RE.test(entry.signature)) names.add(entry.name)
  }
  const masked = mask(text, lang)
  // `export default x` is a statement, not a declaration the outline lists; it is valid only at the top.
  if (DEFAULT_EXPORT_STATEMENT_RE.test(masked)) names.add('default')
  const stars = new Set<string>()
  for (const stmt of parseStatements(text, masked)) {
    if (stmt.keyword !== 'export') continue
    if (stmt.namespace !== null) names.add(stmt.namespace)
    else if (stmt.star && stmt.spec !== null) stars.add(stmt.spec.text)
    for (const item of stmt.named ?? []) names.add(item.as)
  }
  return { names, stars }
}

// ---------------------------------------------------------------------------
// Rewriting statements
// ---------------------------------------------------------------------------

type Change = {
  drop: Set<Item>
  dropDefault: boolean
  dropNamespace: boolean
  /** Entries added to the braces, as text. */
  add: string[]
  addDefault: string | null
  /** A statement written on the line after this one. */
  append: string | null
}

function changeOf(changes: Map<Statement, Change>, stmt: Statement): Change {
  let change = changes.get(stmt)
  if (change === undefined) {
    change = { drop: new Set(), dropDefault: false, dropNamespace: false, add: [], addDefault: null, append: null }
    changes.set(stmt, change)
  }
  return change
}

/** Whether `stmt` still binds something once `change` applies. */
function survives(stmt: Statement, change: Change | undefined): boolean {
  if (change === undefined) return true
  if (change.add.length > 0 || change.addDefault !== null) return true
  if (stmt.defaultLocal !== null && !change.dropDefault) return true
  if (stmt.namespace !== null && !change.dropNamespace) return true
  return (stmt.named ?? []).some(item => !change.drop.has(item))
}

function renderBraces(texts: readonly string[], style: BraceStyle | null): string {
  if (style?.multiline) {
    const body = texts
      .map((text, i) => `${style.indent}${text}${i < texts.length - 1 || style.trailingComma ? ',' : ''}`)
      .join('\n')
    return `{\n${body}\n${style.closeIndent}}`
  }
  const pad = style === null || style.padded ? ' ' : ''
  return `{${pad}${texts.join(', ')}${pad}}`
}

/** A whole statement out, with its line when it stood alone, and one of the blank lines around it. */
function removalEdit(text: string, masked: string, start: number, end: number): FileEdit {
  const lineStart = lineStartOf(text, start)
  const nl = text.indexOf('\n', end)
  const lineEnd = nl === -1 ? text.length : nl
  if (masked.slice(lineStart, start).trim() !== '' || masked.slice(end, lineEnd).trim() !== '') {
    let stop = end
    while (text[stop] === ' ' || text[stop] === '\t') stop++
    return { offset: start, before: text.slice(start, stop), after: '' }
  }
  let stop = nl === -1 ? text.length : nl + 1
  const blankBefore = lineStart === 0 || text.slice(0, lineStart).endsWith('\n\n')
  if (blankBefore && text[stop] === '\n') stop++
  return { offset: lineStart, before: text.slice(lineStart, stop), after: '' }
}

function renderChange(text: string, masked: string, stmt: Statement, change: Change, wrap?: WrapStyle): FileEdit {
  const before = text.slice(stmt.start, stmt.end)
  const def = change.addDefault ?? (stmt.defaultLocal !== null && !change.dropDefault ? stmt.defaultLocal : null)
  const ns = stmt.namespace !== null && !change.dropNamespace ? stmt.namespace : null
  const named = [...(stmt.named ?? []).filter(item => !change.drop.has(item)).map(item => item.text), ...change.add]
  const partsWith = (braces: BraceStyle | null): string[] => {
    const parts: string[] = []
    if (stmt.star) {
      parts.push(ns === null ? '*' : `* as ${ns}`)
    } else {
      if (def !== null) parts.push(def)
      if (ns !== null) parts.push(`* as ${ns}`)
      if (named.length > 0) parts.push(renderBraces(named, braces))
    }
    return parts
  }
  let parts = partsWith(stmt.braceStyle)
  if (parts.length === 0 || stmt.clause === null) {
    if (change.append === null) return removalEdit(text, masked, stmt.start, stmt.end)
    return { offset: stmt.start, before, after: change.append }
  }
  const statement = (): string => `${text.slice(stmt.start, stmt.clause!.start)}${parts.join(', ')}${text.slice(stmt.clause!.end, stmt.end)}`
  let after = statement()
  // A one-line list grown past the width breaks as the file breaks its lists.
  if (wrap && !stmt.braceStyle?.multiline && named.length > 1 && stmt.start - lineStartOf(text, stmt.start) + after.length > wrap.width) {
    parts = partsWith(wrap.braces)
    after = statement()
  }
  if (change.append !== null) after += `\n${indentOf(text, stmt.start)}${change.append}`
  return { offset: stmt.start, before, after }
}

function renderChanges(text: string, masked: string, changes: ReadonlyMap<Statement, Change>, wrap: WrapStyle): FileEdit[] {
  const edits: FileEdit[] = []
  for (const [stmt, change] of changes) {
    const edit = renderChange(text, masked, stmt, change, wrap)
    if (edit.before !== edit.after) edits.push(edit)
  }
  return edits
}

// ---------------------------------------------------------------------------
// New statements
// ---------------------------------------------------------------------------

type Binding = { name: string; as: string; type: boolean }
/** How a list breaks over lines, and past what width. */
type WrapStyle = { width: number; braces: BraceStyle }
type LineStyle = { quote: string; semi: boolean } & WrapStyle

/** Prettier's and Biome's default print width. */
const PRINT_WIDTH = 80
/** How a list breaks in a file that breaks none: the formatters' defaults. */
const BROKEN_BRACES: BraceStyle = { multiline: true, indent: '  ', closeIndent: '', padded: true, trailingComma: true }

function bindingText(binding: Binding, inTypeOnly: boolean): string {
  const name = binding.name === binding.as ? binding.name : `${binding.name} as ${binding.as}`
  return binding.type && !inTypeOnly ? `type ${name}` : name
}

function statementLine(
  keyword: 'import' | 'export',
  defaultLocal: string | null,
  bindings: readonly Binding[],
  spec: string,
  style: LineStyle,
): string {
  const typeOnly = defaultLocal === null && bindings.length > 0 && bindings.every(binding => binding.type)
  const render = (braces: BraceStyle | null): string => {
    const parts: string[] = []
    if (defaultLocal !== null) parts.push(defaultLocal)
    if (bindings.length > 0) parts.push(renderBraces(bindings.map(binding => bindingText(binding, typeOnly)), braces))
    return `${keyword} ${typeOnly ? 'type ' : ''}${parts.join(', ')} from ${style.quote}${spec}${style.quote}${style.semi ? ';' : ''}`
  }
  const line = render(null)
  // One name stays on its line however long, as the formatters keep it.
  return bindings.length > 1 && line.length > style.width ? render(style.braces) : line
}

/**
 * Imports `bindings` (and a default, a namespace) from `spec`: into `target`,
 * an import of that module the file already has, as far as it can take them,
 * and on new lines for the rest.
 */
function placeImport(
  target: Statement | null,
  changes: Map<Statement, Change>,
  lines: string[],
  spec: string,
  style: LineStyle,
  bindings: readonly Binding[],
  defaultBinding: { local: string; type: boolean } | null,
  namespace: { local: string; type: boolean } | null,
): void {
  let rest = bindings
  let restDefault = defaultBinding
  if (target !== null && target.keyword === 'import' && target.namespace === null && !target.star) {
    const change = changeOf(changes, target)
    const fits = (binding: Binding): boolean => !target.typeOnly || binding.type
    change.add.push(...rest.filter(fits).map(binding => bindingText(binding, target.typeOnly)))
    rest = rest.filter(binding => !fits(binding))
    if (restDefault !== null && target.defaultLocal === null && change.addDefault === null && target.typeOnly === restDefault.type) {
      change.addDefault = restDefault.local
      restDefault = null
    }
  }
  const quoted = `${style.quote}${spec}${style.quote}${style.semi ? ';' : ''}`
  if (restDefault?.type) {
    lines.push(`import type ${restDefault.local} from ${quoted}`)
    restDefault = null
  }
  if (rest.length > 0 || restDefault !== null) lines.push(statementLine('import', restDefault?.local ?? null, rest, spec, style))
  if (namespace !== null) lines.push(`import ${namespace.type ? 'type ' : ''}* as ${namespace.local} from ${quoted}`)
}

/** Where a header ends: past a shebang, directives, and a comment block set off by a blank line. */
function headerEnd(text: string, masked: string): number {
  let at = 0
  const nextLine = (from: number): number => {
    const nl = text.indexOf('\n', from)
    return nl === -1 ? text.length : nl + 1
  }
  const lineAt = (from: number): string => text.slice(from, nextLine(from)).replace(TRAILING_NEWLINE_RE, '')
  if (text.startsWith('#!')) at = nextLine(0)
  while (at < text.length && DIRECTIVE_LINE_RE.test(lineAt(at))) at = nextLine(at)
  let p = at
  while (p < text.length && lineAt(p).trim() !== '' && masked.slice(p, nextLine(p)).trim() === '') p = nextLine(p)
  if (p > at && p < text.length && lineAt(p).trim() === '') at = p
  while (text.startsWith('\n', at)) at++
  return at
}

/** `lines` written after the file's last import (or `export … from`), else after its header. */
function insertStatements(text: string, lines: readonly string[], lang: OutlineLang): string {
  if (lines.length === 0) return text
  const masked = mask(text, lang)
  const statements = parseStatements(text, masked)
  const imports = statements.filter(stmt => stmt.keyword === 'import')
  const reexports = statements.filter(stmt => stmt.keyword === 'export' && stmt.spec !== null)
  const anchor = imports[imports.length - 1] ?? reexports[reexports.length - 1]
  const block = lines.map(line => `${line}\n`).join('')
  if (anchor !== undefined) {
    const nl = text.indexOf('\n', anchor.end)
    return nl === -1 ? `${text}\n${block}` : `${text.slice(0, nl + 1)}${block}${text.slice(nl + 1)}`
  }
  const at = headerEnd(text, masked)
  const rest = text.slice(at)
  return `${text.slice(0, at)}${block}${rest === '' || rest.startsWith('\n') ? '' : '\n'}${rest}`
}

/**
 * Blank lines the edits left at the top, or three in a row where the file had
 * none; and a lint disable–enable pair they left around nothing (the #216
 * source's pair wrapped a const that moved and imports that went unused).
 */
function tidy(original: string, edited: string): string {
  let out = edited.replace(EMPTY_LINT_PAIR_RE, pair => (original.includes(pair) ? pair : ''))
  if (!original.startsWith('\n')) out = out.replace(LEADING_NEWLINES_RE, '')
  if (!BLANK_RUN_RE.test(original)) out = out.replace(BLANK_RUNS_RE, '\n\n')
  return out
}

// ---------------------------------------------------------------------------
// Reading the code
// ---------------------------------------------------------------------------

function mask(text: string, lang: OutlineLang, interpolations = false): string {
  return maskSourceForLang(text, lang, interpolations ? { stringInterpolations: true } : undefined) ?? text
}

/** Identifiers the code reads: every word but a property after `.` (a spread `...x` reads x). */
function identifierUses(masked: string): Set<string> {
  const uses = new Set<string>()
  for (const match of masked.matchAll(IDENTIFIER_RE)) {
    const at = match.index
    if (masked[at - 1] === '.' && masked[at - 2] !== '.') continue
    uses.add(match[0])
  }
  return uses
}

function memberReads(masked: string): Set<string> {
  const reads = new Set<string>()
  for (const match of masked.matchAll(MEMBER_RE)) reads.add(`${match[1]}.${match[2]}`)
  return reads
}

function blankOut(text: string, ranges: ReadonlyArray<readonly [number, number]>): string {
  if (ranges.length === 0) return text
  const sorted = [...ranges].sort((a, b) => a[0] - b[0])
  let out = ''
  let cursor = 0
  for (const [start, end] of sorted) {
    if (start < cursor) continue
    out += `${text.slice(cursor, start)}${' '.repeat(end - start)}`
    cursor = end
  }
  return out + text.slice(cursor)
}

function topLevelOf(text: string, lang: OutlineLang): SymbolEntry[] {
  return scanSymbols(text, lang).filter(entry => entry.depth === 0)
}

/** A name every declaration of which is a type or an interface: imported with `type`. */
function isTypeName(entries: readonly SymbolEntry[], name: string): boolean {
  const own = entries.filter(entry => entry.name === name)
  return own.length > 0 && own.every(entry => TYPE_KINDS.has(entry.kind))
}

/** `export ` before each of `entries` that lacks it (every overload, every merged declaration). */
function exportEdits(text: string, entries: readonly SymbolEntry[]): FileEdit[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
  const offsets = new Set<number>()
  for (const entry of entries) {
    if (EXPORTED_RE.test(entry.signature)) continue
    const lineStart = starts[entry.startLine - 1]
    if (lineStart === undefined) continue
    offsets.add(lineStart + (INDENT_RE.exec(text.slice(lineStart))?.[0].length ?? 0))
  }
  return [...offsets].map(offset => ({ offset, before: '', after: 'export ' }))
}

function localsOf(stmt: Statement): string[] {
  const locals = (stmt.named ?? []).map(item => item.as)
  if (stmt.defaultLocal !== null) locals.push(stmt.defaultLocal)
  if (stmt.namespace !== null) locals.push(stmt.namespace)
  return locals
}

function specsOf(statements: readonly Statement[]): string[] {
  return statements.flatMap(stmt => (stmt.spec === null ? [] : [stmt.spec.text]))
}

function lineStyleOf(statements: readonly Statement[], text: string): LineStyle | null {
  const first = statements.find(stmt => stmt.spec !== null)
  return first?.spec ? { quote: first.spec.quote, semi: first.semicolon, ...wrapStyleOf(statements, text) } : null
}

/**
 * How a file breaks a long list, and past what width: its own broken list's
 * style (else the formatters' defaults), past the default width unless a list
 * of two or more it kept on one line shows a wider one.
 */
function wrapStyleOf(statements: readonly Statement[], text: string): WrapStyle {
  let width = PRINT_WIDTH
  for (const stmt of statements) {
    if (stmt.braceStyle === null || stmt.braceStyle.multiline || (stmt.named?.length ?? 0) < 2) continue
    width = Math.max(width, stmt.end - lineStartOf(text, stmt.start))
  }
  return { width, braces: statements.find(stmt => stmt.braceStyle?.multiline)?.braceStyle ?? BROKEN_BRACES }
}

function editIn(edits: readonly ReferenceEdit[], stmt: Statement): ReferenceEdit | null {
  return stmt.spec === null ? null : editWithin(edits, stmt.spec.start, stmt.spec.end)
}

/** The specifier with the resolver's edit applied, or as it is when it needs none. */
function respelled(spec: Spec, edit: ReferenceEdit | null): string {
  if (edit === null) return spec.text
  const at = edit.offset - spec.start
  return `${spec.text.slice(0, at)}${edit.after}${spec.text.slice(at + edit.before.length)}`
}

/**
 * The source's specifier as the destination spells it. The resolver re-spells
 * what resolves on disk; a relative one it could not resolve (a generated
 * file, a loader's suffix) is re-based as a plain path, since copied verbatim
 * into another directory it would name a different file.
 */
function rebasedSpec(spec: Spec, edit: ReferenceEdit | null, sourcePath: string, destPath: string): string {
  if (edit !== null || !(spec.text.startsWith('./') || spec.text.startsWith('../'))) return respelled(spec, edit)
  const rel = relative(dirname(destPath), join(dirname(sourcePath), spec.text)).split(sep).join('/')
  return rel.startsWith('../') ? rel : `./${rel}`
}

/** A path no file is at: pretending `path` moves there shows which specifiers name it. */
function probeOf(path: string): string {
  return join(dirname(path), '__refactor_probe__', basename(path))
}

function display(path: string, root: string): string {
  const rel = relative(root, path)
  return rel && !rel.startsWith('..') ? rel : path
}

function lineText(text: string, offset: number): string {
  const nl = text.indexOf('\n', offset)
  return text.slice(lineStartOf(text, offset), nl === -1 ? text.length : nl).trim()
}

function fail(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

type Carried = {
  stmt: Statement
  /** Spelled from the destination. */
  spec: string
  defaultLocal: string | null
  namespace: string | null
  items: Item[]
}

type Importers = { edits: ReferenceEdit[]; skipped: SkippedReference[] }

function planImporters(
  params: DeclarationPlanParams,
  moved: ReadonlySet<string>,
  exportedMoved: readonly string[],
): Importers {
  const { root, source, dest } = params
  const sourceRel = display(source.absPath, root)
  const destRel = display(dest.absPath, root)
  const edits: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  const names = [...moved]
  for (const file of params.candidates) {
    const found = respell(file, source.absPath, dest.absPath, root, DEFAULT_RESOLVERS, params).filter(edit => edit.kind === 'import')
    if (found.length === 0) continue
    const skip = (offset: number, text: string, reason: string): void => {
      skipped.push({ file: file.absPath, offset, text, reason })
    }
    if (file.lang === null || !TS_LANGS.has(file.lang)) {
      for (const edit of found) {
        skip(edit.offset, lineText(file.source, edit.offset), `imports ${sourceRel} from a file Refactor does not read; point the moved names at ${destRel} by hand`)
      }
      continue
    }
    const masked = mask(file.source, file.lang)
    const statements = parseStatements(file.source, masked)
    const wrap = wrapStyleOf(statements, file.source)
    const reads = memberReads(masked)
    const handled = new Set<ReferenceEdit>()
    let reexportsDest: boolean | null = null
    for (const stmt of statements) {
      const edit = editIn(found, stmt)
      if (edit === null || stmt.spec === null) continue
      handled.add(edit)
      const text = file.source.slice(stmt.start, stmt.end)
      const spec = respelled(stmt.spec, edit)
      const tail = `${stmt.spec.quote}${spec}${stmt.spec.quote}${stmt.semicolon ? ';' : ''}`
      if (stmt.star) {
        if (stmt.namespace !== null) {
          skip(stmt.start, text, `re-exports ${sourceRel} as the namespace ${stmt.namespace}; the moved names now live in ${destRel}`)
          continue
        }
        if (exportedMoved.length === 0) continue
        if (params.dest.text === null) {
          const line = `export ${stmt.typeOnly ? 'type ' : ''}* from ${tail}`
          edits.push({ file: file.absPath, offset: stmt.start, before: text, after: `${text}\n${indentOf(file.source, stmt.start)}${line}`, kind: 'import' })
          continue
        }
        if (reexportsDest === null) {
          const toDest = respell(file, dest.absPath, probeOf(dest.absPath), root, DEFAULT_RESOLVERS, params)
          reexportsDest = statements.some(other => other.star && other.namespace === null && editIn(toDest, other) !== null)
        }
        if (!reexportsDest) {
          skip(stmt.start, text, `re-exports everything from ${sourceRel}; the moved names now live in ${destRel}, which it does not re-export`)
        }
        continue
      }
      for (const local of [stmt.defaultLocal, stmt.namespace]) {
        if (local === null) continue
        const readThrough = names.filter(name => reads.has(`${local}.${name}`))
        if (readThrough.length === 0) continue
        skip(
          stmt.start,
          text,
          `a ${local === stmt.namespace ? 'namespace' : 'default'} import of the source reads ${readThrough.join(', ')}; point ${readThrough.length === 1 ? 'it' : 'them'} at ${destRel} by hand`,
        )
      }
      const movedItems = (stmt.named ?? []).filter(item => moved.has(item.name))
      if (movedItems.length === 0) continue
      if (movedItems.length === stmt.named?.length && stmt.defaultLocal === null && stmt.namespace === null) {
        edits.push(edit)
        continue
      }
      // Mixed: the staying names keep the statement, the moved ones get their own after it.
      const style: BraceStyle = { multiline: false, indent: '', closeIndent: '', padded: stmt.braceStyle?.padded ?? true, trailingComma: false }
      const line = `${stmt.keyword} ${stmt.typeOnly ? 'type ' : ''}${renderBraces(movedItems.map(item => item.text), style)} from ${tail}`
      const change: Change = { drop: new Set(movedItems), dropDefault: false, dropNamespace: false, add: [], addDefault: null, append: line }
      edits.push({ file: file.absPath, ...renderChange(file.source, masked, stmt, change, wrap), kind: 'import' })
    }
    for (const edit of found) {
      if (handled.has(edit)) continue
      const lead = masked.slice(Math.max(0, edit.offset - LEAD_CHARS), edit.offset)
      if (DECLARE_MODULE_LEAD_RE.test(lead)) continue
      const reason = MOCK_LEAD_RE.test(lead)
        ? `mocks the source module; the moved names now live in ${destRel}`
        : DYNAMIC_IMPORT_LEAD_RE.test(lead)
          ? `a dynamic import of the source; the moved names now live in ${destRel}`
          : REQUIRE_LEAD_RE.test(lead)
            ? `a require() of the source; the moved names now live in ${destRel}`
            : `an import of the source Refactor could not read; point the moved names at ${destRel} by hand`
      skip(edit.offset, lineText(file.source, edit.offset), reason)
    }
  }
  return { edits, skipped }
}

/**
 * The candidates the source re-exports from (`export … from './x.js'`). With
 * `reexport` the importers keep the source, but one of these would import
 * itself through the source in a circle — a split's earlier sibling reading
 * a name a later move took — so it is pointed at the destination.
 */
function reexportedFrom(cutFile: CandidateFile, statements: readonly Statement[], params: DeclarationPlanParams): CandidateFile[] {
  const exportsFrom = statements.filter(stmt => stmt.keyword === 'export' && stmt.spec !== null)
  if (exportsFrom.length === 0 || params.candidates.length === 0) return []
  const probes = new Map(params.candidates.map(candidate => [candidate.absPath, probeOf(candidate.absPath)]))
  const named = namedPaths(cutFile, probes, params.root, DEFAULT_RESOLVERS, params)
  const hit = new Set(exportsFrom.flatMap(stmt => editIn(named, stmt)?.targets ?? []))
  return params.candidates.filter(candidate => hit.has(candidate.absPath))
}

function planTypeScript(params: DeclarationPlanParams): DeclarationPlan | { error: string } {
  const { root, lang, source, dest, blockText, reexport } = params
  const moved = new Set(params.moved)
  const movedNames = [...moved]
  const sourceRel = display(source.absPath, root)
  const destRel = display(dest.absPath, root)
  const warnings: string[] = []

  // --- The source as cut, and what it exports how.
  const cut = source.afterCut
  const cutMasked = mask(cut, lang)
  if (COMMONJS_RE.test(cutMasked) || COMMONJS_RE.test(mask(blockText, lang))) {
    return fail(
      `${sourceRel} exports through CommonJS (module.exports or export =); Refactor moves ES module declarations only. Convert it to \`export\` first, or move the code with Patch.`,
    )
  }
  const cutStatements = parseStatements(cut, cutMasked)
  const defaultExported = new Set<string>()
  for (const match of cutMasked.matchAll(EXPORT_DEFAULT_NAME_RE)) if (match[1]) defaultExported.add(match[1])
  /** Local name → exported name, from `export { a, b as c }`. */
  const listedExports = new Map<string, string>()
  const localLists = cutStatements.filter(stmt => stmt.keyword === 'export' && stmt.spec === null && stmt.named !== null)
  for (const list of localLists) {
    for (const item of list.named ?? []) {
      if (item.as === 'default') defaultExported.add(item.name)
      else listedExports.set(item.name, item.as)
    }
  }
  for (const name of movedNames) {
    if (defaultExported.has(name)) {
      return fail(`${name} is the default export of ${sourceRel}; move the whole file, or make it a named export first.`)
    }
    const as = listedExports.get(name)
    if (as !== undefined && as !== name) {
      return fail(
        `${sourceRel} exports ${name} as ${as} (\`export { ${name} as ${as} }\`); rename the export to ${name} first, or move the whole file.`,
      )
    }
  }

  // --- What the moved code reads, and what the rest of the source still reads.
  const blockEntries = topLevelOf(blockText, lang).filter(entry => moved.has(entry.name))
  const blockUses = identifierUses(mask(blockText, lang, true))
  const exportedBefore = (name: string): boolean =>
    listedExports.has(name) || blockEntries.some(entry => entry.name === name && EXPORTED_RE.test(entry.signature))
  const restRanges: Array<readonly [number, number]> = []
  for (const stmt of cutStatements) {
    if (stmt.spec !== null) restRanges.push([stmt.start, stmt.end])
    else for (const item of stmt.named ?? []) if (moved.has(item.name)) restRanges.push([item.start, item.end])
  }
  const restUses = identifierUses(blankOut(mask(cut, lang, true), restRanges))
  const stillUsed = movedNames.filter(name => restUses.has(name))
  const reexported = reexport ? movedNames.filter(exportedBefore) : []

  // --- Which of the source's specifiers name the destination, and each one re-spelled from there.
  const cutFile: CandidateFile = { absPath: source.absPath, source: cut, lang }
  const fromDestination = respell(cutFile, source.absPath, dest.absPath, root, DEFAULT_RESOLVERS, params)
  const toDestination = respell(cutFile, dest.absPath, probeOf(dest.absPath), root, DEFAULT_RESOLVERS, params)

  // --- The source's imports: what the moved code takes along, what the source no longer needs.
  const sourceChanges = new Map<Statement, Change>()
  const sourceEdits: FileEdit[] = []
  const carried: Carried[] = []
  let sourceDestStatement: Statement | null = null
  for (const stmt of cutStatements) {
    if (stmt.keyword !== 'import' || stmt.clause === null || stmt.spec === null) continue
    const intoDest = editIn(toDestination, stmt) !== null
    if (intoDest && stmt.namespace === null && sourceDestStatement === null) sourceDestStatement = stmt
    const defaultLocal = stmt.defaultLocal !== null && blockUses.has(stmt.defaultLocal) ? stmt.defaultLocal : null
    const namespace = stmt.namespace !== null && blockUses.has(stmt.namespace) ? stmt.namespace : null
    const items = (stmt.named ?? []).filter(item => blockUses.has(item.as))
    if (defaultLocal === null && namespace === null && items.length === 0) continue
    const change = changeOf(sourceChanges, stmt)
    if (defaultLocal !== null && !restUses.has(defaultLocal)) change.dropDefault = true
    if (namespace !== null && !restUses.has(namespace)) change.dropNamespace = true
    for (const item of items) if (!restUses.has(item.as)) change.drop.add(item)
    // An import of the destination itself: those names are declared where the code lands.
    if (!intoDest) {
      const spec = rebasedSpec(stmt.spec, editIn(fromDestination, stmt), source.absPath, dest.absPath)
      carried.push({ stmt, spec, defaultLocal, namespace, items })
    }
  }

  // --- Declarations that stay but the moved code reads: imported from the source, exported if they were not.
  const cutTopLevel = topLevelOf(cut, lang)
  const staying = [...new Set(cutTopLevel.map(entry => entry.name))].filter(name => !moved.has(name) && blockUses.has(name))
  const stayingBindings: Binding[] = []
  let stayingDefault: string | null = null
  for (const name of staying) {
    const entries = cutTopLevel.filter(entry => entry.name === name)
    const type = isTypeName(entries, name)
    const listed = listedExports.get(name)
    if (defaultExported.has(name) || entries.some(entry => EXPORT_DEFAULT_RE.test(entry.signature))) {
      stayingDefault = name
    } else if (entries.some(entry => EXPORTED_RE.test(entry.signature))) {
      stayingBindings.push({ name, as: name, type })
    } else if (listed !== undefined) {
      stayingBindings.push({ name: listed, as: name, type })
    } else {
      sourceEdits.push(...exportEdits(cut, entries))
      warnings.push(`exported ${name} from ${sourceRel} so the moved code can import it`)
      stayingBindings.push({ name, as: name, type })
    }
  }

  // --- The moved declarations: exported where something outside the destination needs them.
  const blockEdits: FileEdit[] = []
  for (const name of movedNames) {
    if (!listedExports.has(name) && !stillUsed.includes(name)) continue
    const own = blockEntries.filter(entry => entry.name === name)
    blockEdits.push(...exportEdits(blockText, own))
    if (!exportedBefore(name)) warnings.push(`exported ${name} from ${destRel} so ${sourceRel} can import it`)
  }
  for (const list of localLists) {
    for (const item of list.named ?? []) if (moved.has(item.name)) changeOf(sourceChanges, list).drop.add(item)
  }

  // --- The source imports back what it still uses, and re-exports what it exported.
  const sourceLines: string[] = []
  const cutSpecs = specsOf(cutStatements)
  const sourceStyle = lineStyleOf(cutStatements, cut) ?? {
    quote: "'",
    semi: SEMICOLON_LINE_RE.test(blockText),
    width: PRINT_WIDTH,
    braces: BROKEN_BRACES,
  }
  const aliasWorld: AliasWorld = { reader: { root, readConfig: params.readConfig }, memo: new Map(), fileExists: params.fileExists }
  const destFromSource =
    sourceDestStatement?.spec?.text ??
    newSpecifier(aliasWorld, source.absPath, [cutSpecs], dest.absPath, extensionStyleOf(cutSpecs) ?? 'js')
  if (stillUsed.length > 0) {
    const bindings = stillUsed.map(name => ({ name, as: name, type: isTypeName(blockEntries, name) }))
    placeImport(sourceDestStatement, sourceChanges, sourceLines, destFromSource, sourceStyle, bindings, null, null)
  }
  if (reexported.length > 0) {
    const bindings = reexported.map(name => ({ name, as: name, type: isTypeName(blockEntries, name) }))
    sourceLines.push(statementLine('export', null, bindings, destFromSource, sourceStyle))
  }

  // --- The destination: its own imports of the source lose the moved names, and gain what the code needs.
  const destExisting = dest.text !== null && dest.text.trim() !== ''
  const destText = destExisting ? (dest.text ?? '') : ''
  const destMasked = mask(destText, lang)
  const destStatements = destExisting ? parseStatements(destText, destMasked) : []
  /** Local name → the specifier it is imported from, or null when the destination declares it. */
  const destBound = new Map<string, string | null>()
  for (const stmt of destStatements) {
    if (stmt.keyword !== 'import' || stmt.spec === null) continue
    for (const local of localsOf(stmt)) destBound.set(local, stmt.spec.text)
  }
  if (destExisting) for (const entry of topLevelOf(destText, lang)) if (!destBound.has(entry.name)) destBound.set(entry.name, null)
  const destChanges = new Map<Statement, Change>()
  let destSourceStatement: Statement | null = null
  let destKeepsSourceImport = false
  if (destExisting) {
    const toSource = respell(
      { absPath: dest.absPath, source: destText, lang },
      source.absPath,
      probeOf(source.absPath),
      root,
      DEFAULT_RESOLVERS,
      params,
    )
    for (const stmt of destStatements) {
      if (editIn(toSource, stmt) === null) continue
      for (const item of stmt.named ?? []) {
        if (!moved.has(item.name)) continue
        changeOf(destChanges, stmt).drop.add(item)
        destBound.delete(item.as)
        if (item.as !== item.name) {
          warnings.push(`${destRel} imported ${item.name} from ${sourceRel} as ${item.as}; it now declares ${item.name}, so its uses of ${item.as} need renaming`)
        }
      }
      if (stmt.keyword !== 'import') continue
      if (stmt.namespace === null && destSourceStatement === null) destSourceStatement = stmt
      if (survives(stmt, destChanges.get(stmt))) destKeepsSourceImport = true
    }
  }
  const takes = (local: string, spec: string): boolean => {
    const bound = destBound.get(local)
    if (bound === undefined) {
      destBound.set(local, spec)
      return true
    }
    if (bound !== spec) {
      warnings.push(`${destRel} already has its own ${local}; the moved code now uses it instead of the one ${sourceRel} had`)
    }
    return false
  }
  const destLines: string[] = []
  const destStyle = lineStyleOf(destStatements, destText) ?? sourceStyle
  for (const take of carried) {
    const bindings = take.items
      .filter(item => takes(item.as, take.spec))
      .map(item => ({ name: item.name, as: item.as, type: take.stmt.typeOnly || item.typeOnly }))
    const defaultLocal = take.defaultLocal !== null && takes(take.defaultLocal, take.spec) ? take.defaultLocal : null
    const namespace = take.namespace !== null && takes(take.namespace, take.spec) ? take.namespace : null
    const target =
      destStatements.find(stmt => stmt.keyword === 'import' && stmt.namespace === null && stmt.spec?.text === take.spec) ?? null
    placeImport(
      target,
      destChanges,
      destLines,
      take.spec,
      destStyle,
      bindings,
      defaultLocal === null ? null : { local: defaultLocal, type: take.stmt.typeOnly },
      namespace === null ? null : { local: namespace, type: take.stmt.typeOnly },
    )
  }
  // The destination's imports as they will be; a new file with none that tell takes the source's way.
  const destSpecs = [...specsOf(destStatements), ...carried.map(take => take.spec)]
  const sourceFromDest =
    destSourceStatement?.spec?.text ??
    newSpecifier(
      aliasWorld,
      dest.absPath,
      destExisting ? [destSpecs] : [destSpecs, cutSpecs],
      source.absPath,
      extensionStyleOf(destSpecs) ?? extensionStyleOf(cutSpecs) ?? 'js',
    )
  const stayingTaken = stayingBindings.filter(binding => takes(binding.as, sourceFromDest))
  const stayingDefaultTaken = stayingDefault !== null && takes(stayingDefault, sourceFromDest) ? stayingDefault : null
  if (stayingTaken.length > 0 || stayingDefaultTaken !== null) {
    placeImport(
      destSourceStatement,
      destChanges,
      destLines,
      sourceFromDest,
      destStyle,
      stayingTaken,
      stayingDefaultTaken === null ? null : { local: stayingDefaultTaken, type: false },
      null,
    )
  }

  // --- Writing both sides.
  const block = applyEdits(blockText, blockEdits)
  let destination: string
  if (!destExisting) {
    destination = destLines.length > 0 ? `${destLines.join('\n')}\n\n${block}` : block
  } else {
    const edited = applyEdits(destText, renderChanges(destText, destMasked, destChanges, destStyle))
    const head = tidy(destText, insertStatements(edited, destLines, lang))
    destination = head.trim() === '' ? block : `${head.replace(TRAILING_NEWLINES_RE, '\n')}\n${block}`
  }
  sourceEdits.push(...renderChanges(cut, cutMasked, sourceChanges, sourceStyle))
  const finalSource = tidy(cut, insertStatements(applyEdits(cut, sourceEdits), sourceLines, lang))

  const sourceKeepsDestImport = cutStatements.some(
    stmt => stmt.keyword === 'import' && editIn(toDestination, stmt) !== null && survives(stmt, sourceChanges.get(stmt)),
  )
  const sourceImportsDest = stillUsed.length > 0 || reexported.length > 0 || sourceKeepsDestImport
  const destImportsSource = stayingTaken.length > 0 || stayingDefaultTaken !== null || destKeepsSourceImport
  if (sourceImportsDest && destImportsSource) {
    warnings.push(`${sourceRel} and ${destRel} now import each other (a circular import); check neither reads the other at load time`)
  }

  const importers = planImporters(
    reexport ? { ...params, candidates: reexportedFrom(cutFile, cutStatements, params) } : params,
    moved,
    movedNames.filter(exportedBefore),
  )
  return {
    source: finalSource,
    destination,
    importerEdits: importers.edits,
    skipped: importers.skipped,
    warnings,
  }
}

export const typescriptDeclarationAdapter: DeclarationAdapter = {
  id: 'typescript',
  appliesTo: lang => TS_LANGS.has(lang),
  plan: planTypeScript,
}
