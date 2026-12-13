// PHP namespaces for a Refactor move. Under PSR-4 a class's namespace is its
// directory, mapped through composer.json's `autoload`/`autoload-dev` `psr-4`
// prefixes ({"App\\": "src/"}: src/Foo/Bar.php is App\Foo\Bar), so moving a
// file renames every class it declares. This adapter rewrites what names them:
// the moved file's `namespace` clause, `use` imports (aliased, grouped,
// `function`/`const`), qualified names in code — fully qualified, or relative to
// the file's namespace or to an imported alias — class names in strings, in
// both spellings ('App\Foo\Bar' and "App\\Foo\\Bar"), docblocks, and the
// class names in YAML and XML service definitions.
//
// A move also creates imports that did not exist: a class of the old namespace
// used the moved class bare, and the moved class used its old siblings bare.
// Both get a `use` line.
//
// A file is refused when its namespace is not where PSR-4 puts it, or when its
// destination is outside every PSR-4 root: there is no namespace to give it.

import { basename, dirname, extname, join, relative, resolve } from 'path'

import { maskSourceForLang, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type { OutlineLang, SymbolKind } from 'src/tools/shared/codeOutline/types.js'
import type {
  CandidateFile,
  FileReferences,
  MoveContext,
  NameAdapter,
  ReferenceEdit,
  ReferenceKind,
  SkippedReference,
} from 'src/tools/RefactorTool/references/types.js'

/** Files that name classes by their fully-qualified name without being PHP: Symfony and Laravel service files. */
const CLASS_NAMING_LANGS: ReadonlySet<string> = new Set<OutlineLang>(['yaml', 'xml'])
const CLASS_KINDS: ReadonlySet<SymbolKind> = new Set<SymbolKind>(['class', 'interface', 'trait', 'enum'])

// Read on the masked text, so a keyword inside a string or a comment never counts.
const NAMESPACE_CLAUSE_RE = /^([ \t]*namespace[ \t]+)([A-Za-z_]\w*(?:\\[A-Za-z_]\w*)*)[ \t]*([;{])[^\n]*/gm
const USE_STATEMENT_RE = /^([ \t]*)(use[ \t]+(?:(function|const)[ \t]+)?)([^;]*);[^\n]*/gm
const USE_ITEM_RE = /(\\?)([A-Za-z_]\w*(?:\\[A-Za-z_]\w*)*)(?:\s+[aA][sS]\s+([A-Za-z_]\w*))?/g
const GROUP_ENTRY_RE = /(?:(function|const)\s+)?([A-Za-z_]\w*(?:\\[A-Za-z_]\w*)*)(?:\s+[aA][sS]\s+([A-Za-z_]\w*))?/g
/** `App\Foo\Bar`, `\App\Foo\Bar` — at least two segments, not inside a longer name or after a `$`. */
const NAME_RE = /(?<![\w\\$])\\?[A-Za-z_]\w*(?:\\[A-Za-z_]\w*)+/g
/** The same name spelled with escaped separators, as a double-quoted string holds it: "App\\Foo\\Bar". */
const ESCAPED_NAME_RE = /(?<![\w\\])(?:\\\\)?[A-Za-z_]\w*(?:\\\\[A-Za-z_]\w*)+/g
/** A bare capitalized name in code: a class the file uses without qualifying it. */
const CLASS_USE_RE = /(?<![\w\\$])(?<!->)(?<!::)[A-Z]\w*(?![\w\\])/g
const IDENTIFIER_RE = /^[A-Za-z_]\w*$/
const EDGE_SLASHES_RE = /^\\|\\$/g
const NAME_CHAR_RE = /\w/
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
 * leaves whitespace inside a literal as it is, so whitespace alone cannot end
 * it). The JVM adapter carries the same reading without PHP's `#` comments.
 */
function regionsOf(source: string, masked: string): Uint8Array {
  const regions = new Uint8Array(source.length)
  let span = CODE
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!
    if (masked[i] !== ch) {
      if (span === CODE) {
        const comment = ch === '#' || (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*'))
        span = comment ? COMMENT : STRING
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

type NamespaceClause = Range & { name: string; offset: number; braced: boolean }

type UseItem = { name: string; nameOffset: number; alias: string | null }

type GroupEntry = { keyword: string | null; name: string; alias: string | null }

export type UseStatement = Range & {
  indent: string
  /** Where `use` starts, and just past its `;`. */
  useOffset: number
  useEnd: number
  kind: 'class' | 'function' | 'const'
  /** Imports sit at the namespace level; a `use` inside a class body is a trait. */
  topLevel: boolean
  items: UseItem[]
  /** `use App\Foo\{Bar, Qux as Q}`: the prefix without its slashes, and the entries relative to it. */
  group: { prefix: string; prefixOffset: number; leadingSlash: boolean; entries: GroupEntry[] } | null
}

export type ParsedSource = {
  masked: string
  regions: Uint8Array
  namespaces: NamespaceClause[]
  uses: UseStatement[]
  /** The namespace and import lines: a name there is not a use of it. */
  statements: Range[]
  /** Lowercased alias → fully-qualified class or namespace (PHP resolves names case-insensitively). */
  aliases: Map<string, string>
}

function parseGroup(body: string, bodyOffset: number): UseStatement['group'] {
  const open = body.indexOf('{')
  const head = body.slice(0, open)
  const lead = head.length - head.trimStart().length
  const leadingSlash = head.trimStart().startsWith('\\')
  const prefix = head.trim().replace(EDGE_SLASHES_RE, '')
  const entries: GroupEntry[] = []
  for (const m of body.slice(open + 1, body.lastIndexOf('}')).matchAll(GROUP_ENTRY_RE)) {
    entries.push({ keyword: m[1] ?? null, name: m[2]!, alias: m[3] ?? null })
  }
  return { prefix, prefixOffset: bodyOffset + lead + (leadingSlash ? 1 : 0), leadingSlash, entries }
}

export function parseSource(source: string): ParsedSource {
  const masked = maskSourceForLang(source, 'php') ?? source
  const namespaces: NamespaceClause[] = []
  for (const m of masked.matchAll(NAMESPACE_CLAUSE_RE)) {
    namespaces.push({
      start: m.index,
      end: m.index + m[0].length,
      name: m[2]!,
      offset: m.index + m[1]!.length,
      braced: m[3] === '{',
    })
  }
  const importDepth = namespaces[0]?.braced ? 1 : 0
  const uses: UseStatement[] = []
  let depth = 0
  let scanned = 0
  for (const m of masked.matchAll(USE_STATEMENT_RE)) {
    for (; scanned < m.index; scanned++) {
      if (masked[scanned] === '{') depth++
      else if (masked[scanned] === '}') depth--
    }
    const body = m[4]!
    const bodyOffset = m.index + m[1]!.length + m[2]!.length
    const items: UseItem[] = []
    const group = body.includes('{') ? parseGroup(body, bodyOffset) : null
    if (!group) {
      for (const item of body.matchAll(USE_ITEM_RE)) {
        items.push({ name: item[2]!, nameOffset: bodyOffset + item.index + item[1]!.length, alias: item[3] ?? null })
      }
    }
    uses.push({
      start: m.index,
      end: m.index + m[0].length,
      indent: m[1]!,
      useOffset: m.index + m[1]!.length,
      useEnd: bodyOffset + body.length + 1,
      kind: m[3] === 'function' ? 'function' : m[3] === 'const' ? 'const' : 'class',
      topLevel: depth === importDepth,
      items,
      group,
    })
  }

  const imports = uses.filter(use => use.topLevel)
  const aliases = new Map<string, string>()
  for (const use of imports) {
    if (use.kind !== 'class') continue
    for (const item of use.items) {
      aliases.set((item.alias ?? item.name.slice(item.name.lastIndexOf('\\') + 1)).toLowerCase(), item.name)
    }
    for (const entry of use.group?.entries ?? []) {
      if (entry.keyword) continue
      const full = `${use.group!.prefix}\\${entry.name}`
      aliases.set((entry.alias ?? full.slice(full.lastIndexOf('\\') + 1)).toLowerCase(), full)
    }
  }
  return {
    masked,
    regions: regionsOf(source, masked),
    namespaces,
    uses,
    statements: [...namespaces, ...imports],
    aliases,
  }
}

function inRanges(ranges: readonly Range[], offset: number): boolean {
  return ranges.some(range => offset >= range.start && offset < range.end)
}

/** The first offset where code uses the class `name` bare, or -1. */
function firstUse(parsed: ParsedSource, name: string): number {
  const { masked } = parsed
  for (let at = masked.indexOf(name); at >= 0; at = masked.indexOf(name, at + 1)) {
    const before = masked[at - 1]
    if (before !== undefined && (NAME_CHAR_RE.test(before) || before === '\\' || before === '$')) continue
    const two = masked.slice(Math.max(0, at - 2), at)
    if (two === '->' || two === '::') continue
    const after = masked[at + name.length]
    if (after !== undefined && (NAME_CHAR_RE.test(after) || after === '\\')) continue
    if (inRanges(parsed.statements, at)) continue
    return at
  }
  return -1
}

/** The namespace in force at `offset`: the last clause before it. */
function namespaceAt(parsed: ParsedSource, offset: number): string | null {
  let name: string | null = null
  for (const clause of parsed.namespaces) {
    if (clause.offset > offset) break
    name = clause.name
  }
  return name
}

// ---------------------------------------------------------------------------
// PSR-4
// ---------------------------------------------------------------------------

type Psr4Root = { prefix: readonly string[]; dir: string }

type Composer = { roots: Psr4Root[] } | { error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseComposer(text: string, dir: string, rel: (path: string) => string): Composer {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (e) {
    // Not swallowed: the reason reaches the model as why the move was refused.
    return { error: `${rel(join(dir, 'composer.json'))} is not valid JSON (${e instanceof Error ? e.message : String(e)})` }
  }
  const roots: Psr4Root[] = []
  if (!isRecord(json)) return { roots }
  for (const section of ['autoload', 'autoload-dev']) {
    const autoload = json[section]
    const map = isRecord(autoload) ? autoload['psr-4'] : undefined
    if (!isRecord(map)) continue
    for (const [prefix, dirs] of Object.entries(map)) {
      const list = typeof dirs === 'string' ? [dirs] : Array.isArray(dirs) ? dirs : []
      for (const target of list) {
        if (typeof target !== 'string') continue
        roots.push({ prefix: prefix.split('\\').filter(Boolean), dir: resolve(dir, target) })
      }
    }
  }
  return { roots }
}

/** The nearest composer.json at or above `dir`, up to the project root. */
export function composerFor(dir: string, ctx: MoveContext, rel: (path: string) => string): Composer | null {
  for (let current = dir; ; ) {
    const text = ctx.readConfig(join(current, 'composer.json'))
    if (text !== null) return parseComposer(text, current, rel)
    const parent = dirname(current)
    if (current === ctx.root || parent === current) return null
    current = parent
  }
}

/** The namespace PSR-4 gives a directory: the most specific root holding it, plus the directories under it. */
export function namespaceOf(dir: string, roots: readonly Psr4Root[]): string[] | null {
  let best: Psr4Root | null = null
  for (const root of roots) {
    if (dir !== root.dir && !dir.startsWith(`${root.dir}/`)) continue
    if (!best || root.dir.length > best.dir.length) best = root
  }
  if (!best) return null
  return [...best.prefix, ...dir.slice(best.dir.length).split('/').filter(Boolean)]
}

// ---------------------------------------------------------------------------
// The move, once per context
// ---------------------------------------------------------------------------

export type PlacedFile = {
  from: string
  to: string
  oldNamespace: string
  newNamespace: string
  /** Every top-level name the file declares: classes, functions, constants. */
  names: readonly string[]
  /** The classes, interfaces, traits and enums: what another file can use bare. */
  classes: readonly string[]
}

type Refusal = { offset: number; text: string; reason: string }

export type PhpMoveTable = {
  placed: readonly PlacedFile[]
  placedByFrom: ReadonlyMap<string, PlacedFile>
  refused: ReadonlyMap<string, Refusal>
  /** old fully-qualified name → new, for every name a placed file declares. */
  types: ReadonlyMap<string, string>
  /** old namespace → new, for a namespace whose directory moved whole. */
  namespaces: ReadonlyMap<string, string>
  /** old fully-qualified name or old namespace → the moved files that declare it (paths before the move). */
  owners: ReadonlyMap<string, readonly string[]>
}

function placeFile(from: string, to: string, ctx: MoveContext): PlacedFile | Refusal {
  const rel = (path: string): string => relative(ctx.root, path) || '.'
  const source = ctx.readConfig(from)
  if (source === null) return { offset: 0, text: basename(from), reason: 'could not be read to find its namespace' }
  const parsed = parseSource(source)
  const clause = parsed.namespaces[0]
  if (!clause) {
    return { offset: 0, text: basename(from), reason: 'declares no namespace, so PSR-4 does not place it; add a namespace first' }
  }
  const refuse = (reason: string): Refusal => ({ offset: clause.offset, text: clause.name, reason })
  if (parsed.namespaces.length > 1) return refuse('declares more than one namespace; split the file first')
  if (clause.braced) return refuse('a braced namespace block is not rewritten; edit it by hand')

  const topLevel = scanSymbols(source, 'php').filter(entry => entry.depth === 0)
  const classes = topLevel.filter(entry => CLASS_KINDS.has(entry.kind)).map(entry => entry.name)
  const stem = basename(from, extname(from))
  if (basename(to, extname(to)) !== stem && classes.includes(stem)) {
    return refuse(`PSR-4 names a class after its file; move ${stem} under its own name, then rename the class`)
  }

  const oldDir = dirname(from)
  const composer = composerFor(oldDir, ctx, rel)
  if (!composer) return refuse('no composer.json above it maps PSR-4 namespaces')
  if ('error' in composer) return refuse(composer.error)
  const expected = namespaceOf(oldDir, composer.roots)
  if (!expected) return refuse(`${rel(oldDir)} is under no PSR-4 root of composer.json`)
  if (expected.join('\\') !== clause.name) {
    return refuse(`namespace ${clause.name} is not where PSR-4 puts ${rel(oldDir)} (${expected.join('\\')})`)
  }
  const newDir = dirname(to)
  const destination = composerFor(newDir, ctx, rel)
  if (destination && 'error' in destination) return refuse(destination.error)
  const next = destination ? namespaceOf(newDir, destination.roots) : null
  if (!next || next.length === 0) {
    return refuse(`the destination ${rel(newDir)} is outside every PSR-4 root of composer.json, so it has no namespace`)
  }
  if (!next.every(segment => IDENTIFIER_RE.test(segment))) return refuse(`${rel(newDir)} is not a valid namespace`)

  return {
    from,
    to,
    oldNamespace: clause.name,
    newNamespace: next.join('\\'),
    names: [...new Set(topLevel.map(entry => entry.name))],
    classes,
  }
}

function isUnderMovedDir(dir: string, movedDirs: ReadonlyMap<string, string>): boolean {
  for (const from of movedDirs.keys()) {
    if (dir === from || dir.startsWith(`${from}/`)) return true
  }
  return false
}

function buildTable(ctx: MoveContext): PhpMoveTable {
  const placed: PlacedFile[] = []
  const refused = new Map<string, Refusal>()
  for (const move of ctx.moves) {
    if (extname(move.from).toLowerCase() !== '.php') continue
    const result = placeFile(move.from, move.to, ctx)
    if ('reason' in result) refused.set(move.from, result)
    else if (result.oldNamespace !== result.newNamespace) placed.push(result)
  }

  const types = new Map<string, string>()
  const namespaces = new Map<string, string>()
  const conflicting = new Set<string>()
  const owners = new Map<string, string[]>()
  const own = (name: string, from: string): void => {
    owners.set(name, [...(owners.get(name) ?? []), from])
  }
  for (const file of placed) {
    for (const name of file.names) {
      types.set(`${file.oldNamespace}\\${name}`, `${file.newNamespace}\\${name}`)
      own(`${file.oldNamespace}\\${name}`, file.from)
    }
    own(file.oldNamespace, file.from)
    // A namespace is renamed as a whole only when its directory moved.
    if (!isUnderMovedDir(dirname(file.from), ctx.movedDirs)) continue
    const known = namespaces.get(file.oldNamespace)
    if (known !== undefined && known !== file.newNamespace) conflicting.add(file.oldNamespace)
    namespaces.set(file.oldNamespace, file.newNamespace)
  }
  for (const name of conflicting) namespaces.delete(name)

  return { placed, placedByFrom: new Map(placed.map(file => [file.from, file])), refused, types, namespaces, owners }
}

const tables = new WeakMap<MoveContext, PhpMoveTable>()

function tableFor(ctx: MoveContext): PhpMoveTable {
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
 * The longest leading run of `segments` that names a moved class or function,
 * what it becomes, and the moved files it follows; a namespace moved whole
 * only when it is the whole name.
 */
function remap(
  segments: readonly string[],
  table: PhpMoveTable,
): { count: number; after: string[]; targets: readonly string[] } | null {
  for (let count = segments.length; count > 0; count--) {
    const key = segments.slice(0, count).join('\\')
    const type = table.types.get(key)
    if (type !== undefined) return { count, after: type.split('\\'), targets: table.owners.get(key) ?? [] }
    if (count === segments.length) {
      const namespace = table.namespaces.get(key)
      if (namespace !== undefined) return { count, after: namespace.split('\\'), targets: table.owners.get(key) ?? [] }
    }
  }
  return null
}

function withTargets(edit: ReferenceEdit, targets: readonly string[]): ReferenceEdit {
  return targets.length > 0 ? { ...edit, targets } : edit
}

/** A fully-qualified name as a string or a config value spells it, with either separator. */
function fullyQualifiedEdit(
  file: CandidateFile,
  offset: number,
  token: string,
  separator: string,
  table: PhpMoveTable,
  kind: ReferenceKind,
): ReferenceEdit | null {
  const lead = token.startsWith(separator) ? separator.length : 0
  const segments = token.slice(lead).split(separator)
  const hit = remap(segments, table)
  if (!hit) return null
  return withTargets(
    {
      file: file.absPath,
      offset: offset + lead,
      before: segments.slice(0, hit.count).join(separator),
      after: hit.after.join(separator),
      kind,
    },
    hit.targets,
  )
}

function startsWith(segments: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length < segments.length && prefix.every((segment, i) => segments[i] === segment)
}

/**
 * A name in code or a docblock, resolved the way PHP does: a leading `\` is
 * fully qualified, a first segment that is an imported alias expands to it,
 * anything else is relative to the namespace in force. A moved file's relative
 * names are re-based on its new namespace even when what they name stayed.
 */
function codeNameEdit(
  file: CandidateFile,
  offset: number,
  token: string,
  parsed: ParsedSource,
  table: PhpMoveTable,
  kind: ReferenceKind,
): ReferenceEdit | null {
  const fullyQualified = token.startsWith('\\')
  const segments = (fullyQualified ? token.slice(1) : token).split('\\')
  const first = segments[0]!.toLowerCase()
  if (!fullyQualified && first === 'namespace') return null
  const edit = (after: string, targets: readonly string[] = []): ReferenceEdit | null =>
    after === token ? null : withTargets({ file: file.absPath, offset, before: token, after, kind }, targets)

  const namespace = namespaceAt(parsed, offset)
  const alias = fullyQualified ? undefined : parsed.aliases.get(first)
  if (fullyQualified || (alias === undefined && namespace === null)) {
    const hit = remap(segments, table)
    if (hit) return edit(`${fullyQualified ? '\\' : ''}${[...hit.after, ...segments.slice(hit.count)].join('\\')}`, hit.targets)
    return null
  }
  if (alias !== undefined) {
    const target = alias.split('\\')
    // The `use` line is rewritten itself, and the alias follows it.
    if (remap(target, table)) return null
    const resolved = [...target, ...segments.slice(1)]
    const hit = remap(resolved, table)
    return hit ? edit(`\\${[...hit.after, ...resolved.slice(hit.count)].join('\\')}`, hit.targets) : null
  }

  const resolved = [...namespace!.split('\\'), ...segments]
  const hit = remap(resolved, table)
  // A docblock often spells a fully-qualified name without its leading `\`.
  if (!hit && kind === 'mention') {
    const literal = remap(segments, table)
    if (literal) return edit([...literal.after, ...segments.slice(literal.count)].join('\\'), literal.targets)
  }
  const self = table.placedByFrom.get(file.absPath)
  if (!hit && !self) return null
  const target = hit ? [...hit.after, ...resolved.slice(hit.count)] : resolved
  const home = (self?.newNamespace ?? namespace!).split('\\')
  return edit(startsWith(target, home) ? target.slice(home.length).join('\\') : `\\${target.join('\\')}`, hit?.targets ?? [])
}

/** A `use` list, item by item: each is fully qualified. */
function useItemEdits(file: CandidateFile, use: UseStatement, table: PhpMoveTable): ReferenceEdit[] {
  const edits: ReferenceEdit[] = []
  for (const item of use.items) {
    const segments = item.name.split('\\')
    const hit = remap(segments, table)
    if (!hit) continue
    let after = hit.after.join('\\')
    // An imported namespace is used by its last segment; keep that name when it changes.
    if (hit.count === segments.length && item.alias === null && use.kind === 'class' && hit.after.at(-1) !== segments.at(-1)) {
      after += ` as ${segments.at(-1)}`
    }
    edits.push(
      withTargets({ file: file.absPath, offset: item.nameOffset, before: segments.slice(0, hit.count).join('\\'), after, kind: 'import' }, hit.targets),
    )
  }
  return edits
}

/**
 * A grouped `use` naming a moved class: a new prefix when every entry moved
 * the same way, else the moved entries leave the group for `use` lines of
 * their own.
 */
function groupUseEdit(file: CandidateFile, use: UseStatement, table: PhpMoveTable): ReferenceEdit | null {
  const group = use.group
  if (!group) return null
  const entries = group.entries.map(entry => {
    const full = [...group.prefix.split('\\'), ...entry.name.split('\\')]
    const hit = remap(full, table)
    return { ...entry, full, target: hit ? [...hit.after, ...full.slice(hit.count)] : null, owners: hit?.targets ?? [] }
  })
  if (entries.every(entry => entry.target === null)) return null
  const owners = [...new Set(entries.flatMap(entry => entry.owners))]

  const relativeLength = (entry: (typeof entries)[number]): number => entry.name.split('\\').length
  const prefixes = new Set(
    entries.map(entry => {
      const target = entry.target ?? entry.full
      const tail = target.slice(target.length - relativeLength(entry)).join('\\')
      return tail === entry.name ? target.slice(0, target.length - relativeLength(entry)).join('\\') : null
    }),
  )
  const uniform = prefixes.size === 1 ? [...prefixes][0] : null
  if (uniform) {
    return withTargets({ file: file.absPath, offset: group.prefixOffset, before: group.prefix, after: uniform, kind: 'import' }, owners)
  }

  const keyword = use.kind === 'class' ? '' : `${use.kind} `
  const entryText = (entry: GroupEntry, name: string): string =>
    `${entry.keyword ? `${entry.keyword} ` : ''}${name}${entry.alias ? ` as ${entry.alias}` : ''}`
  const lines: string[] = []
  const staying = entries.filter(entry => entry.target === null)
  if (staying.length > 0) {
    const slash = group.leadingSlash ? '\\' : ''
    lines.push(`use ${keyword}${slash}${group.prefix}\\{${staying.map(entry => entryText(entry, entry.name)).join(', ')}};`)
  }
  for (const entry of entries) {
    if (entry.target !== null) lines.push(`use ${keyword}${entryText(entry, entry.target.join('\\'))};`)
  }
  return withTargets(
    {
      file: file.absPath,
      offset: use.useOffset,
      before: file.source.slice(use.useOffset, use.useEnd),
      after: lines.join(`\n${use.indent}`),
      kind: 'import',
    },
    owners,
  )
}

/** The `use` lines a file needs once moved classes leave the namespace it reached them through, each with its moved file. */
function neededUses(file: CandidateFile, parsed: ParsedSource, ctx: MoveContext, table: PhpMoveTable): Map<string, string | null> {
  const needed = new Map<string, string | null>()
  if (parsed.namespaces.length !== 1) return needed
  const ownNamespace = parsed.namespaces[0]!.name
  const self = table.placedByFrom.get(file.absPath)
  const namespaceAfter = self?.newNamespace ?? ownNamespace
  const declared = new Set(
    scanSymbols(file.source, 'php')
      .filter(entry => entry.depth === 0)
      .map(entry => entry.name.toLowerCase()),
  )
  const visible = (name: string): boolean => parsed.aliases.has(name.toLowerCase()) || declared.has(name.toLowerCase())

  // The file shared the old namespace with a moved class and used it bare.
  for (const owner of table.placed) {
    if (owner.from === file.absPath || owner.oldNamespace !== ownNamespace || owner.newNamespace === namespaceAfter) continue
    for (const name of owner.classes) {
      if (!visible(name) && firstUse(parsed, name) >= 0) needed.set(`${owner.newNamespace}\\${name}`, owner.from)
    }
  }

  // The moved file used its old siblings bare.
  if (!self) return needed
  const oldDir = dirname(self.from)
  const seen = new Set<string>()
  for (const m of parsed.masked.matchAll(CLASS_USE_RE)) {
    const name = m[0]
    if (seen.has(name) || inRanges(parsed.statements, m.index)) continue
    seen.add(name)
    if (visible(name) || self.names.includes(name)) continue
    const sibling = join(oldDir, `${name}.php`)
    if (!ctx.fileExists(sibling)) continue
    const movedSibling = table.placedByFrom.get(sibling)
    if (movedSibling) {
      if (movedSibling.newNamespace !== self.newNamespace && movedSibling.classes.includes(name)) {
        needed.set(`${movedSibling.newNamespace}\\${name}`, movedSibling.from)
      }
      continue
    }
    // Moved but refused: where it lands has no namespace to import from.
    if (ctx.destinationOf.has(sibling)) continue
    const siblingSource = ctx.readConfig(sibling)
    if (
      siblingSource !== null &&
      !scanSymbols(siblingSource, 'php').some(entry => entry.depth === 0 && entry.name === name && CLASS_KINDS.has(entry.kind))
    ) {
      continue
    }
    needed.set(`${self.oldNamespace}\\${name}`, null)
  }
  return needed
}

/** One insertion of `use` lines at a line start: after the last import, else after the namespace clause. */
function useInsertion(file: CandidateFile, parsed: ParsedSource, names: readonly string[], targets: readonly string[]): ReferenceEdit {
  const anchor = parsed.uses.filter(use => use.topLevel).at(-1)
  const lineEnd = anchor?.end ?? parsed.namespaces[0]!.end
  const lines = names.map(name => `use ${name};`)
  const edit = (offset: number, after: string): ReferenceEdit =>
    withTargets({ file: file.absPath, offset, before: '', after, kind: 'import' }, targets)
  const blankLine = anchor ? '' : '\n'
  if (lineEnd >= file.source.length) return edit(file.source.length, `\n${blankLine}${lines.join('\n')}`)
  return edit(lineEnd + 1, `${blankLine}${lines.map(line => `${line}\n`).join('')}`)
}

function byOffsetInsertionsFirst(a: ReferenceEdit, b: ReferenceEdit): number {
  return a.offset - b.offset || a.before.length - b.before.length
}

function kindAt(regions: Uint8Array, offset: number): ReferenceKind {
  return regions[offset] === COMMENT ? 'mention' : 'import'
}

export function sourceReferences(file: CandidateFile, ctx: MoveContext, table: PhpMoveTable): FileReferences {
  const parsed = parseSource(file.source)
  const edits: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  const refusal = table.refused.get(file.absPath)
  if (refusal) skipped.push({ file: file.absPath, ...refusal })
  const push = (edit: ReferenceEdit | null): void => {
    if (edit) edits.push(edit)
  }

  for (const use of parsed.uses) {
    if (!use.topLevel) continue
    edits.push(...useItemEdits(file, use, table))
    push(groupUseEdit(file, use, table))
  }
  for (const m of file.source.matchAll(NAME_RE)) {
    if (inRanges(parsed.statements, m.index)) continue
    push(
      parsed.regions[m.index] === STRING
        ? fullyQualifiedEdit(file, m.index, m[0], '\\', table, 'path')
        : codeNameEdit(file, m.index, m[0], parsed, table, kindAt(parsed.regions, m.index)),
    )
  }
  for (const m of file.source.matchAll(ESCAPED_NAME_RE)) {
    if (parsed.regions[m.index] === STRING) push(fullyQualifiedEdit(file, m.index, m[0], '\\\\', table, 'path'))
  }

  const self = table.placedByFrom.get(file.absPath)
  const clause = parsed.namespaces[0]
  if (self && clause) {
    edits.push({ file: file.absPath, offset: clause.offset, before: clause.name, after: self.newNamespace, kind: 'declaration' })
  }
  const needed = neededUses(file, parsed, ctx, table)
  if (needed.size > 0) {
    const owners = [...new Set([...needed.values()].filter((owner): owner is string => owner !== null))]
    edits.push(useInsertion(file, parsed, [...needed.keys()].sort(), owners))
  }
  return { edits: edits.sort(byOffsetInsertionsFirst), skipped }
}

/** YAML and XML: a class name there is a value, always fully qualified. */
export function configReferences(file: CandidateFile, table: PhpMoveTable): FileReferences {
  const edits: ReferenceEdit[] = []
  for (const [re, separator] of [
    [NAME_RE, '\\'],
    [ESCAPED_NAME_RE, '\\\\'],
  ] as const) {
    for (const m of file.source.matchAll(re)) {
      const edit = fullyQualifiedEdit(file, m.index, m[0], separator, table, 'mention')
      if (edit) edits.push(edit)
    }
  }
  return { edits: edits.sort(byOffsetInsertionsFirst), skipped: [] }
}

export const phpAdapter: NameAdapter = {
  id: 'php',

  appliesTo(file) {
    return file.lang === 'php' || (file.lang !== null && CLASS_NAMING_LANGS.has(file.lang))
  },

  searchTerms(ctx) {
    const table = tableFor(ctx)
    const terms = new Set<string>()
    for (const file of table.placed) for (const name of file.names) terms.add(name)
    // A namespace moved whole can be named with no class after it: `'App\Http\Controllers'`.
    for (const namespace of table.namespaces.keys()) {
      terms.add(namespace)
      terms.add(namespace.split('\\').join('\\\\'))
    }
    return [...terms]
  },

  references(file, ctx) {
    const table = tableFor(ctx)
    if (table.placed.length === 0 && table.refused.size === 0) return { edits: [], skipped: [] }
    return file.lang === 'php' ? sourceReferences(file, ctx, table) : configReferences(file, table)
  },
}
