// JVM packages for a Refactor move. Java, Kotlin, Scala and Groovy name a type
// by its package, and the package is the directory under a source root, so
// moving a file — or a whole package directory — renames every type it
// declares. This adapter rewrites what names them: the moved file's `package`
// clause, `import` lines (static, aliased, wildcard, Scala selector groups),
// qualified names in code, strings holding a class name
// (`Class.forName("a.b.Foo")`, annotations) and comments, plus the class names
// in XML, `.properties`, YAML and `META-INF/services` files.
//
// A move also creates imports that did not exist: a class of the old package
// used the moved type bare (same package, or through `import a.b.*`), and the
// moved type used its old siblings bare. Both get an explicit import.
//
// The source root is read off the file itself — its directory minus its
// declared package — so Maven, Gradle and bare layouts need no configuration.
// A file whose package does not match its directory, or whose destination is
// outside that root, is refused: there is no package to give it.

import { basename, dirname, extname, join, relative } from 'path'

import { detectOutlineLangFromPath } from 'src/tools/shared/codeOutline/detectLang.js'
import { maskSourceForLang, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type { OutlineLang } from 'src/tools/shared/codeOutline/types.js'
import type {
  CandidateFile,
  FileReferences,
  MoveContext,
  NameAdapter,
  ReferenceEdit,
  ReferenceKind,
  SkippedReference,
} from 'src/tools/RefactorTool/references/types.js'

export type JvmLang = 'java' | 'kotlin' | 'scala' | 'groovy'

const JVM_LANGS: ReadonlySet<string> = new Set<JvmLang>(['java', 'kotlin', 'scala', 'groovy'])

/** Files that name classes by their fully-qualified name without being JVM source. */
const CLASS_NAMING_LANGS: ReadonlySet<string> = new Set<OutlineLang>(['xml', 'properties', 'yaml'])
const SERVICE_FILE_RE = /\/META-INF\/services\/[^/]+$/

/** Where a bare type name of the old package can live: one top-level type per file, named after it. */
const SOURCE_EXTENSIONS = ['.java', '.kt', '.groovy', '.scala']

// Read on the masked text, so a `package`/`import` inside a string or a comment never counts.
// `package object x` is a Scala declaration inside a package, not a clause.
const PACKAGE_CLAUSE_RE = /^([ \t]*package[ \t]+)(?!object\b)([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*)([^\n]*)/gm
const IMPORT_RE =
  /^([ \t]*)(import[ \t]+)(static[ \t]+)?([A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)*)(\.\*|\.\{[^}\n]*\})?(?:[ \t]+as[ \t]+([A-Za-z_][\w$]*))?([^\n]*)/gm
/** `a.b.Foo`, `a.b.Foo.Inner`, `a.b.Foo$Inner` — not a member access (`x.a.b`). */
const QUALIFIED_NAME_RE = /(?<![\w$.])[A-Za-z_][\w$]*(?:\.[A-Za-z_][\w$]*)+/g
/** A bare capitalized name in code: a type the file uses without qualifying it. */
const TYPE_NAME_USE_RE = /(?<![\w$.])[A-Z][\w$]*/g
const IDENTIFIER_RE = /^[A-Za-z_][\w$]*$/
/** The name a Scala selector imports: `Foo` in `Foo`, `Foo => F`, `Foo as F`. */
const SELECTOR_NAME_RE = /^[A-Za-z_][\w$]*/
const NAME_CHAR_RE = /[\w$]/
const PUBLIC_RE = /\bpublic\b/
const UPPERCASE_START_RE = /^[A-Z]/
const BLANK_RE = /\s/

// ---------------------------------------------------------------------------
// Reading one file
// ---------------------------------------------------------------------------

const CODE = 0
const STRING = 1
const COMMENT = 2

/**
 * What each offset of a file is — code, string text or comment text — read off
 * the outline's mask, which blanks literals and comments in place. A blanked
 * run starts at its opener, and the opener says which of the two it is; the
 * run lasts until the next character of code that is not whitespace (the mask
 * leaves whitespace inside a literal as it is, so whitespace alone cannot end it).
 */
function regionsOf(source: string, masked: string): Uint8Array {
  const regions = new Uint8Array(source.length)
  let span = CODE
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!
    if (masked[i] !== ch) {
      if (span === CODE) {
        span = ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*') ? COMMENT : STRING
      }
      regions[i] = span
    } else if (BLANK_RE.test(ch)) {
      regions[i] = span
    } else {
      span = CODE
    }
  }
  return regions
}

type Range = { start: number; end: number }

type PackageClause = Range & { name: string; offset: number; hasSemicolon: boolean }

export type ImportLine = Range & {
  indent: string
  isStatic: boolean
  /** The qualified name, without a trailing `.*`, `._` or selector group. */
  name: string
  nameOffset: number
  wildcard: boolean
  /** A Scala selector group `.{A, B => C}`, from its dot. */
  group: { offset: number; text: string } | null
  alias: string | null
  hasSemicolon: boolean
}

export type ParsedSource = {
  masked: string
  regions: Uint8Array
  packages: PackageClause[]
  imports: ImportLine[]
  /** The package and import lines: a name there is not a use of it. */
  statements: Range[]
}

export function parseSource(source: string, lang: JvmLang): ParsedSource {
  const masked = maskSourceForLang(source, lang) ?? source
  const packages: PackageClause[] = []
  for (const m of masked.matchAll(PACKAGE_CLAUSE_RE)) {
    packages.push({
      start: m.index,
      end: m.index + m[0].length,
      name: m[2]!,
      offset: m.index + m[1]!.length,
      hasSemicolon: m[3]!.includes(';'),
    })
  }
  const imports: ImportLine[] = []
  for (const m of masked.matchAll(IMPORT_RE)) {
    let name = m[4]!
    let wildcard = m[5] === '.*'
    // Scala's `._` reads as one more segment named `_`.
    if (name.endsWith('._')) {
      name = name.slice(0, -2)
      wildcard = true
    }
    const nameOffset = m.index + m[1]!.length + m[2]!.length + (m[3]?.length ?? 0)
    const group = m[5]?.startsWith('.{') ? { offset: nameOffset + m[4]!.length, text: m[5] } : null
    imports.push({
      start: m.index,
      end: m.index + m[0].length,
      indent: m[1]!,
      isStatic: m[3] !== undefined,
      name,
      nameOffset,
      wildcard,
      group,
      alias: m[6] ?? null,
      hasSemicolon: m[7]!.includes(';'),
    })
  }
  return {
    masked,
    regions: regionsOf(source, masked),
    packages,
    imports,
    statements: [...packages, ...imports],
  }
}

function inRanges(ranges: readonly Range[], offset: number): boolean {
  return ranges.some(range => offset >= range.start && offset < range.end)
}

function isNameChar(ch: string | undefined): boolean {
  return ch !== undefined && NAME_CHAR_RE.test(ch)
}

/** The first offset where code uses `name` bare, or -1. */
function firstUse(parsed: ParsedSource, name: string): number {
  const { masked } = parsed
  for (let at = masked.indexOf(name); at >= 0; at = masked.indexOf(name, at + 1)) {
    const before = masked[at - 1]
    if (isNameChar(before) || before === '.') continue
    if (isNameChar(masked[at + name.length])) continue
    if (inRanges(parsed.statements, at)) continue
    return at
  }
  return -1
}

/** The simple names an import brings into scope: the last segment, or its alias. */
function importedNames(parsed: ParsedSource): Set<string> {
  const names = new Set<string>()
  for (const line of parsed.imports) {
    if (line.wildcard || line.group) continue
    names.add(line.alias ?? line.name.slice(line.name.lastIndexOf('.') + 1))
  }
  return names
}

function isJvmLang(lang: OutlineLang | null): lang is JvmLang {
  return lang !== null && JVM_LANGS.has(lang)
}

// ---------------------------------------------------------------------------
// The move, once per context
// ---------------------------------------------------------------------------

export type PlacedFile = {
  from: string
  to: string
  oldPackage: string
  newPackage: string
  /** Every top-level name the file declares: what `old.pkg.Name` can name. */
  names: readonly string[]
  /** The names another file can use bare, so it needs an import once they move. */
  importable: readonly string[]
  /** Java types not declared public: nothing outside their package can see them. */
  packagePrivate: ReadonlySet<string>
}

type Refusal = { offset: number; text: string; reason: string }

export type JvmMoveTable = {
  placed: readonly PlacedFile[]
  placedByFrom: ReadonlyMap<string, PlacedFile>
  refused: ReadonlyMap<string, Refusal>
  /** old FQCN → new FQCN, for every name a placed file declares. */
  types: ReadonlyMap<string, string>
  /** old package → new package, for a package whose directory moved whole. */
  packages: ReadonlyMap<string, string>
  /** old FQCN or old package → the moved files that declare it (paths before the move). */
  owners: ReadonlyMap<string, readonly string[]>
}

function placeFile(from: string, to: string, lang: JvmLang, ctx: MoveContext): PlacedFile | Refusal {
  const rel = (path: string): string => relative(ctx.root, path) || '.'
  const source = ctx.readConfig(from)
  if (source === null) return { offset: 0, text: basename(from), reason: 'could not be read to find its package' }
  const parsed = parseSource(source, lang)
  const clause = parsed.packages[0]
  if (!clause) {
    return {
      offset: 0,
      text: basename(from),
      reason: 'declares no package (the default package), and nothing can import a class from there; add a package clause first',
    }
  }
  const refuse = (reason: string): Refusal => ({ offset: clause.offset, text: clause.name, reason })
  if (parsed.packages.length > 1) return refuse('chained package clauses are not rewritten; edit them by hand')

  const oldDir = dirname(from)
  const packagePath = clause.name.split('.').join('/')
  if (!oldDir.endsWith(`/${packagePath}`)) {
    return refuse(`package ${clause.name} does not match its directory ${rel(oldDir)}, so the source root is unknown`)
  }
  const root = oldDir.slice(0, oldDir.length - packagePath.length - 1)
  const newDir = dirname(to)
  if (!newDir.startsWith(`${root}/`)) {
    return refuse(`the destination ${rel(newDir)} is outside the source root ${rel(root)}, so it has no package`)
  }
  const segments = newDir.slice(root.length + 1).split('/')
  if (!segments.every(segment => IDENTIFIER_RE.test(segment))) {
    return refuse(`${rel(newDir)} is not a valid package name`)
  }

  const topLevel = scanSymbols(source, lang).filter(entry => entry.depth === 0)
  const stem = basename(from, extname(from))
  if (lang === 'java' && basename(to, extname(to)) !== stem && topLevel.some(entry => entry.name === stem)) {
    return refuse(`Java names a public class after its file; move ${stem} under its own name, then rename the class`)
  }
  const names = [...new Set(topLevel.map(entry => entry.name))]
  if (names.length === 0 && lang !== 'kotlin' && lang !== 'scala') names.push(stem)
  // Kotlin and Scala use top-level functions and values bare across a package;
  // in Java and Groovy only a type can be.
  const importable =
    lang === 'kotlin' || lang === 'scala' ? names : names.filter(name => UPPERCASE_START_RE.test(name))
  const packagePrivate = new Set(
    lang === 'java' ? topLevel.filter(entry => !PUBLIC_RE.test(entry.signature)).map(entry => entry.name) : [],
  )
  return { from, to, oldPackage: clause.name, newPackage: segments.join('.'), names, importable, packagePrivate }
}

function isUnderMovedDir(dir: string, movedDirs: ReadonlyMap<string, string>): boolean {
  for (const from of movedDirs.keys()) {
    if (dir === from || dir.startsWith(`${from}/`)) return true
  }
  return false
}

function buildTable(ctx: MoveContext): JvmMoveTable {
  const placed: PlacedFile[] = []
  const refused = new Map<string, Refusal>()
  for (const move of ctx.moves) {
    const lang = detectOutlineLangFromPath(move.from)
    if (!isJvmLang(lang)) continue
    const result = placeFile(move.from, move.to, lang, ctx)
    if ('reason' in result) refused.set(move.from, result)
    else if (result.oldPackage !== result.newPackage) placed.push(result)
  }

  const types = new Map<string, string>()
  const packages = new Map<string, string>()
  const conflicting = new Set<string>()
  const owners = new Map<string, string[]>()
  const own = (name: string, from: string): void => {
    owners.set(name, [...(owners.get(name) ?? []), from])
  }
  for (const file of placed) {
    for (const name of file.names) {
      types.set(`${file.oldPackage}.${name}`, `${file.newPackage}.${name}`)
      own(`${file.oldPackage}.${name}`, file.from)
    }
    own(file.oldPackage, file.from)
    // A package is renamed as a whole only when its directory moved: then no
    // type of it is left behind for `import a.b.*` to still mean.
    if (!isUnderMovedDir(dirname(file.from), ctx.movedDirs)) continue
    const known = packages.get(file.oldPackage)
    if (known !== undefined && known !== file.newPackage) conflicting.add(file.oldPackage)
    packages.set(file.oldPackage, file.newPackage)
  }
  for (const name of conflicting) packages.delete(name)

  return { placed, placedByFrom: new Map(placed.map(file => [file.from, file])), refused, types, packages, owners }
}

const tables = new WeakMap<MoveContext, JvmMoveTable>()

function tableFor(ctx: MoveContext): JvmMoveTable {
  let table = tables.get(ctx)
  if (!table) {
    table = buildTable(ctx)
    tables.set(ctx, table)
  }
  return table
}

// ---------------------------------------------------------------------------
// Rewrites
// ---------------------------------------------------------------------------

/**
 * The longest prefix of `name` that names a moved type — `a.b.Foo` in
 * `a.b.Foo.Inner.CONST` or `a.b.Foo$Inner` — and what it becomes; a package
 * moved whole only when it is the whole name (`import a.b.*`, `"a.b"`).
 */
function remap(name: string, table: JvmMoveTable): { length: number; after: string } | null {
  for (let end = name.length; end > 0; ) {
    const prefix = name.slice(0, end)
    const type = table.types.get(prefix)
    if (type !== undefined) return { length: end, after: type }
    const rest = name.slice(end)
    if (rest === '' || rest === '._') {
      const pkg = table.packages.get(prefix)
      if (pkg !== undefined) return { length: end, after: pkg }
    }
    end = Math.max(name.lastIndexOf('.', end - 1), name.lastIndexOf('$', end - 1))
  }
  return null
}

function kindAt(regions: Uint8Array, offset: number): ReferenceKind {
  const region = regions[offset]
  return region === STRING ? 'path' : region === COMMENT ? 'mention' : 'import'
}

export function qualifiedNameEdits(
  file: CandidateFile,
  table: JvmMoveTable,
  kindOf: (offset: number) => ReferenceKind,
  skip: ReadonlySet<number>,
): ReferenceEdit[] {
  const edits: ReferenceEdit[] = []
  for (const m of file.source.matchAll(QUALIFIED_NAME_RE)) {
    if (skip.has(m.index)) continue
    const hit = remap(m[0], table)
    if (!hit) continue
    const prefix = m[0].slice(0, hit.length)
    const owners = table.owners.get(prefix) ?? []
    edits.push({
      file: file.absPath,
      offset: m.index,
      before: prefix,
      after: hit.after,
      kind: kindOf(m.index),
      ...(owners.length > 0 && { targets: owners }),
    })
  }
  return edits
}

/**
 * A Scala selector group that names a moved type, `import a.b.{Foo, Bar}`:
 * the moved selectors leave for an import of their new package, the others stay.
 */
function groupEdit(file: CandidateFile, line: ImportLine, table: JvmMoveTable): ReferenceEdit | null {
  if (!line.group || remap(line.name, table)) return null
  const byPackage = new Map<string, string[]>()
  let moved = false
  const owners = new Set<string>()
  for (const selector of line.group.text.slice(2, -1).split(',')) {
    const text = selector.trim()
    if (!text) continue
    const oldName = `${line.name}.${SELECTOR_NAME_RE.exec(text)?.[0] ?? ''}`
    const target = table.types.get(oldName)
    if (target !== undefined) moved = true
    for (const owner of table.owners.get(oldName) ?? []) owners.add(owner)
    const pkg = target === undefined ? line.name : target.slice(0, target.lastIndexOf('.'))
    byPackage.set(pkg, [...(byPackage.get(pkg) ?? []), text])
  }
  if (!moved) return null
  const imports = [...byPackage].map(([pkg, selectors]) =>
    selectors.length === 1 && IDENTIFIER_RE.test(selectors[0]!) ? `${pkg}.${selectors[0]}` : `${pkg}.{${selectors.join(', ')}}`,
  )
  const end = line.group.offset + line.group.text.length
  return {
    file: file.absPath,
    offset: line.nameOffset,
    before: file.source.slice(line.nameOffset, end),
    after: imports.join(`\n${line.indent}import `),
    kind: 'import',
    ...(owners.size > 0 && { targets: [...owners] }),
  }
}

/**
 * The import lines a file needs once the moved types leave the package it
 * reached them through, each with the moved file that declares it.
 */
function neededImports(
  file: CandidateFile,
  lang: JvmLang,
  parsed: ParsedSource,
  ctx: MoveContext,
  table: JvmMoveTable,
  skipped: SkippedReference[],
): Map<string, string | null> {
  const needed = new Map<string, string | null>()
  const self = table.placedByFrom.get(file.absPath)
  const ownPackage = parsed.packages[0]?.name ?? ''
  const packageAfter = self ? self.newPackage : ownPackage
  const imported = importedNames(parsed)
  const declared = new Set(scanSymbols(file.source, lang).map(entry => entry.name))
  const visible = (name: string): boolean => imported.has(name) || declared.has(name)
  const notPublic = (name: string, at: number, reason: string): void => {
    skipped.push({ file: file.absPath, offset: at, text: name, reason })
  }

  // The file reached a moved type bare: it shared its old package, or imported
  // that package with a wildcard that no longer holds it.
  const wildcards = new Set(
    parsed.imports.filter(line => line.wildcard && !line.isStatic && !table.packages.has(line.name)).map(line => line.name),
  )
  for (const owner of table.placed) {
    if (owner.from === file.absPath || owner.newPackage === packageAfter) continue
    const sharedPackage = ownPackage !== '' && owner.oldPackage === ownPackage
    if (!sharedPackage && !wildcards.has(owner.oldPackage)) continue
    for (const name of owner.importable) {
      if (visible(name)) continue
      const at = firstUse(parsed, name)
      if (at < 0) continue
      if (owner.packagePrivate.has(name)) {
        notPublic(name, at, `${name} is not public, so it is not visible here once it moves to ${owner.newPackage}`)
        continue
      }
      needed.set(`${owner.newPackage}.${name}`, owner.from)
    }
  }

  // The moved file used its old siblings bare.
  if (!self) return needed
  const oldDir = dirname(self.from)
  const seen = new Set<string>()
  for (const m of parsed.masked.matchAll(TYPE_NAME_USE_RE)) {
    const name = m[0]
    if (seen.has(name) || inRanges(parsed.statements, m.index)) continue
    seen.add(name)
    if (visible(name) || self.names.includes(name)) continue
    const sibling = SOURCE_EXTENSIONS.map(ext => join(oldDir, `${name}${ext}`)).find(path => ctx.fileExists(path))
    if (!sibling) continue
    const movedSibling = table.placedByFrom.get(sibling)
    if (movedSibling) {
      if (movedSibling.newPackage === self.newPackage || !movedSibling.names.includes(name)) continue
      if (movedSibling.packagePrivate.has(name)) {
        notPublic(name, m.index, `${name} is not public, so this file cannot see it from ${self.newPackage}`)
        continue
      }
      needed.set(`${movedSibling.newPackage}.${name}`, movedSibling.from)
      continue
    }
    // Moved but refused: where it lands has no package to import from.
    if (ctx.destinationOf.has(sibling)) continue
    const siblingLang = detectOutlineLangFromPath(sibling)
    const siblingSource = ctx.readConfig(sibling)
    if (siblingSource !== null && isJvmLang(siblingLang)) {
      const entry = scanSymbols(siblingSource, siblingLang).find(e => e.depth === 0 && e.name === name)
      if (!entry) continue
      if (siblingLang === 'java' && !PUBLIC_RE.test(entry.signature)) {
        notPublic(name, m.index, `${name} is not public in ${self.oldPackage}, so this file cannot see it from ${self.newPackage}`)
        continue
      }
    }
    needed.set(`${self.oldPackage}.${name}`, null)
  }
  return needed
}

/** One insertion of import lines at a line start: after the last import, else after the package clause. */
export function importInsertion(
  file: CandidateFile,
  lang: JvmLang,
  parsed: ParsedSource,
  names: readonly string[],
  targets: readonly string[] = [],
): ReferenceEdit {
  // Scala imports anywhere; only an unindented one is the file's import block.
  const anchor = parsed.imports.filter(line => line.indent === '').at(-1)
  const clause = parsed.packages[0]
  const semicolon = lang === 'java' || (anchor ?? clause)?.hasSemicolon === true ? ';' : ''
  const lines = names.map(name => `import ${name}${semicolon}`)
  const edit = (offset: number, after: string): ReferenceEdit => ({
    file: file.absPath,
    offset,
    before: '',
    after,
    kind: 'import',
    ...(targets.length > 0 && { targets }),
  })
  const lineEnd = anchor?.end ?? clause?.end
  if (lineEnd === undefined) return edit(0, `${lines.join('\n')}\n\n`)
  const blankLine = anchor ? '' : '\n'
  if (lineEnd >= file.source.length) return edit(file.source.length, `\n${blankLine}${lines.join('\n')}`)
  return edit(lineEnd + 1, `${blankLine}${lines.map(line => `${line}\n`).join('')}`)
}

function byOffsetInsertionsFirst(a: ReferenceEdit, b: ReferenceEdit): number {
  return a.offset - b.offset || a.before.length - b.before.length
}

export function sourceReferences(file: CandidateFile, lang: JvmLang, ctx: MoveContext, table: JvmMoveTable): FileReferences {
  const parsed = parseSource(file.source, lang)
  const edits: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  const refusal = table.refused.get(file.absPath)
  if (refusal) skipped.push({ file: file.absPath, ...refusal })

  // A package clause is rewritten only for a moved file, and from where it
  // lands — never as one more qualified name: a file of the same package in
  // another source root stays where it is.
  const clauses = new Set(parsed.packages.map(clause => clause.offset))
  edits.push(...qualifiedNameEdits(file, table, offset => kindAt(parsed.regions, offset), clauses))
  for (const line of parsed.imports) {
    const edit = groupEdit(file, line, table)
    if (edit) edits.push(edit)
  }
  const self = table.placedByFrom.get(file.absPath)
  const clause = parsed.packages[0]
  if (self && clause) {
    edits.push({ file: file.absPath, offset: clause.offset, before: clause.name, after: self.newPackage, kind: 'declaration' })
  }
  const needed = neededImports(file, lang, parsed, ctx, table, skipped)
  if (needed.size > 0) {
    const owners = [...new Set([...needed.values()].filter((owner): owner is string => owner !== null))]
    edits.push(importInsertion(file, lang, parsed, [...needed.keys()].sort(), owners))
  }
  return { edits: edits.sort(byOffsetInsertionsFirst), skipped }
}

export const jvmAdapter: NameAdapter = {
  id: 'jvm',

  appliesTo(file) {
    return (
      isJvmLang(file.lang) ||
      (file.lang !== null && CLASS_NAMING_LANGS.has(file.lang)) ||
      SERVICE_FILE_RE.test(file.absPath)
    )
  },

  searchTerms(ctx) {
    const terms = new Set<string>()
    for (const file of tableFor(ctx).placed) {
      for (const name of file.names) terms.add(name)
      terms.add(file.oldPackage)
    }
    return [...terms]
  },

  references(file, ctx) {
    const table = tableFor(ctx)
    if (table.placed.length === 0 && table.refused.size === 0) return { edits: [], skipped: [] }
    if (isJvmLang(file.lang)) return sourceReferences(file, file.lang, ctx, table)
    // XML, properties, YAML, service files: a class name there is a value, never code.
    return { edits: qualifiedNameEdits(file, table, () => 'mention', new Set()), skipped: [] }
  },
}
