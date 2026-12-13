// Kotlin's half of a declaration move: top-level `fun`, `val`, `class`,
// `object` and `interface` declarations between .kt files.
//
// Within one package nothing that names them changes; the destination only
// needs the imports the moved code uses (and, when new, the package line).
// Across packages a moved name is `new.pkg.Name` from then on, so:
//
//   - the destination also imports what the moved code used bare from its old
//     package: the declarations that stay in the source and the old package's
//     other files;
//   - the source imports back the moved names it still uses;
//   - every file naming `old.pkg.Name` — an import, a qualified use, a class
//     name in XML — is rewritten, and a file of the old package that used the
//     name bare gets an import. That is the JVM file-move adapter's rewrite
//     (names/jvm.ts), run with a table holding only the moved names.
//
// Either way a `private` top-level declaration is private to its FILE, so one
// the other side still uses becomes `internal` (and the result says so), and
// Java reaches a top-level function through the file class (`TextKt.parse`),
// which a move renames: those calls are listed, not rewritten. Kotlin has no
// re-export, so `reexport` is refused.

import { basename, dirname, extname, join, relative } from 'path'

import { escapeRegExp } from 'src/shared/text/stringUtils.js'
import { scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type { OutlineLang, SymbolEntry } from 'src/tools/shared/codeOutline/types.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { applyEdits } from 'src/tools/RefactorTool/plan.js'
import { cutEdits, type DeclarationBlock } from 'src/tools/RefactorTool/declarations/blocks.js'
import type {
  DeclarationAdapter,
  DeclarationPlan,
  DeclarationPlanParams,
} from 'src/tools/RefactorTool/declarations/types.js'
import {
  type ImportLine,
  importInsertion,
  type JvmLang,
  type JvmMoveTable,
  type ParsedSource,
  parseSource,
  type PlacedFile,
  qualifiedNameEdits,
  sourceReferences,
} from 'src/tools/RefactorTool/references/names/jvm.js'
import { applyLineEdits } from 'src/tools/RefactorTool/declarations/adapters/lineEdits.js'
import { virtualMove } from 'src/tools/RefactorTool/declarations/adapters/spelling.js'
import type { CandidateFile, ReferenceEdit, SkippedReference } from 'src/tools/RefactorTool/references/types.js'

const JVM_SOURCE_LANGS: ReadonlySet<OutlineLang> = new Set<OutlineLang>(['java', 'kotlin', 'scala', 'groovy'])
/** Files that name classes by their fully-qualified name without being JVM source. */
const CLASS_NAMING_LANGS: ReadonlySet<OutlineLang> = new Set<OutlineLang>(['xml', 'properties', 'yaml'])
const SERVICE_FILE_RE = /\/META-INF\/services\/[^/]+$/
/** What Kotlin calls bare across a package without a type: functions and properties. */
const CALLABLE_KINDS: ReadonlySet<string> = new Set(['function', 'const', 'variable', 'property'])
const IDENTIFIER_RE = /[A-Za-z_][\w]*/g
const SEGMENT_RE = /^[A-Za-z_][\w$]*$/
const DECLARATION_KEYWORD_RE = /\b(?:fun|val|var|class|object|interface|typealias)\b/
const PRIVATE_RE = /\bprivate\b/
const JVM_NAME_RE = /@file\s*:\s*JvmName\s*\(\s*"([^"]+)"\s*\)/
const TRAILING_NEWLINES_RE = /\n*$/
const SOURCE_EXTENSIONS = ['.kt', '.java'] as const

/**
 * Names an import can bring in without the code ever spelling them: the
 * operator conventions (`by lazy` calls `getValue`, `a + b` calls `plus`).
 * Such an import is copied with the code and never removed from the source.
 */
const OPERATOR_NAMES: ReadonlySet<string> = new Set([
  'getValue', 'setValue', 'provideDelegate', 'invoke', 'get', 'set', 'contains', 'iterator', 'next', 'hasNext',
  'plus', 'minus', 'times', 'div', 'rem', 'mod', 'rangeTo', 'rangeUntil', 'unaryPlus', 'unaryMinus', 'not', 'inc',
  'dec', 'compareTo', 'equals', 'plusAssign', 'minusAssign', 'timesAssign', 'divAssign', 'remAssign',
  'component1', 'component2', 'component3', 'component4', 'component5',
])

type FileEdit = { offset: number; before: string; after: string }

function fail(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

function lineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
  return starts
}

function nextLineStart(text: string, offset: number): number {
  const eol = text.indexOf('\n', offset)
  return eol < 0 ? text.length : eol + 1
}

function within(offset: number, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
  return ranges.some(range => offset >= range.start && offset < range.end)
}

/** Identifiers of the masked text in [start, end), outside `skip` — after a dot too: an extension call names its import. */
function identifiersIn(masked: string, start: number, end: number, skip: ReadonlyArray<{ start: number; end: number }>): Set<string> {
  const found = new Set<string>()
  for (const m of masked.slice(start, end).matchAll(IDENTIFIER_RE)) {
    if (!within(start + m.index, skip)) found.add(m[0])
  }
  return found
}

function bindingOf(line: ImportLine): string | null {
  if (line.wildcard || line.group) return null
  return line.alias ?? line.name.slice(line.name.lastIndexOf('.') + 1)
}

/** The import as it reads after `import `: `a.b.C`, `a.b.*`, `a.b.c as d`. */
function importText(line: ImportLine): string {
  return `${line.name}${line.wildcard ? '.*' : ''}${line.alias ? ` as ${line.alias}` : ''}`
}

/** The file class Java calls a Kotlin file's top-level functions through: `@file:JvmName`, else `<Stem>Kt`. */
function facadeOf(text: string | null, path: string): string {
  const named = text === null ? null : JVM_NAME_RE.exec(text)
  if (named) return named[1]!
  const stem = basename(path, extname(path))
  return `${stem.charAt(0).toUpperCase()}${stem.slice(1)}Kt`
}

/** Where `private` sits in the modifiers of the declaration starting on `line`, or -1. */
function privateModifier(masked: string, starts: readonly number[], line: number): number {
  const start = starts[line - 1]
  if (start === undefined) return -1
  const text = masked.slice(start, nextLineStart(masked, start))
  const keyword = DECLARATION_KEYWORD_RE.exec(text)
  const m = PRIVATE_RE.exec(keyword ? text.slice(0, keyword.index) : text)
  return m ? start + m.index : -1
}

function isClassLike(entry: SymbolEntry): boolean {
  return !CALLABLE_KINDS.has(entry.kind)
}

// ---------------------------------------------------------------------------
// The destination's package
// ---------------------------------------------------------------------------

/** The package of the Kotlin or Java files already in `dir` (or a batch's earlier entries put there), or null. */
function packageOfDirectory(dir: string, p: DeclarationPlanParams): string | null {
  for (const name of p.listDir(dir)) {
    const ext = extname(name)
    if (ext !== '.kt' && ext !== '.java') continue
    const text = p.readConfig(join(dir, name))
    const clause = text === null ? undefined : parseSource(text, ext === '.kt' ? 'kotlin' : 'java').packages[0]
    if (clause) return clause.name
  }
  return null
}

/**
 * An existing destination's package is its clause. A new one in the source's
 * directory shares its package; elsewhere it is the directory under the
 * source root (the source's directory less its package path), or failing
 * that the package of the files already there.
 */
function destinationPackage(p: DeclarationPlanParams, oldPackage: string, dest: ParsedSource | null): string | { error: string } {
  const rel = (path: string): string => relative(p.root, path) || path
  if (dest) {
    if (dest.packages.length > 1) return fail(`${rel(p.dest.absPath)} has more than one package clause.`)
    return dest.packages[0]?.name ?? ''
  }
  const sourceDir = dirname(p.source.absPath)
  const destDir = dirname(p.dest.absPath)
  if (sourceDir === destDir) return oldPackage
  const packagePath = oldPackage.split('.').join('/')
  if (oldPackage && sourceDir.endsWith(`/${packagePath}`)) {
    const root = sourceDir.slice(0, sourceDir.length - packagePath.length - 1)
    if (destDir.startsWith(`${root}/`)) {
      const segments = destDir.slice(root.length + 1).split('/')
      if (!segments.every(segment => SEGMENT_RE.test(segment))) return fail(`${rel(destDir)} is not a valid package name.`)
      return segments.join('.')
    }
  }
  return (
    packageOfDirectory(destDir, p) ??
    fail(
      `cannot tell which package ${rel(p.dest.absPath)} belongs to: ${rel(destDir)} is not under ${rel(p.source.absPath)}'s source root and holds no Kotlin or Java file. Create it with its package clause first.`,
    )
  )
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/**
 * Top-level declarations of the old package's other files in the source's
 * directory, by name — through the plan's view, so a sibling an earlier entry
 * of a batch created counts as it would on disk.
 */
function siblingNames(p: DeclarationPlanParams, oldPackage: string): Set<string> {
  const names = new Set<string>()
  const dir = dirname(p.source.absPath)
  for (const name of p.listDir(dir)) {
    const ext = extname(name)
    const path = join(dir, name)
    if (!SOURCE_EXTENSIONS.includes(ext as (typeof SOURCE_EXTENSIONS)[number]) || path === p.source.absPath || path === p.dest.absPath) continue
    const text = p.readConfig(path)
    if (text === null) continue
    const lang: JvmLang = ext === '.kt' ? 'kotlin' : 'java'
    const parsed = parseSource(text, lang)
    if ((parsed.packages[0]?.name ?? '') !== oldPackage) continue
    const starts = lineStarts(text)
    for (const entry of scanSymbols(text, lang)) {
      // A private declaration is the file's own; the moved code never saw it.
      if (entry.depth === 0 && privateModifier(parsed.masked, starts, entry.startLine) < 0) names.add(entry.name)
    }
  }
  return names
}

function planKotlin(p: DeclarationPlanParams): DeclarationPlan | { error: string } {
  if (p.reexport) {
    return fail('Kotlin has no re-export: code imports a declaration from where it is. Move without `reexport`, and the files that import it are rewritten.')
  }
  const rel = (path: string): string => relative(p.root, path) || path
  const sourceDisplay = rel(p.source.absPath)
  const destDisplay = rel(p.dest.absPath)
  const source = parseSource(p.source.text, 'kotlin')
  if (source.packages.length > 1) return fail(`${sourceDisplay} has more than one package clause.`)
  const oldPackage = source.packages[0]?.name ?? ''
  const destParsed = p.dest.text !== null && p.dest.text.trim() !== '' ? parseSource(p.dest.text, 'kotlin') : null
  const newPackage = destinationPackage(p, oldPackage, destParsed)
  if (typeof newPackage !== 'string') return newPackage
  if ((oldPackage === '') !== (newPackage === '')) {
    return fail(`${oldPackage ? destDisplay : sourceDisplay} is in the default package, and nothing can import from there; give it a package clause first.`)
  }
  const samePackage = oldPackage === newPackage

  const blocks = [...p.blocks].sort((a, b) => a.start - b.start)
  const moved = new Set(p.moved)
  const masked = source.masked
  const starts = lineStarts(p.source.text)
  const imports = source.imports.filter(line => line.indent === '')
  const statements = source.statements
  const usedInMoved = new Set<string>()
  for (const block of blocks) for (const name of identifiersIn(masked, block.start, block.end, [])) usedInMoved.add(name)
  const usedInRest = identifiersIn(masked, 0, masked.length, [...blocks, ...statements])
  const warnings: string[] = []
  // Kotlin keeps one blank line between top-level declarations: the engine's own cut.
  const sourceEdits: FileEdit[] = [...cutEdits(p.source.text, blocks)]

  // A private declaration is private to its file: whichever side still needs it gets `internal`.
  const staying = p.topLevel.filter(entry => entry.depth === 0 && !moved.has(entry.name))
  for (const entry of staying) {
    const at = privateModifier(masked, starts, entry.startLine)
    if (at < 0 || !usedInMoved.has(entry.name)) continue
    sourceEdits.push({ offset: at, before: 'private', after: 'internal' })
    warnings.push(`${entry.name} was private to ${sourceDisplay}; it is internal now, so the moved code still reaches it.`)
  }
  const blockEdits = new Map<DeclarationBlock, FileEdit[]>()
  for (const block of blocks) {
    for (const entry of block.entries) {
      const at = privateModifier(masked, starts, entry.startLine)
      if (at < 0 || !usedInRest.has(entry.name)) continue
      blockEdits.set(block, [...(blockEdits.get(block) ?? []), { offset: at - block.start, before: 'private', after: 'internal' }])
      warnings.push(`${entry.name} was private to ${sourceDisplay}, which still uses it; it is internal now.`)
    }
  }

  // The imports the moved code uses go with it; the ones only it used leave the source.
  const destImports: string[] = []
  const bound = new Set<string>()
  for (const line of imports) {
    const binding = bindingOf(line)
    const operator = binding !== null && OPERATOR_NAMES.has(binding)
    if (binding !== null && !operator && usedInMoved.has(binding) && !usedInRest.has(binding)) {
      sourceEdits.push({ offset: line.start, before: p.source.text.slice(line.start, nextLineStart(p.source.text, line.end)), after: '' })
    }
    if (binding !== null && !usedInMoved.has(binding) && !operator) continue
    if (binding !== null) bound.add(binding)
    // An import of the destination's own package is redundant there.
    if (line.wildcard ? line.name === newPackage : line.alias === null && line.name === `${newPackage}.${binding}`) continue
    destImports.push(importText(line))
  }

  const sourceImports: string[] = []
  if (!samePackage) {
    // What the moved code used bare from its old package now needs an import.
    const fromOldPackage = new Set([...staying.map(entry => entry.name), ...siblingNames(p, oldPackage)])
    for (const name of [...fromOldPackage].sort()) {
      if (usedInMoved.has(name) && !moved.has(name) && !bound.has(name)) destImports.push(`${oldPackage}.${name}`)
    }
    for (const name of p.moved) if (usedInRest.has(name)) sourceImports.push(`${newPackage}.${name}`)
  }

  let sourceText = applyLineEdits(p.source.text, sourceEdits)
  if (sourceImports.length > 0) {
    const file = { absPath: p.source.absPath, source: sourceText, lang: 'kotlin' as const }
    sourceText = applyEdits(sourceText, [importInsertion(file, 'kotlin', parseSource(sourceText, 'kotlin'), sourceImports)])
  }

  const blockText = blocks
    .map(block => applyEdits(block.text, blockEdits.get(block) ?? []).replace(TRAILING_NEWLINES_RE, '\n'))
    .join('\n')
  const destination = destinationText(p, destParsed, newPackage, oldPackage, destImports, blockText, moved)

  const { importerEdits, skipped } = importerReferences(p, oldPackage, newPackage, samePackage)
  return { source: sourceText, destination, importerEdits, skipped, warnings }
}

function destinationText(
  p: DeclarationPlanParams,
  dest: ParsedSource | null,
  newPackage: string,
  oldPackage: string,
  imports: readonly string[],
  blockText: string,
  moved: ReadonlySet<string>,
): string {
  const sorted = [...new Set(imports)].sort()
  if (dest === null || p.dest.text === null) {
    const header = [newPackage ? `package ${newPackage}` : '', sorted.map(line => `import ${line}`).join('\n')].filter(Boolean)
    return header.length > 0 ? `${header.join('\n\n')}\n\n${blockText}` : blockText
  }
  // The destination's imports of the moved names are its own declarations now.
  const text = p.dest.text
  const removals: FileEdit[] = []
  const has = new Set<string>()
  for (const line of dest.imports.filter(line => line.indent === '')) {
    const binding = bindingOf(line)
    if (binding !== null && moved.has(binding) && line.name === `${oldPackage}.${binding}`) {
      removals.push({ offset: line.start, before: text.slice(line.start, nextLineStart(text, line.end)), after: '' })
      continue
    }
    has.add(importText(line))
    if (binding !== null) has.add(binding)
  }
  let updated = applyLineEdits(text, removals)
  const missing = sorted.filter(line => !has.has(line) && !has.has(line.split(' as ')[1] ?? line.slice(line.lastIndexOf('.') + 1)))
  if (missing.length > 0) {
    const file = { absPath: p.dest.absPath, source: updated, lang: 'kotlin' as const }
    updated = applyEdits(updated, [importInsertion(file, 'kotlin', parseSource(updated, 'kotlin'), missing)])
  }
  return `${updated.replace(TRAILING_NEWLINES_RE, '\n')}\n${blockText}`
}

// ---------------------------------------------------------------------------
// Importers
// ---------------------------------------------------------------------------

function tableOf(p: DeclarationPlanParams, oldPackage: string, newPackage: string, importable: readonly string[]): JvmMoveTable {
  const placed: PlacedFile = {
    from: p.source.absPath,
    to: p.dest.absPath,
    oldPackage,
    newPackage,
    names: p.moved,
    importable,
    packagePrivate: new Set(),
  }
  return {
    placed: [placed],
    placedByFrom: new Map([[placed.from, placed]]),
    refused: new Map(),
    types: new Map(p.moved.map(name => [`${oldPackage}.${name}`, `${newPackage}.${name}`])),
    packages: new Map(),
    // A declaration move moves no file: nothing for `reexport` on a file move to follow.
    owners: new Map(),
  }
}

/** Java names a Kotlin property by its accessors: `getCount()`, `setCount(…)`, `isReady()`. */
function javaNamesOf(entry: SymbolEntry): string[] {
  if (entry.kind === 'function') return [entry.name]
  const capitalized = `${entry.name.charAt(0).toUpperCase()}${entry.name.slice(1)}`
  return [entry.name, `get${capitalized}`, `set${capitalized}`]
}

/** Java calls through the old file class: listed, since the class they go through is renamed. */
function facadeSkips(
  file: CandidateFile,
  parsed: ParsedSource,
  oldPackage: string,
  facade: string,
  destFacade: string,
  callables: ReadonlyMap<string, string>,
  destDisplay: string,
): SkippedReference[] {
  const skipped: SkippedReference[] = []
  const reason = (name: string): string =>
    `Java calls ${name} through the file class ${facade}; after the move it is ${destFacade}.${name} (${destDisplay})`
  const qualifiedFacade = oldPackage ? `${oldPackage}.${facade}` : facade
  for (const line of parsed.imports) {
    if (!line.isStatic) continue
    const member = line.name.startsWith(`${qualifiedFacade}.`) ? line.name.slice(qualifiedFacade.length + 1) : null
    const moved = member === null ? null : callables.get(member)
    if (moved) skipped.push({ file: file.absPath, offset: line.nameOffset, text: line.name, reason: reason(moved) })
  }
  const use = new RegExp(`(?<![\\w$.])${escapeRegExp(facade)}\\s*\\.\\s*([A-Za-z_][\\w$]*)`, 'g')
  for (const m of parsed.masked.matchAll(use)) {
    const moved = callables.get(m[1]!)
    if (moved && !within(m.index, parsed.statements)) skipped.push({ file: file.absPath, offset: m.index, text: m[0], reason: reason(moved) })
  }
  return skipped
}

function importerReferences(
  p: DeclarationPlanParams,
  oldPackage: string,
  newPackage: string,
  samePackage: boolean,
): { importerEdits: ReferenceEdit[]; skipped: SkippedReference[] } {
  const importerEdits: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  const movedEntries = p.blocks.flatMap(block => block.entries)
  const classLike = movedEntries.filter(isClassLike).map(entry => entry.name)
  const callables = new Map<string, string>()
  for (const entry of movedEntries) if (!isClassLike(entry)) for (const name of javaNamesOf(entry)) callables.set(name, entry.name)
  const facade = facadeOf(p.source.text, p.source.absPath)
  const destFacade = facadeOf(p.dest.text, p.dest.absPath)
  const ctx = virtualMove(p.root, p.source.absPath, p.dest.absPath, p)
  // Kotlin, Scala and Groovy use a top-level function bare; Java only a class.
  const tables = samePackage
    ? null
    : { kotlin: tableOf(p, oldPackage, newPackage, p.moved), java: tableOf(p, oldPackage, newPackage, classLike) }

  for (const file of p.candidates) {
    if (file.lang !== null && JVM_SOURCE_LANGS.has(file.lang)) {
      const lang = file.lang as JvmLang
      if (tables) {
        const refs = sourceReferences(file, lang, ctx, lang === 'java' ? tables.java : tables.kotlin)
        importerEdits.push(...refs.edits)
        skipped.push(...refs.skipped)
      }
      if (lang === 'java' && callables.size > 0 && (facade !== destFacade || !samePackage)) {
        const parsed = parseSource(file.source, 'java')
        skipped.push(...facadeSkips(file, parsed, oldPackage, facade, destFacade, callables, relative(p.root, p.dest.absPath)))
      }
      continue
    }
    if (tables && ((file.lang !== null && CLASS_NAMING_LANGS.has(file.lang)) || SERVICE_FILE_RE.test(file.absPath))) {
      importerEdits.push(...qualifiedNameEdits(file, tables.java, () => 'mention', new Set()))
    }
  }
  return { importerEdits, skipped }
}

export const kotlinDeclarationAdapter: DeclarationAdapter = {
  id: 'kotlin',
  appliesTo: lang => lang === 'kotlin',
  plan: planKotlin,
}
