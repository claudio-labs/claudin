// Rust names a module by the `mod` tree, not by its path: src/a/b.rs is
// `crate::a::b` only because src/lib.rs says `mod a;` and src/a.rs (or
// src/a/mod.rs) says `mod b;`. Moving the file changes two things the path
// resolver cannot see:
//
//   - the tree (structural()): the `mod b;` line leaves the old parent, with its
//     attributes and doc comments, and lands in the new one; a new parent that
//     does not exist yet is created in the crate's own layout and declared up
//     the chain until an existing module;
//   - the names (references()): every `crate::a::b::X`, `other_crate::a::b::X`,
//     `super::b::X`, `self::b::X` and child-relative `b::X` that passes through
//     a moved module.
//
// A path is resolved against the tree BEFORE the move, from the module the text
// sits in (inline `mod tests { … }` included), mapped through the moved modules,
// and rewritten only when the same text would resolve somewhere else after the
// move. Paths are read off the string/comment mask, so a doc comment, an
// intra-doc link or a string is never touched; `include_str!` and
// `#[path = "…"]` strings belong to the path resolver.

import { basename, dirname, join, relative, sep } from 'path'

import { maskSourceForLang } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type {
  CandidateFile,
  CreatedFile,
  FileReferences,
  MoveContext,
  MovedFile,
  NameAdapter,
  ReferenceEdit,
  SkippedReference,
} from 'src/tools/RefactorTool/references/types.js'

const RS_FILE_RE = /\.rs$/
const WS_CHAR_RE = /\s/
const BLANK_RE = /^\s*$/
const LEADING_WS_RE = /^[ \t]*/
const IDENT_SRC = String.raw`(?:r#)?[A-Za-z_][A-Za-z0-9_]*`
const IDENT_STICKY_RE = new RegExp(String.raw`\$crate|${IDENT_SRC}`, 'y')
const AS_STICKY_RE = new RegExp(String.raw`as\s+${IDENT_SRC}`, 'y')
export const SEG_RE = new RegExp(String.raw`\$crate|${IDENT_SRC}`, 'g')
/** `a::b::c` in code, not the tail of a longer path (`<T>::a`) nor a macro metavariable (`$m::x`). */
export const CODE_PATH_RE = new RegExp(String.raw`(?<![\w$:#])(?:\$crate|${IDENT_SRC})(?:::${IDENT_SRC})+`, 'g')
/** `use` opening a statement, with its visibility; `use<'a>` bounds are not statements. */
export const USE_RE = /(?<![\w$:#])(pub(?:[ \t]*\([^)\n]*\))?\s+)?use(?=[\s{:])/g
const MOD_DECL_RE = new RegExp(
  String.raw`(?<![\w$:#])(pub(?:[ \t]*\([^)\n]*\))?[ \t]+)?mod[ \t]+(${IDENT_SRC})[ \t]*;`,
  'g',
)
const INLINE_MOD_RE = new RegExp(String.raw`(?<![\w$:#])mod\s+(${IDENT_SRC})\s*\{`, 'g')
const LEAD_USE_RE = /(?:pub(?:[ \t]*\([^)\n]*\))?\s+)?(?:use|extern[ \t]+crate)(?![\w$])/y
const PUB_CRATE_RE = /^pub\s*\(\s*crate\s*\)$/
const PATH_ATTR_RE = /#\[\s*(?:cfg_attr\s*\([^\]]*?,\s*)?path\s*=/
const PATH_ATTR_VALUE_RE = /#\[\s*(?:cfg_attr\s*\([^\]]*?,\s*)?path\s*=\s*"([^"]*)"/g
/** An attribute only a module takes: on the `use` that stands in for it, it would not compile. */
const MODULE_ONLY_ATTR_RE = /#\[\s*(?:cfg_attr\s*\([^\]]*?,\s*)?(?:path\s*=|macro_use\b)/
// A `///` doc line, or a one-line block doc comment, directly above a `mod` line travels with it.
const DOC_LINE_RE = /^(?:\/\/\/(?!\/)|\/\*\*.*\*\/$)/
const TOML_SECTION_RE = /^\s*\[\s*([^\]\s]+)\s*\]/
const TOML_STRING_RE = /^\s*([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/
const TOML_EDITION_KEY_RE = /^\s*edition\s*[.=]/

/** Names that need `r#` to be a module name; `crate`, `self`, `super` and `Self` cannot be one at all. */
const RUST_KEYWORDS = new Set([
  'abstract', 'as', 'async', 'await', 'become', 'box', 'break', 'const', 'continue', 'do', 'dyn', 'else',
  'enum', 'extern', 'false', 'final', 'fn', 'for', 'gen', 'if', 'impl', 'in', 'let', 'loop', 'macro',
  'match', 'mod', 'move', 'mut', 'override', 'priv', 'pub', 'ref', 'return', 'static', 'struct', 'trait',
  'true', 'try', 'type', 'typeof', 'unsafe', 'unsized', 'use', 'virtual', 'where', 'while', 'yield',
])

// ---------------------------------------------------------------------------
// Crates, units and module locations
// ---------------------------------------------------------------------------

type CrateInfo = {
  dir: string
  /** How other crates name its library: `[lib] name`, else `[package] name` with `-` → `_`. */
  libName: string
  /** No `edition` key means 2015, where a `use` path starts at the crate root. */
  edition2015: boolean
}

/** One module tree: a library, a binary, or a test/example/build script read as its own root. */
export type Unit = {
  key: string
  /** Where the root's `mod x;` looks for x.rs or x/mod.rs. */
  srcDir: string
  /** The files that can declare a top-level module: lib.rs, then main.rs beside it. */
  rootFiles: string[]
  /** How another crate names it; null for a binary, a test or an example. */
  crateName: string | null
  /** Under src/, where a file's path is its module path; false for tests/, examples/, build.rs. */
  inTree: boolean
  edition2015: boolean
}

export type Loc = { unit: Unit; path: readonly string[] }

function locKey(loc: Loc): string {
  return `${loc.unit.key}\u0000${loc.path.join('::')}`
}

function sameLoc(a: Loc, b: Loc): boolean {
  return a.unit.key === b.unit.key && a.path.length === b.path.length && a.path.every((seg, i) => seg === b.path[i])
}

function last(path: readonly string[]): string {
  return path[path.length - 1] ?? ''
}

function parentLoc(loc: Loc): Loc {
  return { unit: loc.unit, path: loc.path.slice(0, -1) }
}

function stripRaw(ident: string): string {
  return ident.startsWith('r#') ? ident.slice(2) : ident
}

export function rawIdent(name: string): string {
  return RUST_KEYWORDS.has(name) ? `r#${name}` : name
}

function parseManifest(dir: string, text: string): CrateInfo | null {
  let section = ''
  let packageName: string | null = null
  let libName: string | null = null
  let edition: string | null | undefined
  for (const line of text.split('\n')) {
    const header = TOML_SECTION_RE.exec(line)
    if (header) {
      section = header[1] ?? ''
      continue
    }
    if (section === 'package' && TOML_EDITION_KEY_RE.test(line)) edition = TOML_STRING_RE.exec(line)?.[2] ?? null
    const pair = TOML_STRING_RE.exec(line)
    if (!pair || pair[1] !== 'name') continue
    if (section === 'package') packageName = pair[2] ?? null
    if (section === 'lib') libName = pair[2] ?? null
  }
  // A virtual workspace manifest has no [package]: a file under it is in no crate.
  if (!packageName) return null
  return {
    dir,
    libName: (libName ?? packageName).replaceAll('-', '_'),
    edition2015: edition === undefined || edition === '2015',
  }
}

/** The module path of `segs` (relative to the unit's srcDir): `a/b.rs` → a::b, `a/mod.rs` → a. */
function modulePathOf(segs: readonly string[]): string[] {
  const path = segs.slice(0, -1)
  const file = last(segs).replace(RS_FILE_RE, '')
  if (file !== 'mod') path.push(file)
  return path
}

// ---------------------------------------------------------------------------
// The move, indexed once
// ---------------------------------------------------------------------------

type ModDecl = {
  name: string
  /** The identifier token, `r#` included. */
  nameStart: number
  nameEnd: number
  /** Where `pub` or `mod` starts. */
  declStart: number
  /** Where the first attribute above it starts. */
  blockStart: number
  /** Where the text that travels starts: its doc comments' line when the block owns its lines. */
  textStart: number
  /** Just past the `;`. */
  end: number
  removeStart: number
  removeEnd: number
  /** `pub`, `pub(crate)`, `pub(in a::b)`, or '' for a private module. */
  vis: string
  pathAttr: boolean
}

type InlineMod = { name: string; open: number; close: number }

export type Parsed = { source: string; masked: string; inline: InlineMod[]; decls: ModDecl[] }

/** A moved .rs file that has a place in a crate's module tree, before and after. */
type MovedModule = {
  from: string
  to: string
  old: Loc
  new: Loc
  /** Pre-move path of the file declaring it; null when none was found. */
  parentFile: string | null
  /** Its `mod` lines in that file (two when `#[cfg]` picks one of them). */
  decls: ModDecl[]
}

export type Model = {
  ctx: MoveContext
  modules: MovedModule[]
  byOldKey: Map<string, MovedModule>
  byFrom: Map<string, MovedModule>
  /** Every moved module and every module above one, in the pre-move tree. */
  known: Set<string>
  /** Moved .rs files with no known place in the tree (a crate root, `#[path]`, outside src/): left alone. */
  unplaced: Set<string>
  /** The library units holding a moved module, before or after, by crate name. */
  byCrateName: Map<string, Unit>
  /** to → from: a moved file's identity, for edits to a file at its destination. */
  originOf: Map<string, string>
  skipped: SkippedReference[]
  crates: Map<string, CrateInfo | null>
  units: Map<string, Unit>
  parsed: Map<string, Parsed | null>
}

const models = new WeakMap<MoveContext, Model>()

export function moveModel(ctx: MoveContext): Model {
  const known = models.get(ctx)
  if (known) return known
  const model: Model = {
    ctx,
    modules: [],
    byOldKey: new Map(),
    byFrom: new Map(),
    known: new Set(),
    unplaced: new Set(),
    byCrateName: new Map(),
    originOf: new Map(ctx.moves.map(move => [move.to, move.from])),
    skipped: [],
    crates: new Map(),
    units: new Map(),
    parsed: new Map(),
  }
  models.set(ctx, model)
  for (const move of ctx.moves) {
    if (RS_FILE_RE.test(move.from)) placeModule(model, move)
  }
  for (const mm of model.modules) {
    model.byOldKey.set(locKey(mm.old), mm)
    model.byFrom.set(mm.from, mm)
    for (let n = 1; n <= mm.old.path.length; n++) {
      model.known.add(locKey({ unit: mm.old.unit, path: mm.old.path.slice(0, n) }))
    }
    for (const unit of [mm.old.unit, mm.new.unit]) {
      if (unit.crateName) model.byCrateName.set(unit.crateName, unit)
    }
  }
  return model
}

function crateOf(model: Model, file: string): CrateInfo | null {
  const walked: string[] = []
  let dir = dirname(file)
  let found: CrateInfo | null = null
  for (;;) {
    const cached = model.crates.get(dir)
    if (cached !== undefined) {
      found = cached
      break
    }
    walked.push(dir)
    const manifest = model.ctx.readConfig(join(dir, 'Cargo.toml'))
    if (manifest !== null) {
      found = parseManifest(dir, manifest)
      break
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  for (const each of walked) model.crates.set(each, found)
  return found
}

function unitOf(
  model: Model,
  crate: CrateInfo,
  kind: string,
  fields: Pick<Unit, 'srcDir' | 'rootFiles' | 'crateName' | 'inTree'>,
): Unit {
  const key = `${crate.dir}\u0000${kind}`
  const known = model.units.get(key)
  if (known) return known
  const unit: Unit = { key, ...fields, edition2015: crate.edition2015 }
  model.units.set(key, unit)
  return unit
}

/** Where a .rs file sits in its crate's module tree, read off its path. */
export function locOf(model: Model, file: string): Loc | null {
  if (!RS_FILE_RE.test(file)) return null
  const crate = crateOf(model, file)
  if (!crate) return null
  const src = join(crate.dir, 'src')
  const rel = relative(src, file).split(sep)
  if (rel[0] === '..') {
    // tests/x.rs, examples/x.rs, build.rs: each its own crate root, nameable by no one.
    const unit = unitOf(model, crate, `file:${file}`, {
      srcDir: dirname(file),
      rootFiles: [file],
      crateName: null,
      inTree: false,
    })
    return { unit, path: [] }
  }
  if (rel[0] === 'bin' && rel.length >= 2) {
    if (rel.length === 2) {
      const unit = unitOf(model, crate, `bin:${file}`, {
        srcDir: join(src, 'bin'),
        rootFiles: [file],
        crateName: null,
        inTree: true,
      })
      return { unit, path: [] }
    }
    const binDir = join(src, 'bin', rel[1] ?? '')
    const root = join(binDir, 'main.rs')
    const unit = unitOf(model, crate, `bin:${root}`, {
      srcDir: binDir,
      rootFiles: [root],
      crateName: null,
      inTree: true,
    })
    return { unit, path: file === root ? [] : modulePathOf(rel.slice(2)) }
  }
  const lib = join(src, 'lib.rs')
  const main = join(src, 'main.rs')
  const mainUnit = (): Unit =>
    unitOf(model, crate, 'main', { srcDir: src, rootFiles: [main], crateName: null, inTree: true })
  if (file === main) return { unit: mainUnit(), path: [] }
  if (!model.ctx.fileExists(lib)) return { unit: mainUnit(), path: modulePathOf(rel) }
  const unit = unitOf(model, crate, 'lib', {
    srcDir: src,
    // A module of a lib+bin package may be declared by main.rs instead.
    rootFiles: model.ctx.fileExists(main) ? [lib, main] : [lib],
    crateName: crate.libName,
    inTree: true,
  })
  return { unit, path: file === lib ? [] : modulePathOf(rel) }
}

function parsedOf(model: Model, file: string): Parsed | null {
  const cached = model.parsed.get(file)
  if (cached !== undefined) return cached
  const text = model.ctx.readConfig(file)
  const parsed = text === null ? null : parseSource(text.replaceAll('\r\n', '\n'))
  model.parsed.set(file, parsed)
  return parsed
}

/** The pre-move file of a module: x.rs or x/mod.rs, or the crate root. */
export function moduleFileBefore(model: Model, loc: Loc): string | null {
  if (loc.path.length === 0) return loc.unit.rootFiles.find(file => model.ctx.fileExists(file)) ?? null
  const base = join(loc.unit.srcDir, ...loc.path)
  return [`${base}.rs`, join(base, 'mod.rs')].find(file => model.ctx.fileExists(file)) ?? null
}

/** The identity (pre-move path) of the file at `path` after the move, or null when none will be there. */
function identityAfter(model: Model, path: string): string | null {
  const origin = model.originOf.get(path)
  if (origin !== undefined) return origin
  return model.ctx.fileExists(path) && !model.ctx.destinationOf.has(path) ? path : null
}

/** The identity of a module's file after the move, or null when it has none yet. */
function moduleFileAfter(model: Model, loc: Loc): string | null {
  const candidates =
    loc.path.length === 0
      ? loc.unit.rootFiles
      : [`${join(loc.unit.srcDir, ...loc.path)}.rs`, join(loc.unit.srcDir, ...loc.path, 'mod.rs')]
  for (const file of candidates) {
    const identity = identityAfter(model, file)
    if (identity !== null) return identity
  }
  return null
}

export function parentFileBefore(model: Model, loc: Loc): string | null {
  if (loc.path.length > 1) return moduleFileBefore(model, parentLoc(loc))
  const name = last(loc.path)
  const roots = loc.unit.rootFiles.filter(file => model.ctx.fileExists(file))
  return roots.find(file => parsedOf(model, file)?.decls.some(decl => decl.name === name)) ?? roots[0] ?? null
}

/** Whether a `#[path = "…"]` in the module's would-be parent or crate root names this file. */
function declaredByPathAttr(model: Model, loc: Loc, parentFile: string | null, file: string): boolean {
  const name = basename(file)
  const holders = new Set([...loc.unit.rootFiles, ...(parentFile ? [parentFile] : [])])
  for (const holder of holders) {
    const source = parsedOf(model, holder)?.source
    if (!source) continue
    for (const match of source.matchAll(PATH_ATTR_VALUE_RE)) {
      if (basename(match[1] ?? '') === name) return true
    }
  }
  return false
}

function placeModule(model: Model, move: MovedFile): void {
  const { ctx } = model
  const leave = (reason: string, file = move.from, offset = 0, text = ''): void => {
    model.skipped.push({ file, offset, text, reason })
    model.unplaced.add(move.from)
  }
  const old = locOf(model, move.from)
  const neu = locOf(model, move.to)
  if (!old || !old.unit.inTree) {
    return leave("not in a crate's src/ module tree: no `mod` line to move, and its own paths are left as they are")
  }
  if (old.path.length === 0) {
    return leave('a crate root: Cargo.toml, not a `mod` line, says where it is; its paths are left as they are')
  }
  if (!neu || !neu.unit.inTree || neu.path.length === 0) {
    return leave("lands outside a crate's src/ module tree: its `mod` line and the paths to it are left as they are")
  }
  const name = last(old.path)
  const parentFile = parentFileBefore(model, old)
  const parent = parentFile ? parsedOf(model, parentFile) : null
  const decls = parent ? parent.decls.filter(decl => decl.name === name) : []
  const pathDecl = decls.find(decl => decl.pathAttr)
  if (parentFile && parent && pathDecl) {
    return leave(
      'declared with #[path]: the path resolver rewrites the attribute, and no `mod` line moves',
      parentFile,
      pathDecl.blockStart,
      parent.source.slice(pathDecl.blockStart, pathDecl.end),
    )
  }
  if (decls.length === 0 && declaredByPathAttr(model, old, parentFile, move.from)) {
    return leave('declared with #[path]: the path resolver rewrites the attribute, and no `mod` line moves')
  }
  if (decls.length === 0) {
    const where = parentFile ? relative(ctx.root, parentFile) : 'its parent module'
    model.skipped.push({
      file: move.from,
      offset: 0,
      text: '',
      reason: `no \`mod ${name};\` found in ${where}: no declaration moves; the paths to it are still rewritten`,
    })
  }
  model.modules.push({ from: move.from, to: move.to, old, new: neu, parentFile, decls })
}

/** The moved module `loc` is or sits in, by its longest moved prefix. */
function movedModuleOf(model: Model, loc: Loc): MovedModule | undefined {
  for (let n = loc.path.length; n > 0; n--) {
    const mm = model.byOldKey.get(locKey({ unit: loc.unit, path: loc.path.slice(0, n) }))
    if (mm) return mm
  }
  return undefined
}

/** The moved module's new place for `loc`, by its longest moved prefix; `loc` itself when none moved. */
function mapLoc(model: Model, loc: Loc): Loc {
  const mm = movedModuleOf(model, loc)
  return mm ? { unit: mm.new.unit, path: [...mm.new.path, ...loc.path.slice(mm.old.path.length)] } : loc
}

function movedPrefixLength(model: Model, loc: Loc): number {
  for (let n = loc.path.length; n > 0; n--) {
    if (model.byOldKey.has(locKey({ unit: loc.unit, path: loc.path.slice(0, n) }))) return n
  }
  return 0
}

/** `crate::a::b` from inside the unit, `name::a::b` from another crate; null when it cannot be named. */
function renderAbsolute(loc: Loc, from: Unit, dollar: boolean): string | null {
  const head = loc.unit.key === from.key ? (dollar ? '$crate' : 'crate') : loc.unit.crateName
  if (!head) return null
  return [head, ...loc.path.map(rawIdent)].join('::')
}

// ---------------------------------------------------------------------------
// Reading one source: the mask, inline modules, `mod` lines
// ---------------------------------------------------------------------------

function isWs(ch: string | undefined): boolean {
  return ch !== undefined && WS_CHAR_RE.test(ch)
}

export function lineStartOf(source: string, offset: number): number {
  return source.lastIndexOf('\n', offset - 1) + 1
}

export function lineEndOf(source: string, offset: number): number {
  const end = source.indexOf('\n', offset)
  return end < 0 ? source.length : end
}

/** The index of the bracket closing the one at `open`, on the mask (strings and comments are blank). */
function closingOf(masked: string, open: number, opener: string, closer: string): number {
  let depth = 0
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === opener) depth++
    else if (masked[i] === closer && --depth === 0) return i
  }
  return -1
}

function openingOf(masked: string, close: number): number {
  let depth = 0
  for (let i = close; i >= 0; i--) {
    if (masked[i] === ']') depth++
    else if (masked[i] === '[' && --depth === 0) return i
  }
  return -1
}

/** Where the outer attributes directly above `at` start (blank lines and comments between included). */
export function attributesStart(masked: string, at: number): number {
  let start = at
  for (;;) {
    let t = start - 1
    while (t >= 0 && isWs(masked[t])) t--
    if (t < 0 || masked[t] !== ']') return start
    const open = openingOf(masked, t)
    if (open <= 0 || masked[open - 1] !== '#') return start
    start = open - 1
  }
}

/** The first line of the `///` doc comments right above `lineStart`. */
function docStart(source: string, lineStart: number): number {
  let start = lineStart
  while (start > 0) {
    const prev = lineStartOf(source, start - 1)
    if (!DOC_LINE_RE.test(source.slice(prev, start - 1).trim())) break
    start = prev
  }
  return start
}

function inlineModules(masked: string): InlineMod[] {
  const out: InlineMod[] = []
  for (const match of masked.matchAll(INLINE_MOD_RE)) {
    const open = match.index + match[0].length - 1
    const close = closingOf(masked, open, '{', '}')
    if (close > open) out.push({ name: stripRaw(match[1] ?? ''), open, close })
  }
  return out
}

function insideInline(inline: readonly InlineMod[], offset: number): boolean {
  return inline.some(mod => mod.open < offset && offset < mod.close)
}

/** The inline modules around `offset`, outermost first. */
export function inlinePathAt(inline: readonly InlineMod[], offset: number): string[] {
  return inline.filter(mod => mod.open < offset && offset < mod.close).map(mod => mod.name)
}

function modDecls(source: string, masked: string, inline: readonly InlineMod[]): ModDecl[] {
  const out: ModDecl[] = []
  for (const match of masked.matchAll(MOD_DECL_RE)) {
    const declStart = match.index
    // A `mod x;` inside `mod a { … }` is a/x.rs; only the file's own level is its children.
    if (insideInline(inline, declStart)) continue
    const rawName = match[2] ?? ''
    const end = declStart + match[0].length
    const nameEnd = declStart + match[0].lastIndexOf(rawName) + rawName.length
    const blockStart = attributesStart(masked, declStart)
    const lineStart = lineStartOf(source, blockStart)
    const lineEnd = lineEndOf(source, end)
    const ownsLines = BLANK_RE.test(masked.slice(lineStart, blockStart)) && BLANK_RE.test(masked.slice(end, lineEnd))
    let removeEnd = end
    while (source[removeEnd] === ' ' || source[removeEnd] === '\t') removeEnd++
    const textStart = ownsLines ? docStart(source, lineStart) : blockStart
    out.push({
      name: stripRaw(rawName),
      nameStart: nameEnd - rawName.length,
      nameEnd,
      declStart,
      blockStart,
      textStart,
      end,
      removeStart: textStart,
      removeEnd: ownsLines ? Math.min(lineEnd + 1, source.length) : removeEnd,
      vis: (match[1] ?? '').trim(),
      pathAttr: PATH_ATTR_RE.test(source.slice(blockStart, declStart)),
    })
  }
  return out
}

export function parseSource(source: string): Parsed | null {
  const masked = maskSourceForLang(source, 'rust')
  if (masked === null || masked.length !== source.length) return null
  const inline = inlineModules(masked)
  return { source, masked, inline, decls: modDecls(source, masked, inline) }
}

// ---------------------------------------------------------------------------
// `use` trees
// ---------------------------------------------------------------------------

export type Seg = { name: string; text: string; start: number; end: number }

export type UseNode = {
  segs: Seg[]
  /** The first token (the leading `::` when there is one). */
  start: number
  /** Past the last token: the group's `}`, the `*`, or the alias. */
  end: number
  children: UseNode[] | null
  glob: boolean
  alias: boolean
  leadingColons: boolean
}

export function segOf(text: string, start: number): Seg {
  return { name: text === '$crate' ? 'crate' : stripRaw(text), text, start, end: start + text.length }
}

/** Parses the tree of a `use` from `from` up to its `;`, on the mask; null when it is not one. */
export function parseUseTree(masked: string, from: number): { node: UseNode; semi: number } | null {
  let i = from
  const skipWs = (): void => {
    while (isWs(masked[i])) i++
  }
  const tree = (): UseNode | null => {
    skipWs()
    const node: UseNode = { segs: [], start: i, end: i, children: null, glob: false, alias: false, leadingColons: false }
    if (masked.startsWith('::', i)) {
      node.leadingColons = true
      i += 2
      skipWs()
    }
    for (;;) {
      if (masked[i] === '{') {
        i++
        const children: UseNode[] = []
        for (;;) {
          skipWs()
          if (masked[i] === '}') break
          const child = tree()
          if (!child) return null
          children.push(child)
          skipWs()
          if (masked[i] === ',') {
            i++
            continue
          }
          if (masked[i] !== '}') return null
        }
        i++
        node.children = children
        node.end = i
        break
      }
      if (masked[i] === '*') {
        i++
        node.glob = true
        node.end = i
        break
      }
      IDENT_STICKY_RE.lastIndex = i
      const ident = IDENT_STICKY_RE.exec(masked)
      if (!ident) return null
      node.segs.push(segOf(ident[0], i))
      i += ident[0].length
      node.end = i
      const afterSeg = i
      skipWs()
      if (masked.startsWith('::', i)) {
        i += 2
        skipWs()
        continue
      }
      i = afterSeg
      break
    }
    const afterNode = i
    skipWs()
    AS_STICKY_RE.lastIndex = i
    const alias = AS_STICKY_RE.exec(masked)
    if (alias) {
      i += alias[0].length
      node.end = i
      node.alias = true
    } else {
      i = afterNode
    }
    return node
  }
  const node = tree()
  if (!node) return null
  skipWs()
  return masked[i] === ';' ? { node, semi: i } : null
}

function isSelfItem(node: UseNode): boolean {
  return node.segs.length === 1 && node.segs[0]?.name === 'self' && node.children === null
}

// ---------------------------------------------------------------------------
// references(): the paths in one file
// ---------------------------------------------------------------------------

type Head =
  | { kind: 'crate'; dollar: boolean }
  | { kind: 'self' | 'super'; up: number }
  | { kind: 'extern'; unit: Unit }
  /** The first segment is a module below the current one (in a 2015 `use`, below the crate root). */
  | { kind: 'child'; fromRoot: boolean }

type Span = { start: number; end: number; text: string }

type PathFix =
  | { kind: 'resolved'; fullOld: Loc; target: Loc; span: Span | null }
  | { kind: 'unnameable'; target: Loc }

function classifyHead(
  model: Model,
  segs: readonly Seg[],
  leadingColons: boolean,
  unit: Unit,
  module: readonly string[],
  inUse: boolean,
): { head: Head; count: number } | null {
  const first = segs[0]
  if (!first) return null
  const other = model.byCrateName.get(first.name)
  if (leadingColons) return other && other.key !== unit.key ? { head: { kind: 'extern', unit: other }, count: 1 } : null
  if (first.name === 'crate') return { head: { kind: 'crate', dollar: first.text === '$crate' }, count: 1 }
  if (first.name === 'self' || first.name === 'super') {
    let up = first.name === 'super' ? 1 : 0
    let count = 1
    while (segs[count]?.name === 'super') {
      up++
      count++
    }
    return { head: { kind: first.name, up }, count }
  }
  const fromRoot = inUse && unit.edition2015
  if (model.known.has(locKey({ unit, path: [...(fromRoot ? [] : module), first.name] }))) {
    return { head: { kind: 'child', fromRoot }, count: 0 }
  }
  if (other && other.key !== unit.key) return { head: { kind: 'extern', unit: other }, count: 1 }
  return null
}

function baseOf(head: Head, unit: Unit, module: readonly string[]): Loc | null {
  switch (head.kind) {
    case 'crate':
      return { unit, path: [] }
    case 'self':
    case 'super':
      return head.up > module.length ? null : { unit, path: module.slice(0, module.length - head.up) }
    case 'extern':
      return { unit: head.unit, path: [] }
    case 'child':
      return { unit, path: head.fromRoot ? [] : module }
  }
}

function rewriteFile(model: Model, file: string, parsed: Parsed, oldLoc: Loc, newLoc: Loc): FileReferences {
  const { source, masked } = parsed
  const edits: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  /** A module imported by name whose name changed: `use a::old_name;` then `old_name::f()`. */
  const bindings = new Map<string, string>()
  /**
   * A moved module this file saw through a glob of its old parent (`use super::*;`
   * then `mapper::f()`): after the move the glob no longer brings it in.
   */
  const globBound = new Map<string, MovedModule>()
  /** The moved module each renamed binding names, for the rewrites of its uses. */
  const boundModules = new Map<string, MovedModule>()
  const useRanges: Array<[number, number]> = []

  const importEdit = (start: number, end: number, after: string, targets: readonly string[]): ReferenceEdit => ({
    file,
    offset: start,
    before: source.slice(start, end),
    after,
    kind: 'import',
    ...(targets.length > 0 && { targets }),
  })

  const targetsOf = (loc: Loc): string[] => {
    const mm = movedModuleOf(model, loc)
    return mm ? [mm.from] : []
  }

  const unnameable = (offset: number, text: string, target: Loc): void => {
    skipped.push({
      file,
      offset,
      text,
      reason: `its module moves to ${target.path.join('::')} in a binary target, which no other crate can name`,
    })
  }

  /** Resolves a path (a code path, or the root of a `use` tree) and the rewrite of its moved prefix. */
  const fixPath = (segs: readonly Seg[], leadingColons: boolean, inUse: boolean, spanStart: number): PathFix | null => {
    const inline = inlinePathAt(parsed.inline, spanStart)
    const oldModule = [...oldLoc.path, ...inline]
    const newModule = [...newLoc.path, ...inline]
    const classified = classifyHead(model, segs, leadingColons, oldLoc.unit, oldModule, inUse)
    if (!classified) return null
    const { head, count } = classified
    const baseOld = baseOf(head, oldLoc.unit, oldModule)
    const baseNew = baseOf(head, newLoc.unit, newModule)
    if (!baseOld || !baseNew) return null
    const rest = segs.slice(count).map(seg => seg.name)
    const fullOld: Loc = { unit: baseOld.unit, path: [...baseOld.path, ...rest] }
    const target = mapLoc(model, fullOld)
    if (sameLoc(target, { unit: baseNew.unit, path: [...baseNew.path, ...rest] })) {
      return { kind: 'resolved', fullOld, target, span: null }
    }
    // Replace the head and the segments up to where the moved module ends;
    // what follows it (an item, a deeper module that moved with it) stays.
    const cut = Math.max(movedPrefixLength(model, fullOld), baseOld.path.length)
    const taken = Math.max(cut - baseOld.path.length, count === 0 ? 1 : 0)
    const lastSeg = segs[count + taken - 1]
    if (!lastSeg) return null
    const prefix = mapLoc(model, { unit: baseOld.unit, path: [...baseOld.path, ...rest.slice(0, taken)] })
    const stillChild =
      ((head.kind === 'child' && !head.fromRoot) || (head.kind === 'self' && head.up === 0)) &&
      prefix.unit.key === newLoc.unit.key &&
      prefix.path.length === newModule.length + 1 &&
      newModule.every((seg, i) => seg === prefix.path[i])
    // A child renamed in place stays a child: `client_sql::f`, not `crate::a::client_sql::f`.
    const text = stillChild
      ? `${head.kind === 'self' ? 'self::' : ''}${rawIdent(last(prefix.path))}`
      : renderAbsolute(prefix, newLoc.unit, head.kind === 'crate' && head.dollar)
    if (text === null) return { kind: 'unnameable', target: prefix }
    return { kind: 'resolved', fullOld, target, span: { start: spanStart, end: lastSeg.end, text } }
  }

  const recordBinding = (fullOld: Loc, target: Loc): void => {
    const mm = model.byOldKey.get(locKey(fullOld))
    if (!mm) return
    const before = last(fullOld.path)
    const after = last(target.path)
    if (before !== after) {
      bindings.set(before, after)
      boundModules.set(before, mm)
    }
  }

  /** `use <moduleOld>::*`, which reads `moduleNew` after the move. */
  const recordGlob = (moduleOld: Loc, moduleNew: Loc): void => {
    for (const mm of model.modules) {
      if (!sameLoc(parentLoc(mm.old), moduleOld)) continue
      // Still a child of what the glob reads, under the same name: the glob still binds it.
      if (sameLoc(parentLoc(mm.new), moduleNew) && last(mm.old.path) === last(mm.new.path)) continue
      globBound.set(last(mm.old.path), mm)
    }
  }

  const bindsModule = (node: UseNode): boolean =>
    !node.alias && !node.glob && (node.children === null || node.children.some(isSelfItem))

  /** `child` re-rooted as a statement of its own: the moved prefix rendered absolute, the rest as written. */
  const splitText = (child: UseNode, parentOld: Loc, fullOld: Loc): string | null => {
    const depth = Math.max(movedPrefixLength(model, fullOld) - parentOld.path.length, 1)
    const taken = Math.min(depth, child.segs.length)
    const prefix = mapLoc(model, { unit: parentOld.unit, path: fullOld.path.slice(0, parentOld.path.length + taken) })
    const head = renderAbsolute(prefix, newLoc.unit, false)
    const lastSeg = child.segs[taken - 1]
    if (head === null || !lastSeg) return null
    return head + source.slice(lastSeg.end, child.end)
  }

  /**
   * Inside a group a moved item cannot be re-pointed in place (`crate::` and
   * `super::` only start a path), so it leaves the group as a `use` of its own.
   * Returns 'emptied' when every item left.
   */
  const rewriteGroup = (
    node: UseNode,
    parentOld: Loc,
    parentNew: Loc,
    local: ReferenceEdit[],
    splits: string[],
    targets: Set<string>,
  ): 'kept' | 'emptied' => {
    const children = node.children ?? []
    const removed = children.map(() => false)
    children.forEach((child, i) => {
      const first = child.segs[0]
      if (!first) {
        if (child.glob) recordGlob(parentOld, parentNew)
        if (child.children && rewriteGroup(child, parentOld, parentNew, local, splits, targets) === 'emptied') removed[i] = true
        return
      }
      if (first.name === 'self' || first.name === 'super' || first.name === 'crate') return
      const names = child.segs.map(seg => seg.name)
      const fullOld: Loc = { unit: parentOld.unit, path: [...parentOld.path, ...names] }
      const target = mapLoc(model, fullOld)
      if (child.glob) recordGlob(fullOld, target)
      if (sameLoc(target, { unit: parentNew.unit, path: [...parentNew.path, ...names] })) {
        if (child.children && rewriteGroup(child, fullOld, target, local, splits, targets) === 'emptied') removed[i] = true
        return
      }
      const text = splitText(child, parentOld, fullOld)
      if (text === null) {
        unnameable(child.start, source.slice(child.start, child.end), target)
        return
      }
      splits.push(text)
      for (const moved of targetsOf(fullOld)) targets.add(moved)
      removed[i] = true
      if (bindsModule(child)) recordBinding(fullOld, target)
    })
    if (!removed.some(Boolean)) return 'kept'
    if (removed.every(Boolean)) return 'emptied'
    const lastKept = removed.lastIndexOf(false)
    for (let i = 0; i < children.length; i++) {
      if (!removed[i]) continue
      const child = children[i]
      const next = children[i + 1]
      const keptBefore = children[lastKept]
      const lastChild = children[children.length - 1]
      if (!child || !keptBefore || !lastChild) continue
      if (i > lastKept) {
        // The tail: from the last kept item's end, so its separator goes too.
        local.push(importEdit(keptBefore.end, lastChild.end, '', [...targets]))
        break
      }
      if (next) local.push(importEdit(child.start, next.start, '', [...targets]))
    }
    return 'kept'
  }

  const rewriteUse = (stmtStart: number, visText: string, root: UseNode, semi: number): void => {
    if (root.segs.length === 0) return
    const fix = fixPath(root.segs, root.leadingColons, true, root.start)
    if (!fix) return
    if (fix.kind === 'unnameable') {
      unnameable(root.start, source.slice(root.start, root.end), fix.target)
      return
    }
    const local: ReferenceEdit[] = []
    const splits: string[] = []
    const targets = new Set<string>(fix.span ? targetsOf(fix.fullOld) : [])
    if (fix.span) local.push(importEdit(fix.span.start, fix.span.end, fix.span.text, [...targets]))
    if (bindsModule(root)) recordBinding(fix.fullOld, fix.target)
    if (root.glob) recordGlob(fix.fullOld, fix.target)
    const emptied = root.children !== null && rewriteGroup(root, fix.fullOld, fix.target, local, splits, targets) === 'emptied'
    const attrStart = attributesStart(masked, stmtStart)
    const lineStart = lineStartOf(source, attrStart)
    const indent = BLANK_RE.test(source.slice(lineStart, attrStart)) ? source.slice(lineStart, attrStart) : ''
    const attrs = source.slice(attrStart, stmtStart)
    const vis = visText.trim() ? `${visText.trim()} ` : ''
    if (emptied) {
      // Every item left the group: the statement becomes the split-out statements.
      const after = splits.map((text, i) => `${i ? `\n${indent}${attrs}` : ''}${vis}use ${text};`).join('')
      edits.push(importEdit(stmtStart, semi + 1, after, [...targets]))
      return
    }
    edits.push(...local)
    if (splits.length > 0) {
      edits.push({
        file,
        offset: semi + 1,
        before: '',
        after: splits.map(text => `\n${indent}${attrs}${vis}use ${text};`).join(''),
        kind: 'import',
        ...(targets.size > 0 && { targets: [...targets] }),
      })
    }
  }

  for (const match of masked.matchAll(USE_RE)) {
    const stmtStart = match.index
    if (useRanges.some(([start, end]) => stmtStart >= start && stmtStart < end)) continue
    const parsedUse = parseUseTree(masked, stmtStart + match[0].length)
    if (!parsedUse) continue
    useRanges.push([stmtStart, parsedUse.semi + 1])
    rewriteUse(stmtStart, match[1] ?? '', parsedUse.node, parsedUse.semi)
  }

  for (const match of masked.matchAll(CODE_PATH_RE)) {
    const start = match.index
    if (useRanges.some(([from, to]) => start >= from && start < to)) continue
    const segs = [...match[0].matchAll(SEG_RE)].map(seg => segOf(seg[0], start + seg.index))
    const fix = fixPath(segs, false, false, start)
    if (fix?.kind === 'unnameable') {
      unnameable(start, match[0], fix.target)
      continue
    }
    if (fix?.span) {
      edits.push(importEdit(fix.span.start, fix.span.end, fix.span.text, targetsOf(fix.fullOld)))
      continue
    }
    const first = segs[0]
    if (!first || fix) continue
    // The import renamed the module it binds; its uses in this file follow.
    const renamed = bindings.get(first.name)
    if (renamed) {
      const bound = boundModules.get(first.name)
      edits.push(importEdit(first.start, first.end, rawIdent(renamed), bound ? [bound.from] : []))
      continue
    }
    const globbed = globBound.get(first.name)
    const absolute = globbed ? renderAbsolute(globbed.new, newLoc.unit, false) : null
    if (absolute) edits.push(importEdit(first.start, first.end, absolute, [globbed!.from]))
  }

  return withoutOverlaps(edits, skipped)
}

/** Keeps edits apart: one that overlaps an earlier one is reported, not applied. */
function withoutOverlaps(edits: ReferenceEdit[], skipped: SkippedReference[]): FileReferences {
  const kept: ReferenceEdit[] = []
  let end = -1
  for (const edit of [...edits].sort((a, b) => a.offset - b.offset || a.before.length - b.before.length)) {
    if (edit.offset < end) {
      skipped.push({ file: edit.file, offset: edit.offset, text: edit.before, reason: 'overlaps another rewrite of the same path' })
      continue
    }
    kept.push(edit)
    end = Math.max(end, edit.offset + edit.before.length)
  }
  return { edits: kept, skipped }
}

// ---------------------------------------------------------------------------
// structural(): `mod` lines and new parent modules
// ---------------------------------------------------------------------------

type FilePlan = {
  removals: ModDecl[]
  renames: Array<{ offset: number; before: string; after: string }>
  /** With `reexport`: a `mod x;` turned into the `use` of its new place, and the moved file it keeps reachable. */
  aliases: Array<{ offset: number; before: string; after: string; target: string }>
  inserts: string[][]
}

type PendingParent = { loc: Loc; blocks: string[][]; rank: number }

/** private < pub(self)/pub(super)/pub(in …) < pub(crate) < pub. */
function visRank(vis: string): number {
  if (vis === '') return 0
  if (vis === 'pub') return 3
  return PUB_CRATE_RE.test(vis) ? 2 : 1
}

/** A restricted visibility names a place relative to the OLD parent; pub(crate) keeps it reachable. */
function visOfRank(rank: number): string {
  if (rank === 3) return 'pub '
  return rank > 0 ? 'pub(crate) ' : ''
}

/**
 * The `mod` line with its attributes and docs, renamed, as dedented lines;
 * `pub(crate)` put before a private one when `raise`.
 */
function declLines(parsed: Parsed, decl: ModDecl, name: string, raise = false): string[] {
  const { source } = parsed
  const head =
    raise && decl.vis === ''
      ? `${source.slice(decl.textStart, decl.declStart)}pub(crate) ${source.slice(decl.declStart, decl.nameStart)}`
      : source.slice(decl.textStart, decl.nameStart)
  const text = head + rawIdent(name) + source.slice(decl.nameEnd, decl.end)
  const lines = text.split('\n')
  const indents = lines.filter(line => line.trim()).map(line => LEADING_WS_RE.exec(line)?.[0].length ?? 0)
  const indent = Math.min(...indents, Number.MAX_SAFE_INTEGER)
  return lines.map(line => line.slice(Math.min(indent, LEADING_WS_RE.exec(line)?.[0].length ?? 0)))
}

/** The `use`/`extern crate` block at the top, and where the first item starts. */
export function leadingRegion(masked: string): { lastUseEnd: number; firstItem: number } {
  let p = 0
  let lastUseEnd = -1
  let pendingAttr = -1
  for (;;) {
    while (isWs(masked[p])) p++
    if (p >= masked.length) break
    if (masked.startsWith('#![', p) || masked.startsWith('#[', p)) {
      const inner = masked[p + 1] === '!'
      if (!inner && pendingAttr < 0) pendingAttr = p
      const close = closingOf(masked, p + (inner ? 2 : 1), '[', ']')
      if (close < 0) break
      p = close + 1
      continue
    }
    LEAD_USE_RE.lastIndex = p
    if (!LEAD_USE_RE.test(masked)) break
    let depth = 0
    let semi = -1
    for (let i = p; i < masked.length; i++) {
      if (masked[i] === '{') depth++
      else if (masked[i] === '}') depth--
      else if (masked[i] === ';' && depth === 0) {
        semi = i
        break
      }
    }
    if (semi < 0) break
    lastUseEnd = semi + 1
    pendingAttr = -1
    p = semi + 1
  }
  return { lastUseEnd, firstItem: pendingAttr >= 0 ? pendingAttr : Math.min(p, masked.length) }
}

/**
 * Where new `mod` lines go: after the last `mod` line that stays, else where
 * the first removed one was, else after the leading `use` block, else before
 * the first item.
 */
export function insertionEdit(parsed: Parsed, removed: ReadonlySet<ModDecl>, blocks: readonly string[][]): { offset: number; after: string } {
  const { source } = parsed
  const lines = blocks.flat()
  const kept = parsed.decls.filter(decl => !removed.has(decl))
  const anchor = kept[kept.length - 1]
  if (anchor) {
    const lineStart = lineStartOf(source, anchor.declStart)
    const end = lineEndOf(source, anchor.end)
    const indent = LEADING_WS_RE.exec(source.slice(lineStart, end))?.[0] ?? ''
    return { offset: end, after: lines.map(line => `\n${line ? indent + line : line}`).join('') }
  }
  const firstRemoved = parsed.decls.find(decl => removed.has(decl))
  if (firstRemoved) return { offset: firstRemoved.removeStart, after: `${lines.join('\n')}\n` }
  const lead = leadingRegion(parsed.masked)
  if (lead.lastUseEnd >= 0) return { offset: lineEndOf(source, lead.lastUseEnd), after: `\n\n${lines.join('\n')}` }
  if (lead.firstItem >= source.length) {
    return { offset: source.length, after: `${source === '' || source.endsWith('\n') ? '' : '\n'}${lines.join('\n')}\n` }
  }
  return { offset: lineStartOf(source, lead.firstItem), after: `${lines.join('\n')}\n\n` }
}

/** `mod.rs` when the crate's nested modules already use it, `<dir>.rs` otherwise (the 2018 default). */
function crateStyle(model: Model, unit: Unit): 'mod.rs' | 'dir.rs' {
  const { ctx } = model
  let modRs = 0
  let dirRs = 0
  for (const mm of model.modules) {
    if (mm.old.unit.key !== unit.key) continue
    if (basename(mm.from) === 'mod.rs') modRs++
    else if (ctx.dirExists(mm.from.replace(RS_FILE_RE, ''))) dirRs++
  }
  for (const root of unit.rootFiles) {
    for (const decl of parsedOf(model, root)?.decls ?? []) {
      if (decl.pathAttr) continue
      if (ctx.fileExists(join(unit.srcDir, decl.name, 'mod.rs'))) modRs++
      else if (ctx.fileExists(join(unit.srcDir, `${decl.name}.rs`)) && ctx.dirExists(join(unit.srcDir, decl.name))) dirRs++
    }
  }
  return modRs > 0 && modRs >= dirRs ? 'mod.rs' : 'dir.rs'
}

/** Where a module's `mod x;` lines look for x.rs: beside a mod.rs, below a non-mod-rs file. */
function childDirOf(file: string): string {
  return basename(file) === 'mod.rs' ? dirname(file) : file.replace(RS_FILE_RE, '')
}

/** A moved module's own children that stay behind: its `mod x;` would no longer find them. */
function orphanedChildren(model: Model, mm: MovedModule): SkippedReference[] {
  const { ctx } = model
  const oldDir = childDirOf(mm.from)
  const newDir = childDirOf(mm.to)
  if (oldDir === newDir) return []
  const parsed = parsedOf(model, mm.from)
  if (!parsed) return []
  const out: SkippedReference[] = []
  for (const decl of parsed.decls) {
    if (decl.pathAttr) continue
    const child = [join(oldDir, `${decl.name}.rs`), join(oldDir, decl.name, 'mod.rs')].find(file => ctx.fileExists(file))
    if (!child || ctx.destinationOf.has(child)) continue
    out.push({
      file: mm.from,
      offset: decl.declStart,
      text: parsed.source.slice(decl.declStart, decl.end),
      reason: `its child module ${relative(ctx.root, child)} does not move, and \`mod ${decl.name};\` will look for it under ${relative(ctx.root, newDir)}: move it too`,
    })
  }
  return out
}

/**
 * Whether the old parent still names the module in a path past its own `mod`
 * line — `pub use x::Item;`, `x::f()` — so the path crosses into another
 * module after the move, where a private `mod x;` is out of reach (E0603).
 */
function namedOutsideDecls(parsed: Parsed, decls: readonly ModDecl[], name: string): boolean {
  const pathUse = new RegExp(String.raw`(?<![\w$])(?:r#)?${name}\s*::`, 'g')
  for (const match of parsed.masked.matchAll(pathUse)) {
    if (!decls.some(decl => match.index >= decl.blockStart && match.index < decl.end)) return true
  }
  return false
}

/**
 * With `reexport`, whether the old parent keeps the moved module reachable at
 * its old path: it stays put itself, its `mod` lines carry no module-only
 * attribute, and something the scan cannot rewrite still reaches the old
 * path — another crate, when the module was `pub` — or the parent's own code
 * names it. A `pub(crate)` or private module's other users are all in the
 * crate, so they are rewritten as without `reexport`; an alias nobody used
 * was an unused import (the directed #425 run deleted two by hand).
 */
function keepsOldPath(ctx: MoveContext, mm: MovedModule, parent: Parsed, reexport: boolean): boolean {
  if (!reexport || !mm.parentFile || ctx.destinationOf.has(mm.parentFile)) return false
  if (mm.decls.some(decl => decl.pathAttr || MODULE_ONLY_ATTR_RE.test(parent.source.slice(decl.blockStart, decl.declStart)))) {
    return false
  }
  return mm.decls.some(decl => visRank(decl.vis) === 3) || namedOutsideDecls(parent, mm.decls, last(mm.old.path))
}

function structural(
  ctx: MoveContext,
  options: { reexport: boolean } = { reexport: false },
): FileReferences & { created: CreatedFile[]; warnings: string[]; aliased?: string[] } {
  const model = moveModel(ctx)
  const skipped: SkippedReference[] = [...model.skipped]
  const warnings: string[] = []
  const aliased: string[] = []
  const plans = new Map<string, FilePlan>()
  const planOf = (file: string): FilePlan => {
    const known = plans.get(file)
    if (known) return known
    const plan: FilePlan = { removals: [], renames: [], aliases: [], inserts: [] }
    plans.set(file, plan)
    return plan
  }
  const pending = new Map<string, PendingParent>()
  const addPending = (loc: Loc, blocks: string[][], rank: number): void => {
    const known = pending.get(locKey(loc))
    if (known) {
      known.blocks.push(...blocks)
      known.rank = Math.max(known.rank, rank)
    } else {
      pending.set(locKey(loc), { loc, blocks: [...blocks], rank })
    }
  }

  for (const mm of model.modules) {
    skipped.push(...orphanedChildren(model, mm))
    const parent = mm.parentFile ? parsedOf(model, mm.parentFile) : null
    if (!mm.parentFile || !parent || mm.decls.length === 0 || sameLoc(mm.old, mm.new)) continue
    const oldName = last(mm.old.path)
    const newName = last(mm.new.path)
    const newParent = parentLoc(mm.new)
    if (moduleFileAfter(model, newParent) === mm.parentFile) {
      // Same parent file after the move: a stem change renames the line in place.
      if (oldName === newName) continue
      for (const decl of mm.decls) {
        planOf(mm.parentFile).renames.push({
          offset: decl.nameStart,
          before: parent.source.slice(decl.nameStart, decl.nameEnd),
          after: rawIdent(newName),
        })
      }
      continue
    }
    const alias = keepsOldPath(ctx, mm, parent, options.reexport) ? renderAbsolute(mm.new, mm.old.unit, false) : null
    if (alias !== null) {
      // The old path stays: its `mod` line becomes the `use` of the new place,
      // attributes and docs kept, the old name kept with `as` when it changed.
      const rename = oldName === newName ? '' : ` as ${rawIdent(oldName)}`
      for (const decl of mm.decls) {
        planOf(mm.parentFile).aliases.push({
          offset: decl.declStart,
          before: parent.source.slice(decl.declStart, decl.end),
          after: `${decl.vis ? `${decl.vis} ` : ''}use ${alias}${rename};`,
          target: mm.from,
        })
      }
      aliased.push(mm.from)
    } else {
      planOf(mm.parentFile).removals.push(...mm.decls)
    }
    // A private module its old parent still reaches into: the path now crosses
    // into the new parent, so the module needs pub(crate) there (as it does
    // for the `use` that keeps its old path).
    const raise = mm.decls.every(decl => visRank(decl.vis) === 0) && namedOutsideDecls(parent, mm.decls, oldName)
    if (raise) {
      warnings.push(
        `${relative(ctx.root, mm.to)}: \`mod ${newName};\` is now pub(crate), because ${relative(ctx.root, mm.parentFile)} still uses it from outside its new parent`,
      )
    }
    addPending(
      newParent,
      mm.decls.map(decl => declLines(parent, decl, newName, raise)),
      Math.max(...mm.decls.map(decl => visRank(decl.vis)), raise ? 2 : 0),
    )
  }

  // Deepest parent first: a missing one is created, and declared in its own parent in turn.
  const created: CreatedFile[] = []
  while (pending.size > 0) {
    let deepest: PendingParent | null = null
    for (const entry of pending.values()) {
      if (!deepest || entry.loc.path.length > deepest.loc.path.length) deepest = entry
    }
    if (!deepest) break
    pending.delete(locKey(deepest.loc))
    const file = moduleFileAfter(model, deepest.loc)
    if (file) {
      planOf(file).inserts.push(...deepest.blocks)
      continue
    }
    if (deepest.loc.path.length === 0) {
      skipped.push({ file: deepest.loc.unit.srcDir, offset: 0, text: '', reason: 'the crate root file was not found: no `mod` line added' })
      continue
    }
    const base = join(deepest.loc.unit.srcDir, ...deepest.loc.path)
    const absPath = crateStyle(model, deepest.loc.unit) === 'mod.rs' ? join(base, 'mod.rs') : `${base}.rs`
    created.push({ absPath, content: `${deepest.blocks.flat().join('\n')}\n` })
    addPending(parentLoc(deepest.loc), [[`${visOfRank(deepest.rank)}mod ${rawIdent(last(deepest.loc.path))};`]], deepest.rank)
  }

  const edits: ReferenceEdit[] = []
  for (const [file, plan] of plans) {
    const parsed = parsedOf(model, file)
    if (!parsed) {
      skipped.push({ file, offset: 0, text: '', reason: 'could not be read: its `mod` lines are left as they are' })
      continue
    }
    for (const decl of plan.removals) {
      // A removed line that opened the file takes the blank line after it,
      // so the file does not start with one.
      const removeEnd =
        decl.removeStart === 0 && parsed.source.startsWith('\n', decl.removeEnd) ? decl.removeEnd + 1 : decl.removeEnd
      edits.push({
        file,
        offset: decl.removeStart,
        before: parsed.source.slice(decl.removeStart, removeEnd),
        after: '',
        kind: 'declaration',
      })
    }
    for (const rename of plan.renames) edits.push({ file, ...rename, kind: 'declaration' })
    for (const { target, ...alias } of plan.aliases) edits.push({ file, ...alias, kind: 'declaration', targets: [target] })
    if (plan.inserts.length > 0) {
      const insert = insertionEdit(parsed, new Set(plan.removals), plan.inserts)
      edits.push({ file, offset: insert.offset, before: '', after: insert.after, kind: 'declaration' })
    }
  }
  return { edits, skipped, created, warnings, ...(aliased.length > 0 && { aliased }) }
}

// ---------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------

export const rustAdapter: NameAdapter = {
  id: 'rust',

  appliesTo(file: CandidateFile): boolean {
    return file.lang === 'rust' || RS_FILE_RE.test(file.absPath)
  },

  searchTerms(ctx: MoveContext): string[] {
    if (!ctx.moves.some(move => RS_FILE_RE.test(move.from))) return []
    const model = moveModel(ctx)
    // Every path to a moved module names it, or comes from a crate that names its crate.
    const terms = new Set<string>()
    for (const mm of model.modules) terms.add(last(mm.old.path))
    for (const name of model.byCrateName.keys()) terms.add(name)
    return [...terms]
  },

  references(file: CandidateFile, ctx: MoveContext): FileReferences {
    const none: FileReferences = { edits: [], skipped: [] }
    const model = moveModel(ctx)
    if (model.modules.length === 0 || model.unplaced.has(file.absPath)) return none
    const moved = model.byFrom.get(file.absPath)
    const oldLoc = moved ? moved.old : locOf(model, file.absPath)
    const newLoc = moved ? moved.new : oldLoc
    if (!oldLoc || !newLoc) return none
    const parsed = parseSource(file.source)
    if (!parsed) {
      return {
        edits: [],
        skipped: [{ file: file.absPath, offset: 0, text: '', reason: 'code could not be told apart from strings and comments' }],
      }
    }
    return rewriteFile(model, file.absPath, parsed, oldLoc, newLoc)
  },

  structural,
}
