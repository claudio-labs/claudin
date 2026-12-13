// Python names a module by its dotted path under an import root —
// `app.services.languages` is app/services/languages.py under the project root —
// so moving a file changes NAMES the path resolver cannot see:
// `from app.services.languages import X`, `from .languages import X`,
// `import app.services.languages`, `mock.patch("app.services.languages.f")`.
//
// Every name is resolved against the tree BEFORE the move — an absolute one
// through the import roots, a relative one from the file's own package — and is
// rewritten only when it lands on a moved module or package, to the name the new
// location has under the same root. Statements are read off the string/comment
// mask, so the module's name inside a docstring or a comment is never taken for
// an import; a module name built at run time is returned as skipped, not guessed.

import { basename, dirname, isAbsolute, join, relative, sep } from 'path'

import { maskSourceForLang } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type {
  CandidateFile,
  FileReferences,
  MoveContext,
  MovedFile,
  NameAdapter,
  ReferenceKind,
} from 'src/tools/RefactorTool/references/types.js'

const PY_FILE_RE = /\.pyi?$/
const INIT_FILE_RE = /^__init__\.pyi?$/
const IDENT_RE = /^[\p{L}_][\p{L}\p{N}_]*$/u
const IDENT_START_RE = /[\p{L}_]/u
const IDENT_CHAR_RE = /[\p{L}\p{N}_]/u
const WHITESPACE_RE = /\s/
const BLANK_RE = /^[ \t]*$/
const PATH_SEP_RE = /[\\/]/
const STRING_PREFIX_CHAR_RE = /[rRbBuUfF]/
const F_PREFIX_RE = /[fF]/
/** An import statement opens a line, or follows `;` or a block's `:` (`if x: import y`). */
const STATEMENT_RE = /(?:^|[;:])[ \t]*(from|import)(?![\p{L}\p{N}_])/gmu
/** `a.b.c` in code, not the tail of a longer attribute chain (`self.a.b`). */
const DOTTED_CHAIN_RE = /(?<![\p{L}\p{N}_.])[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)+/gu
const IMPORT_CALL_RE = /(?<![\p{L}\p{N}_])(?:__import__|import_module)[ \t]*\(/gu
/** `a.b.c`, `a.b.c:attr`, or an entry point `name = a.b.c:attr`. */
const MODULE_STRING_RE =
  /^((?:[\w.-]+[ \t]*=[ \t]*)?)([\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*)(:[\p{L}_][\p{L}\p{N}_.]*)?$/u
/** `"config.py"` is a file name, not module `config` and its attribute `py`. */
const FILE_EXTENSION_RE = /^(?:py|pyi|pyc|pyx|pxd|so|txt|json|toml|cfg|ini|md|rst|ya?ml|csv|html?|log|sql|sh|lock|db|sqlite3?)$/

const PROJECT_FILES = ['pyproject.toml', 'setup.cfg', 'setup.py'] as const
const INIT_FILES = ['__init__.py', '__init__.pyi'] as const
const MODULE_EXTS = ['.py', '.pyi'] as const
/** Longer strings are prose or data, never a module name. */
const MAX_MODULE_STRING = 300
const MAX_SKIPPED_TEXT = 200

// ---------------------------------------------------------------------------
// The move, indexed once
// ---------------------------------------------------------------------------

/** What every candidate of one move shares; built on the first call and kept per context. */
export type MoveIndex = {
  ctx: MoveContext
  /** The moves of `.py`/`.pyi` files. */
  moves: MovedFile[]
  /** Moved directories that hold a moved Python file: whole packages. */
  packages: string[]
  /** Every directory above a moved Python file: a name built at run time under one may reach it. */
  dirsAboveMoved: Set<string>
  /** The import roots of the moved files' projects, at both ends. */
  movedRoots: string[]
  files: Map<string, boolean>
  dirs: Map<string, boolean>
  rootsAbove: Map<string, string[]>
  rootsOf: Map<string, string[]>
}

const indexes = new WeakMap<MoveContext, MoveIndex>()

export function moveIndex(ctx: MoveContext): MoveIndex {
  const known = indexes.get(ctx)
  if (known) return known
  const moves = ctx.moves.filter(move => PY_FILE_RE.test(move.from))
  const index: MoveIndex = {
    ctx,
    moves,
    packages: [...ctx.movedDirs.keys()].filter(dir =>
      moves.some(move => isBelow(dir, move.from)),
    ),
    dirsAboveMoved: new Set(),
    movedRoots: [],
    files: new Map(),
    dirs: new Map(),
    rootsAbove: new Map(),
    rootsOf: new Map(),
  }
  for (const move of moves) {
    let dir = dirname(move.from)
    while (isWithin(ctx.root, dir) && !index.dirsAboveMoved.has(dir)) {
      index.dirsAboveMoved.add(dir)
      if (dir === ctx.root) break
      dir = dirname(dir)
    }
  }
  index.movedRoots = unique(
    moves.flatMap(move => [
      ...projectRootsAbove(dirname(move.from), index),
      ...projectRootsAbove(dirname(move.to), index),
    ]),
  )
  indexes.set(ctx, index)
  return index
}

function fileExists(index: MoveIndex, path: string): boolean {
  let exists = index.files.get(path)
  if (exists === undefined) {
    exists = index.ctx.fileExists(path)
    index.files.set(path, exists)
  }
  return exists
}

function dirExists(index: MoveIndex, path: string): boolean {
  let exists = index.dirs.get(path)
  if (exists === undefined) {
    exists = index.ctx.dirExists(path)
    index.dirs.set(path, exists)
  }
  return exists
}

function isBelow(dir: string, path: string): boolean {
  return path.startsWith(dir.endsWith(sep) ? dir : dir + sep)
}

function isWithin(dir: string, path: string): boolean {
  return path === dir || isBelow(dir, path)
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

/** The path segments of `path` under `root`, [] for the root itself, null outside it. */
function segmentsBelow(root: string, path: string): string[] | null {
  if (path === root) return []
  const rel = relative(root, path)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.split(PATH_SEP_RE)
}

function isIdentifier(segment: string): boolean {
  return IDENT_RE.test(segment)
}

// ---------------------------------------------------------------------------
// Import roots and module paths
// ---------------------------------------------------------------------------

/**
 * A directory a project imports from: it exists and is not itself a regular
 * package (a `src/` holding an `__init__.py` is imported AS `src`, from above).
 */
function isImportRoot(dir: string, index: MoveIndex): boolean {
  return (
    dirExists(index, dir) &&
    !INIT_FILES.some(init => fileExists(index, join(dir, init)))
  )
}

/** The roots of every project (pyproject.toml, setup.cfg, setup.py) at or above `dir`, deepest first. */
function projectRootsAbove(dir: string, index: MoveIndex): string[] {
  const known = index.rootsAbove.get(dir)
  if (known) return known
  const { root } = index.ctx
  let roots: string[] = []
  if (isWithin(root, dir)) {
    if (PROJECT_FILES.some(name => fileExists(index, join(dir, name)))) {
      for (const candidate of [join(dir, 'src'), dir]) {
        if (isImportRoot(candidate, index)) roots.push(candidate)
      }
    }
    if (dir !== root) roots = [...roots, ...projectRootsAbove(dirname(dir), index)]
  }
  index.rootsAbove.set(dir, roots)
  return roots
}

/**
 * Where a file's absolute names may start, in the order they are tried: its
 * own projects' roots (a src layout's `src/` before the project dir), the
 * moved files' projects, then the project root's `src/` and the root itself.
 */
export function rootsFor(absPath: string, index: MoveIndex): string[] {
  const dir = dirname(absPath)
  const known = index.rootsOf.get(dir)
  if (known) return known
  const { root } = index.ctx
  const src = join(root, 'src')
  const roots = unique([
    ...projectRootsAbove(dir, index),
    ...index.movedRoots,
    ...(isImportRoot(src, index) ? [src] : []),
    root,
  ])
  index.rootsOf.set(dir, roots)
  return roots
}

/**
 * The root a top-level name resolves under, as Python's path finder does: the
 * first root holding a regular package or a module of that name wins, and a
 * bare directory (a namespace package) only when no root holds either.
 */
export function topLevelRoot(name: string, roots: readonly string[], index: MoveIndex): string | null {
  for (const root of roots) {
    const path = join(root, name)
    if (
      MODULE_EXTS.some(ext => fileExists(index, path + ext)) ||
      INIT_FILES.some(init => fileExists(index, join(path, init)))
    ) {
      return root
    }
  }
  for (const root of roots) {
    if (dirExists(index, join(root, name))) return root
  }
  return null
}

/** A module's path without its extension; a package's `__init__.py` stands for its directory. */
export function modulePathOf(file: string): string {
  return INIT_FILE_RE.test(basename(file)) ? dirname(file) : file.replace(PY_FILE_RE, '')
}

/**
 * Where the module or package at `modulePath` (no extension) lands, or null
 * when the move leaves it where it is.
 */
function movedModulePath(modulePath: string, index: MoveIndex): string | null {
  const { destinationOf, movedDirs } = index.ctx
  for (const ext of MODULE_EXTS) {
    const to = destinationOf.get(modulePath + ext)
    if (to !== undefined) return modulePathOf(to)
  }
  for (const init of INIT_FILES) {
    const to = destinationOf.get(join(modulePath, init))
    if (to !== undefined) return modulePathOf(to)
  }
  // Only directories that carry Python are packages: a moved `assets/` is not `assets.icons`.
  for (const from of index.packages) {
    const to = movedDirs.get(from)
    if (to !== undefined && isWithin(from, modulePath)) return join(to, relative(from, modulePath))
  }
  return null
}

/** The moved file — or moved package directory — `modulePath` names before the move, or null. */
function movedTargetOf(modulePath: string, index: MoveIndex): string | null {
  const { destinationOf, movedDirs } = index.ctx
  for (const ext of MODULE_EXTS) if (destinationOf.has(modulePath + ext)) return modulePath + ext
  for (const init of INIT_FILES) if (destinationOf.has(join(modulePath, init))) return join(modulePath, init)
  for (const from of index.packages) {
    if (movedDirs.has(from) && isWithin(from, modulePath)) return from
  }
  return null
}

/** The dotted name of `modulePath` under the first of `roots` that can name it. */
export function dottedName(modulePath: string, roots: readonly string[]): string | null {
  for (const root of roots) {
    const segments = segmentsBelow(root, modulePath)
    if (segments && segments.length > 0 && segments.every(isIdentifier)) {
      return segments.join('.')
    }
  }
  return null
}

/**
 * `target` as a relative module from a file in `importerDir`, or null when a
 * relative import cannot reach it: it would have to climb above the top-level
 * package under `packageRoot`.
 */
export function relativeName(importerDir: string, target: string, packageRoot: string | null): string | null {
  if (packageRoot === null) return null
  const dirSegments = segmentsBelow(packageRoot, importerDir)
  const targetSegments = segmentsBelow(packageRoot, target)
  if (!dirSegments || !targetSegments || dirSegments.length === 0) return null
  let common = 0
  while (
    common < dirSegments.length &&
    common < targetSegments.length &&
    dirSegments[common] === targetSegments[common]
  ) {
    common++
  }
  if (common === 0) return null
  const rest = targetSegments.slice(common)
  if (!rest.every(isIdentifier)) return null
  return '.'.repeat(dirSegments.length - common + 1) + rest.join('.')
}

/**
 * The root whose top-level package bounds a file's relative imports: the first
 * root under which its directory is a dotted package name; failing that, the
 * directory above its chain of regular packages.
 */
export function packageRootOf(dir: string, roots: readonly string[], index: MoveIndex): string | null {
  for (const root of roots) {
    const segments = segmentsBelow(root, dir)
    if (segments && segments.every(isIdentifier)) return root
  }
  let top = dir
  while (INIT_FILES.some(init => fileExists(index, join(top, init)))) top = dirname(top)
  return top === dir ? null : top
}

// ---------------------------------------------------------------------------
// Statements, read off the mask
// ---------------------------------------------------------------------------

export type ImportedName = { name: string; offset: number; alias: string | null }

export type FromStatement = {
  kind: 'from'
  start: number
  end: number
  level: number
  /** The dotted name after the dots, '' for `from . import x`. */
  module: string
  /** Where the dots and the name begin, and their text (`..x.y`, `a.b`). */
  moduleOffset: number
  moduleText: string
  names: ImportedName[] | '*'
}

export type ImportStatement = { kind: 'import'; start: number; end: number; items: ImportedName[] }

export type Statement = FromStatement | ImportStatement

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && IDENT_CHAR_RE.test(ch)
}

/** Skips spaces, tabs and backslash continuations; newlines too inside parentheses. */
function skipSpace(text: string, i: number, newlines: boolean): number {
  for (;;) {
    const ch = text[i]
    if (ch === ' ' || ch === '\t' || (newlines && ch === '\n')) i++
    else if (ch === '\\' && text[i + 1] === '\n') i += 2
    else return i
  }
}

function readIdentifier(text: string, i: number): number {
  if (i >= text.length || !IDENT_START_RE.test(text[i]!)) return i
  let end = i + 1
  while (isIdentChar(text[end])) end++
  return end
}

function readDotted(text: string, i: number): number {
  let end = readIdentifier(text, i)
  if (end === i) return i
  while (text[end] === '.') {
    const next = readIdentifier(text, end + 1)
    if (next === end + 1) break
    end = next
  }
  return end
}

function startsKeyword(text: string, i: number, keyword: string): boolean {
  return text.startsWith(keyword, i) && !isIdentChar(text[i + keyword.length])
}

/** `name [as alias]` at `i`; null when no name starts there. */
function readImported(
  text: string,
  i: number,
  dotted: boolean,
  newlines: boolean,
): { item: ImportedName; end: number; next: number } | null {
  const nameEnd = dotted ? readDotted(text, i) : readIdentifier(text, i)
  if (nameEnd === i) return null
  let end = nameEnd
  let next = skipSpace(text, nameEnd, newlines)
  let alias: string | null = null
  if (startsKeyword(text, next, 'as')) {
    const aliasStart = skipSpace(text, next + 2, newlines)
    const aliasEnd = readIdentifier(text, aliasStart)
    if (aliasEnd === aliasStart) return null
    alias = text.slice(aliasStart, aliasEnd)
    end = aliasEnd
    next = skipSpace(text, aliasEnd, newlines)
  }
  return { item: { name: text.slice(i, nameEnd), offset: i, alias }, end, next }
}

function parseFrom(text: string, start: number): FromStatement | null {
  let i = skipSpace(text, start + 'from'.length, false)
  const moduleOffset = i
  let level = 0
  while (text[i] === '.') {
    level++
    i++
  }
  // In `from .import x` the keyword follows the dots directly; it is not a module name.
  const nameEnd = level > 0 && startsKeyword(text, i, 'import') ? i : readDotted(text, i)
  if (level === 0 && nameEnd === i) return null
  const module = text.slice(i, nameEnd)
  const moduleText = text.slice(moduleOffset, nameEnd)
  i = skipSpace(text, nameEnd, false)
  if (!startsKeyword(text, i, 'import')) return null
  i = skipSpace(text, i + 'import'.length, false)
  const base = { kind: 'from' as const, start, level, module, moduleOffset, moduleText }
  if (text[i] === '*') return { ...base, end: i + 1, names: '*' }
  const parenthesized = text[i] === '('
  if (parenthesized) i++
  const names: ImportedName[] = []
  let end = i
  for (;;) {
    i = skipSpace(text, i, parenthesized)
    if (parenthesized && text[i] === ')') {
      end = i + 1
      break
    }
    const read = readImported(text, i, false, parenthesized)
    if (read === null) return null
    names.push(read.item)
    end = read.end
    if (text[read.next] === ',') {
      i = read.next + 1
      continue
    }
    if (!parenthesized) break
    if (text[read.next] !== ')') return null
    end = read.next + 1
    break
  }
  return names.length > 0 ? { ...base, end, names } : null
}

function parseImport(text: string, start: number): ImportStatement | null {
  let i = start + 'import'.length
  const items: ImportedName[] = []
  for (;;) {
    i = skipSpace(text, i, false)
    const read = readImported(text, i, true, false)
    if (read === null) return null
    items.push(read.item)
    if (text[read.next] !== ',') return { kind: 'import', start, end: read.end, items }
    i = read.next + 1
  }
}

/** Every `import` and `from … import` statement of the masked text, in order. */
export function parseStatements(masked: string): Statement[] {
  const statements: Statement[] = []
  let covered = 0
  for (const match of masked.matchAll(STATEMENT_RE)) {
    const keyword = match[1]!
    const start = match.index + match[0].length - keyword.length
    // `from a \` + newline + `import b` opens a second match inside the first.
    if (start < covered) continue
    const statement = keyword === 'from' ? parseFrom(masked, start) : parseImport(masked, start)
    if (statement === null) continue
    statements.push(statement)
    covered = statement.end
  }
  return statements
}

// ---------------------------------------------------------------------------
// String literals
// ---------------------------------------------------------------------------

type Literal = {
  /** Where the literal begins, prefix included. */
  start: number
  contentStart: number
  contentEnd: number
  end: number
  prefix: string
}

/**
 * Every string literal, with the same lexical rules as maskPython (`#` opens a
 * comment, a single-quoted literal ends at a newline), so a literal here is
 * exactly a span the mask blanked. TOML shares the rules that matter.
 */
function stringLiterals(source: string): Literal[] {
  const literals: Literal[] = []
  const n = source.length
  let i = 0
  while (i < n) {
    const ch = source[i]!
    if (ch === '#') {
      const eol = source.indexOf('\n', i)
      i = eol < 0 ? n : eol
      continue
    }
    if (ch !== '"' && ch !== "'") {
      i++
      continue
    }
    const quote = source[i + 1] === ch && source[i + 2] === ch ? ch.repeat(3) : ch
    let start = i
    while (start > i - 2 && start > 0 && STRING_PREFIX_CHAR_RE.test(source[start - 1]!)) start--
    if (start < i && isIdentChar(source[start - 1])) start = i
    const contentStart = i + quote.length
    let contentEnd = n
    let end = n
    let k = contentStart
    while (k < n) {
      if (quote.length === 1 && source[k] === '\n') {
        contentEnd = end = k
        break
      }
      if (source.startsWith(quote, k)) {
        contentEnd = k
        end = k + quote.length
        break
      }
      k += source[k] === '\\' ? 2 : 1
    }
    literals.push({ start, contentStart, contentEnd, end, prefix: source.slice(start, i) })
    i = end
  }
  return literals
}

// ---------------------------------------------------------------------------
// One candidate file
// ---------------------------------------------------------------------------

type FileScan = {
  index: MoveIndex
  file: CandidateFile
  roots: string[]
  /** The file's package directory before the move and after it. */
  oldDir: string
  newDir: string
  moved: boolean
  packageRoot: string | null
  /** Roots for a relative import that has to turn absolute: the ones this file's own imports use first. */
  absoluteRoots: string[]
  refs: FileReferences
}

/** A plain `import a.b.c` binds `a`, so code then spells the module out: `a.b.c.f()`. */
type DottedUse = { old: string[]; after: string; target: string | null }

/** `length` counts the segments of the name that named the moved module or package. */
type DottedMapping =
  | { length: number; before: string; after: string; target: string | null }
  | { length: number; reason: string }

function addEdit(
  scan: FileScan,
  offset: number,
  before: string,
  after: string,
  kind: ReferenceKind,
  targets: ReadonlyArray<string | null> = [],
): void {
  if (before === after) return
  const known = [...new Set(targets.filter((target): target is string => target !== null))]
  scan.refs.edits.push({ file: scan.file.absPath, offset, before, after, kind, ...(known.length > 0 && { targets: known }) })
}

function addSkip(scan: FileScan, offset: number, text: string, reason: string): void {
  scan.refs.skipped.push({
    file: scan.file.absPath,
    offset,
    text: text.length > MAX_SKIPPED_TEXT ? `${text.slice(0, MAX_SKIPPED_TEXT)}…` : text,
    reason,
  })
}

function displayPath(scan: FileScan, path: string): string {
  return relative(scan.index.ctx.root, path) || '.'
}

/**
 * The shortest prefix of an absolute dotted name that lands on a moved module
 * or package, and its new name under the same root; the rest (submodules of a
 * moved package, attributes of a moved module) follows unchanged.
 */
function mapDotted(dotted: string, scan: FileScan): DottedMapping | null {
  const segments = dotted.split('.')
  const root = topLevelRoot(segments[0]!, scan.roots, scan.index)
  if (root === null) return null
  for (let length = 1; length <= segments.length; length++) {
    const oldPath = join(root, ...segments.slice(0, length))
    const moved = movedModulePath(oldPath, scan.index)
    if (moved === null) continue
    const before = segments.slice(0, length).join('.')
    const after = dottedName(moved, [root, ...scan.roots])
    if (after === null) {
      return {
        length,
        reason: `${before} moves to ${displayPath(scan, moved)}, which no import root can name as a module`,
      }
    }
    return { length, before, after, target: movedTargetOf(oldPath, scan.index) }
  }
  return null
}

function importStatementEdits(statement: ImportStatement, scan: FileScan, uses: DottedUse[]): void {
  for (const item of statement.items) {
    const mapping = mapDotted(item.name, scan)
    if (mapping === null) continue
    if ('reason' in mapping) {
      addSkip(scan, item.offset, item.name, mapping.reason)
      continue
    }
    const rest = item.name.split('.').slice(mapping.length)
    addEdit(scan, item.offset, item.name, [mapping.after, ...rest].join('.'), 'import', [mapping.target])
    if (item.alias === null && mapping.after !== mapping.before) {
      uses.push({ old: mapping.before.split('.'), after: mapping.after, target: mapping.target })
    }
  }
}

type NameGroup = { item: ImportedName; stem: string }[]

function renderImported({ item, stem }: NameGroup[number]): string {
  if (stem !== item.name) return `${stem} as ${item.alias ?? item.name}`
  return item.alias === null ? item.name : `${item.name} as ${item.alias}`
}

/**
 * `from M import a, b`: M may have moved (every name follows it), or a name
 * may be a submodule that moved on its own (`from app.services import
 * languages`). Names are grouped by the module they now come from; one group
 * rewrites M in place, several split the statement.
 */
function fromStatementEdits(statement: FromStatement, scan: FileScan): void {
  const { index, file } = scan
  let modulePath: string
  let root: string | null = null
  if (statement.level > 0) {
    let base = scan.oldDir
    for (let up = 1; up < statement.level; up++) base = dirname(base)
    modulePath = statement.module ? join(base, ...statement.module.split('.')) : base
  } else {
    const segments = statement.module.split('.')
    root = topLevelRoot(segments[0]!, scan.roots, index)
    if (root === null) return
    modulePath = join(root, ...segments)
  }

  const movedModule = movedModulePath(modulePath, index)
  const target = movedModule ?? modulePath
  /** The moved files this statement follows: the module itself, or the submodules it names. */
  const followed: Array<string | null> = movedModule === null ? [] : [movedTargetOf(modulePath, index)]
  // A moved file's relative imports start from a new package even when what they name stays.
  let changed = movedModule !== null || (scan.moved && statement.level > 0)
  const groups = new Map<string, NameGroup>()
  const addToGroup = (parent: string, entry: NameGroup[number]): void => {
    const group = groups.get(parent)
    if (group) group.push(entry)
    else groups.set(parent, [entry])
  }
  if (statement.names === '*') {
    groups.set(target, [])
  } else {
    for (const item of statement.names) {
      const child = movedModule === null ? movedModulePath(join(modulePath, item.name), index) : null
      if (child === null) {
        addToGroup(target, { item, stem: item.name })
        continue
      }
      changed = true
      followed.push(movedTargetOf(join(modulePath, item.name), index))
      addToGroup(dirname(child), { item, stem: basename(child) })
    }
  }
  if (!changed) return

  const statementText = file.source.slice(statement.start, statement.end)
  const names = new Map<string, string>()
  for (const [parent, group] of groups) {
    const name =
      statement.level > 0
        ? (relativeName(scan.newDir, parent, scan.packageRoot) ??
          dottedName(parent, scan.absoluteRoots))
        : dottedName(parent, [root!, ...scan.roots])
    const badStem = group.find(entry => !isIdentifier(entry.stem))
    if (name === null || badStem) {
      const where = badStem ? join(parent, badStem.stem) : parent
      addSkip(
        scan,
        statement.start,
        statementText,
        `${displayPath(scan, where)} cannot be named as a module from this file after the move`,
      )
      return
    }
    names.set(parent, name)
  }

  if (groups.size > 1) {
    const lineStart = file.source.lastIndexOf('\n', statement.start - 1) + 1
    const lead = file.source.slice(lineStart, statement.start)
    const joiner = BLANK_RE.test(lead) ? `\n${lead}` : '; '
    const split = [...groups]
      .map(([parent, group]) => `from ${names.get(parent)} import ${group.map(renderImported).join(', ')}`)
      .join(joiner)
    addEdit(scan, statement.start, statementText, split, 'import', followed)
    return
  }

  const [[parent, group]] = groups
  let after = names.get(parent)!
  if (after !== statement.moduleText) {
    // `from.x import y` and `from .import y` are legal; a name needs the space they lack.
    if (isIdentChar(after[0]) && !WHITESPACE_RE.test(file.source[statement.moduleOffset - 1] ?? ' ')) {
      after = ` ${after}`
    }
    const next = file.source[statement.moduleOffset + statement.moduleText.length] ?? ' '
    if (isIdentChar(after.at(-1)) && !WHITESPACE_RE.test(next)) after = `${after} `
    addEdit(scan, statement.moduleOffset, statement.moduleText, after, 'import', followed)
  }
  for (const entry of group) {
    if (entry.stem === entry.item.name) continue
    addEdit(
      scan,
      entry.item.offset,
      entry.item.name,
      entry.item.alias === null ? `${entry.stem} as ${entry.item.name}` : entry.stem,
      'import',
      followed,
    )
  }
}

function dottedUseEdits(masked: string, statements: readonly Statement[], uses: DottedUse[], scan: FileScan): void {
  if (uses.length === 0) return
  const longestFirst = [...uses].sort((a, b) => b.old.length - a.old.length)
  for (const match of masked.matchAll(DOTTED_CHAIN_RE)) {
    const offset = match.index
    if (statements.some(st => offset >= st.start && offset < st.end)) continue
    const segments = match[0].split('.')
    const use = longestFirst.find(
      candidate =>
        candidate.old.length <= segments.length &&
        candidate.old.every((segment, i) => segments[i] === segment),
    )
    if (use) addEdit(scan, offset, use.old.join('.'), use.after, 'import', [use.target])
  }
}

function closingParen(masked: string, open: number): number {
  let depth = 1
  for (let i = open; i < masked.length; i++) {
    const ch = masked[i]
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return masked.length
}

/**
 * The fixed text a computed module name starts with — `f"app.{x}"`,
 * `"app." + x`, `"app.%s" % x`, `"app.{}".format(x)` — or null for a plain
 * literal, which the string pass reads as an exact name.
 */
function computedPrefix(literal: Literal, content: string, masked: string): string | null {
  if (F_PREFIX_RE.test(literal.prefix)) {
    const brace = content.indexOf('{')
    return brace < 0 ? null : content.slice(0, brace)
  }
  const next = skipSpace(masked, literal.end, true)
  if (masked[next] === '+') return content
  if (masked[next] === '%') {
    const percent = content.indexOf('%')
    return percent < 0 ? content : content.slice(0, percent)
  }
  if (masked.startsWith('.format', next)) {
    const brace = content.indexOf('{')
    return brace < 0 ? content : content.slice(0, brace)
  }
  return null
}

/**
 * `importlib.import_module(...)`/`__import__(...)` with a name built at run
 * time cannot be rewritten; when its fixed part reaches a moved module, or a
 * package holding one, it is reported. Returns the literals it read, so the
 * string pass leaves them alone.
 */
function computedImportSkips(masked: string, literals: readonly Literal[], scan: FileScan): Set<number> {
  const claimed = new Set<number>()
  const source = scan.file.source
  const byStart = new Map(literals.map(literal => [literal.start, literal]))
  for (const match of masked.matchAll(IMPORT_CALL_RE)) {
    const open = match.index + match[0].length
    // The mask blanks a literal's quotes, so the argument is found on the source.
    const argument = skipSpace(source, open, true)
    const literal = byStart.get(argument)
    if (!literal) continue
    const content = source.slice(literal.contentStart, literal.contentEnd)
    const fixed = computedPrefix(literal, content, masked)
    if (fixed === null) continue
    claimed.add(literal.start)
    // The last piece runs on into the computed part, so only whole segments before it count.
    const segments = fixed.split('.').slice(0, -1)
    if (segments.length === 0 || !segments.every(isIdentifier)) continue
    const root = topLevelRoot(segments[0]!, scan.roots, scan.index)
    if (root === null) continue
    const path = join(root, ...segments)
    if (movedModulePath(path, scan.index) === null && !scan.index.dirsAboveMoved.has(path)) continue
    addSkip(
      scan,
      argument,
      source.slice(argument, closingParen(masked, open)).trim(),
      'computed module name: it may name a moved module, and only a run can tell which',
    )
  }
  return claimed
}

/** Strings that name a moved module exactly: `"a.b.c"`, `"a.b.c.attr"`, `"a.b.c:app"`. */
function stringEdits(literals: readonly Literal[], claimed: ReadonlySet<number>, scan: FileScan): void {
  const source = scan.file.source
  for (const literal of literals) {
    if (claimed.has(literal.start)) continue
    const length = literal.contentEnd - literal.contentStart
    if (length === 0 || length > MAX_MODULE_STRING) continue
    const content = source.slice(literal.contentStart, literal.contentEnd)
    if (F_PREFIX_RE.test(literal.prefix) && content.includes('{')) continue
    const match = MODULE_STRING_RE.exec(content)
    if (!match) continue
    const lead = match[1] ?? ''
    const dotted = match[2] ?? ''
    const attribute = match[3]
    // A bare word is prose; an entry point names its object after a colon.
    if (attribute === undefined && (lead !== '' || !dotted.includes('.'))) continue
    const mapping = mapDotted(dotted, scan)
    if (mapping === null) continue
    if (attribute === undefined) {
      const rest = dotted.split('.').slice(mapping.length)
      if (rest.length === 1 && FILE_EXTENSION_RE.test(rest[0]!)) continue
    }
    const offset = literal.contentStart + lead.length
    if ('reason' in mapping) {
      addSkip(scan, offset, dotted, mapping.reason)
      continue
    }
    addEdit(scan, offset, mapping.before, mapping.after, 'path')
  }
}

function fileScan(file: CandidateFile, index: MoveIndex): FileScan {
  const roots = rootsFor(file.absPath, index)
  const destination = index.ctx.destinationOf.get(file.absPath)
  const newDir = dirname(destination ?? file.absPath)
  return {
    index,
    file,
    roots,
    oldDir: dirname(file.absPath),
    newDir,
    moved: destination !== undefined,
    packageRoot: packageRootOf(newDir, roots, index),
    absoluteRoots: roots,
    refs: { edits: [], skipped: [] },
  }
}

function pythonReferences(file: CandidateFile, index: MoveIndex): FileReferences {
  const scan = fileScan(file, index)
  const masked = maskSourceForLang(file.source, 'python')
  if (masked === null) {
    addSkip(scan, 0, '', 'could not tell code from strings and comments in this file')
    return scan.refs
  }
  const statements = parseStatements(masked)
  const usedRoots: string[] = []
  for (const statement of statements) {
    const heads =
      statement.kind === 'import'
        ? statement.items.map(item => item.name)
        : statement.level === 0
          ? [statement.module]
          : []
    for (const head of heads) {
      const root = topLevelRoot(head.split('.')[0]!, scan.roots, index)
      if (root !== null) usedRoots.push(root)
    }
  }
  scan.absoluteRoots = unique([
    ...usedRoots,
    ...(scan.packageRoot === null ? [] : [scan.packageRoot]),
    ...scan.roots,
  ])

  const uses: DottedUse[] = []
  for (const statement of statements) {
    if (statement.kind === 'import') importStatementEdits(statement, scan, uses)
    else fromStatementEdits(statement, scan)
  }
  dottedUseEdits(masked, statements, uses, scan)
  const literals = stringLiterals(file.source)
  stringEdits(literals, computedImportSkips(masked, literals, scan), scan)
  return scan.refs
}

function isPyproject(file: CandidateFile): boolean {
  return basename(file.absPath) === 'pyproject.toml'
}

function isPythonCandidate(file: CandidateFile): boolean {
  return file.lang === 'python' || isPyproject(file)
}

export const pythonAdapter: NameAdapter = {
  id: 'python',

  appliesTo: isPythonCandidate,

  searchTerms(ctx) {
    const index = moveIndex(ctx)
    const terms = new Set<string>()
    // A reference to a file inside a moved package spells the package's name too.
    for (const dir of index.packages) terms.add(basename(dir))
    for (const move of index.moves) {
      if (index.packages.some(dir => isBelow(dir, move.from))) continue
      terms.add(basename(modulePathOf(move.from)))
    }
    return [...terms]
  },

  references(file, ctx) {
    const index = moveIndex(ctx)
    if (index.moves.length === 0 || !file.source || !isPythonCandidate(file)) {
      return { edits: [], skipped: [] }
    }
    if (isPyproject(file)) {
      // Entry points and tool settings name modules in strings: `cli = "app.main:run"`.
      const scan = fileScan(file, index)
      stringEdits(stringLiterals(file.source), new Set(), scan)
      return scan.refs
    }
    return pythonReferences(file, index)
  },
}
