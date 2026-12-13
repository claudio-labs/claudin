// PHP's half of a declaration move. Only functions move — a class, interface,
// trait or enum is its own PSR-4 file, and blocks.ts refuses it — so this is
// about namespaced functions leaving one file for another:
//
//   - the destination gets the `use` lines the moved code needs: the source's
//     own, plus — when the namespace changes — `use function`/`use const`/`use`
//     for what it reached bare in its old namespace, and its namespace-relative
//     names (`Sub\f()`) made fully qualified;
//   - the source drops the `use` lines only the moved code needed, and imports
//     back the moved functions it still calls;
//   - every file naming `Old\Ns\f` (`use function`, `\Old\Ns\f()`, a callable
//     string, a service file) is rewritten by the PHP file-move adapter
//     (names/php.ts) run with a table of the moved functions only, and a file
//     of the old namespace that called `f()` bare gets `use function New\Ns\f;`.
//
// A new destination's namespace is the one composer.json's PSR-4 gives its
// directory (the source's, beside it). PSR-4 does not autoload functions, so
// the result always says how the destination gets loaded. `reexport` is refused:
// PHP has no re-export.

import { dirname, join, relative } from 'path'

import { escapeRegExp } from 'src/shared/text/stringUtils.js'
import { scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type { OutlineLang, SymbolKind } from 'src/tools/shared/codeOutline/types.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { applyEdits } from 'src/tools/RefactorTool/plan.js'
import { cutEdits, type DeclarationBlock } from 'src/tools/RefactorTool/declarations/blocks.js'
import type {
  DeclarationAdapter,
  DeclarationPlan,
  DeclarationPlanParams,
} from 'src/tools/RefactorTool/declarations/types.js'
import {
  composerFor,
  configReferences,
  namespaceOf,
  type ParsedSource,
  parseSource,
  type PhpMoveTable,
  type PlacedFile,
  sourceReferences,
  type UseStatement,
} from 'src/tools/RefactorTool/references/names/php.js'
import { applyLineEdits } from 'src/tools/RefactorTool/declarations/adapters/lineEdits.js'
import { virtualMove } from 'src/tools/RefactorTool/declarations/adapters/spelling.js'
import type { CandidateFile, ReferenceEdit, SkippedReference } from 'src/tools/RefactorTool/references/types.js'

/** Files that name functions by their fully-qualified name without being PHP: service definitions. */
const CONFIG_LANGS: ReadonlySet<OutlineLang> = new Set<OutlineLang>(['yaml', 'xml'])
const CLASS_KINDS: ReadonlySet<SymbolKind> = new Set<SymbolKind>(['class', 'interface', 'trait', 'enum'])
/** A bare word in code: not a variable, a member (`->x`, `::x`) or a segment after a `\`. */
const BARE_WORD_RE = /(?<![\w$\\])(?<!->)(?<!::)[A-Za-z_]\w*/g
/** A qualified name that does not start with `\`: relative to the namespace in force, or to an alias. */
const RELATIVE_NAME_RE = /(?<![\w\\$])(?<!->)(?<!::)[A-Za-z_]\w*(?:\\[A-Za-z_]\w*)+/g
const CONST_RE = /^const[ \t]+([A-Za-z_]\w*)[ \t]*=/gm
const STRICT_TYPES_RE = /^[ \t]*declare\s*\(\s*strict_types\s*=\s*1\s*\)\s*;/m
const OPEN_TAG_RE = /^<\?php\b/
const CLOSE_TAG_RE = /\n?\?>\s*$/
const UPPERCASE_START_RE = /^[A-Z]/
const SEGMENT_RE = /^[A-Za-z_]\w*$/
const AS_ALIAS_RE = /^\s+[aA][sS]\s+[A-Za-z_]\w*/
const TRAILING_NEWLINES_RE = /\n*$/
/** A `use` line this adapter wrote: its kind, name and alias. */
const USE_LINE_RE = /^use (?:(function|const) )?(.+?)(?: as (\w+))?;$/
const USE_KIND_ORDER = { class: 0, function: 1, const: 2 } as const

type FileEdit = { offset: number; before: string; after: string }

type UseKind = 'class' | 'function' | 'const'

/** One name a `use` statement imports, group entries expanded. */
type Imported = {
  kind: UseKind
  /** Fully qualified, without a leading `\`. */
  name: string
  alias: string | null
  /** The local name: the alias, or the last segment. */
  binding: string
  statement: UseStatement
  /** The item's place in a plain (non-group) statement, for removing it alone. */
  item: { offset: number; end: number } | null
}

function fail(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

function nextLineStart(text: string, offset: number): number {
  const eol = text.indexOf('\n', offset)
  return eol < 0 ? text.length : eol + 1
}

function lineStartOf(text: string, offset: number): number {
  return text.lastIndexOf('\n', offset - 1) + 1
}

function within(offset: number, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
  return ranges.some(range => offset >= range.start && offset < range.end)
}

/** Bare words of the masked text in [start, end) outside `skip`, as written. */
function bareWords(masked: string, start: number, end: number, skip: ReadonlyArray<{ start: number; end: number }>): Set<string> {
  const found = new Set<string>()
  for (const m of masked.slice(start, end).matchAll(BARE_WORD_RE)) {
    if (!within(start + m.index, skip)) found.add(m[0])
  }
  return found
}

/** PHP resolves function and class names case-insensitively; constants are exact. */
function uses(words: ReadonlySet<string>, kind: UseKind, name: string): boolean {
  if (kind === 'const') return words.has(name)
  const lower = name.toLowerCase()
  for (const word of words) if (word.toLowerCase() === lower) return true
  return false
}

function importedOf(parsed: ParsedSource): Imported[] {
  const imported: Imported[] = []
  for (const statement of parsed.uses) {
    if (!statement.topLevel) continue
    for (const item of statement.items) {
      const end = item.nameOffset + item.name.length
      const aliasLength = item.alias === null ? 0 : (AS_ALIAS_RE.exec(parsed.masked.slice(end))?.[0].length ?? 0)
      imported.push({
        kind: statement.kind,
        name: item.name,
        alias: item.alias,
        binding: item.alias ?? item.name.slice(item.name.lastIndexOf('\\') + 1),
        statement,
        item: { offset: item.nameOffset, end: end + aliasLength },
      })
    }
    for (const entry of statement.group?.entries ?? []) {
      const name = `${statement.group!.prefix}\\${entry.name}`
      imported.push({
        kind: (entry.keyword as UseKind | null) ?? statement.kind,
        name,
        alias: entry.alias,
        binding: entry.alias ?? name.slice(name.lastIndexOf('\\') + 1),
        statement,
        item: null,
      })
    }
  }
  return imported
}

function useLine(kind: UseKind, name: string, alias: string | null = null): string {
  return `use ${kind === 'class' ? '' : `${kind} `}${name}${alias ? ` as ${alias}` : ''};`
}

/** PSR-12's order: classes, then functions, then constants; alphabetical within each. */
function sortUses(lines: Iterable<{ kind: UseKind; line: string }>): string[] {
  const unique = new Map<string, { kind: UseKind; line: string }>()
  for (const entry of lines) unique.set(entry.line, entry)
  return [...unique.values()]
    .sort((a, b) => USE_KIND_ORDER[a.kind] - USE_KIND_ORDER[b.kind] || a.line.toLowerCase().localeCompare(b.line.toLowerCase()))
    .map(entry => entry.line)
}

/** Removes the `removed` imports: a whole statement's line when all of it goes, else the items out of a plain list. */
function useRemovals(text: string, imported: readonly Imported[], removed: ReadonlySet<Imported>): FileEdit[] {
  const edits: FileEdit[] = []
  const byStatement = new Map<UseStatement, Imported[]>()
  for (const entry of imported) byStatement.set(entry.statement, [...(byStatement.get(entry.statement) ?? []), entry])
  for (const [statement, entries] of byStatement) {
    const gone = entries.filter(entry => removed.has(entry))
    if (gone.length === 0) continue
    if (gone.length === entries.length) {
      const start = lineStartOf(text, statement.start)
      edits.push({ offset: start, before: text.slice(start, nextLineStart(text, statement.end)), after: '' })
      continue
    }
    // A group keeps what it has: an unused import costs nothing at run time.
    if (statement.group) continue
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!
      if (!removed.has(entry) || !entry.item) continue
      const next = entries.slice(i + 1).find(other => !removed.has(other))
      const previous = entries.slice(0, i).reverse().find(other => !removed.has(other))
      const [from, to] = next?.item ? [entry.item.offset, next.item.offset] : [previous!.item!.end, entry.item.end]
      edits.push({ offset: from, before: text.slice(from, to), after: '' })
    }
  }
  return edits
}

/** The insertion of `lines` where a file's imports go: after its last `use`, else its namespace clause, else its opening tag. */
function useInsertion(text: string, parsed: ParsedSource, lines: readonly string[]): FileEdit {
  const block = lines.join('\n')
  const lastUse = parsed.uses.filter(use => use.topLevel).at(-1)
  if (lastUse) {
    const at = nextLineStart(text, lastUse.end)
    return { offset: at, before: '', after: text[at - 1] === '\n' ? `${block}\n` : `\n${block}\n` }
  }
  const strict = STRICT_TYPES_RE.exec(parsed.masked)
  const anchor = parsed.namespaces[0]?.end ?? (strict ? strict.index + strict[0].length : OPEN_TAG_RE.test(text) ? text.indexOf('\n') : -1)
  if (anchor < 0) return { offset: 0, before: '', after: `${block}\n\n` }
  const at = nextLineStart(text, anchor)
  return { offset: at, before: '', after: text[at - 1] === '\n' ? `\n${block}\n` : `\n\n${block}\n` }
}

function withUses(text: string, lines: readonly string[]): string {
  return lines.length === 0 ? text : applyEdits(text, [useInsertion(text, parseSource(text), lines)])
}

// ---------------------------------------------------------------------------
// The destination's namespace
// ---------------------------------------------------------------------------

function singleNamespace(parsed: ParsedSource, display: string): string | { error: string } {
  if (parsed.namespaces.length > 1) return fail(`${display} declares more than one namespace; split it first.`)
  if (parsed.namespaces[0]?.braced) return fail(`${display} uses a braced namespace block, which is not rewritten; edit it by hand.`)
  return parsed.namespaces[0]?.name ?? ''
}

/**
 * An existing destination's namespace is its clause; a new one beside the
 * source shares the source's, and elsewhere it is what composer.json's PSR-4
 * gives its directory. Global functions stay global.
 */
function destinationNamespace(p: DeclarationPlanParams, oldNamespace: string, dest: ParsedSource | null): string | { error: string } {
  const rel = (path: string): string => relative(p.root, path) || path
  if (dest) return singleNamespace(dest, rel(p.dest.absPath))
  const destDir = dirname(p.dest.absPath)
  if (destDir === dirname(p.source.absPath) || oldNamespace === '') return oldNamespace
  const composer = composerFor(destDir, virtualMove(p.root, p.source.absPath, p.dest.absPath, p), rel)
  if (composer && 'error' in composer) return fail(composer.error)
  const segments = composer ? namespaceOf(destDir, composer.roots) : null
  if (!segments || segments.length === 0) {
    return fail(`no PSR-4 root of composer.json holds ${rel(destDir)}, so ${rel(p.dest.absPath)} has no namespace to take. Create it with its namespace clause first.`)
  }
  if (!segments.every(segment => SEGMENT_RE.test(segment))) return fail(`${rel(destDir)} is not a valid namespace.`)
  return segments.join('\\')
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/** The classes of the old namespace the moved code may use bare: the source's own and `<Name>.php` beside it. */
function isOldNamespaceClass(p: DeclarationPlanParams, name: string, stayingClasses: ReadonlySet<string>): boolean {
  if (stayingClasses.has(name.toLowerCase())) return true
  const text = p.readConfig(join(dirname(p.source.absPath), `${name}.php`))
  return text !== null && scanSymbols(text, 'php').some(entry => entry.depth === 0 && entry.name === name && CLASS_KINDS.has(entry.kind))
}

/** Namespace-relative names in the moved code, made fully qualified for a code that changes namespace. */
function qualifiedBlocks(
  blocks: readonly DeclarationBlock[],
  masked: string,
  oldNamespace: string,
  aliases: ReadonlySet<string>,
): string {
  return blocks
    .map(block => {
      const edits: FileEdit[] = []
      for (const m of masked.slice(block.start, block.end).matchAll(RELATIVE_NAME_RE)) {
        const first = m[0].slice(0, m[0].indexOf('\\'))
        if (aliases.has(first.toLowerCase())) continue
        const rest = first.toLowerCase() === 'namespace' ? m[0].slice(first.length + 1) : m[0]
        edits.push({ offset: m.index, before: m[0], after: `\\${oldNamespace}\\${rest}` })
      }
      return applyEdits(block.text, edits).replace(TRAILING_NEWLINES_RE, '\n')
    })
    .join('\n')
}

function planPhp(p: DeclarationPlanParams): DeclarationPlan | { error: string } {
  if (p.reexport) {
    return fail('PHP has no re-export: a function is imported from the namespace it is declared in. Move without `reexport`, and the files that import it are rewritten.')
  }
  const rel = (path: string): string => relative(p.root, path) || path
  const sourceDisplay = rel(p.source.absPath)
  const destDisplay = rel(p.dest.absPath)
  const source = parseSource(p.source.text)
  const oldNamespace = singleNamespace(source, sourceDisplay)
  if (typeof oldNamespace !== 'string') return oldNamespace
  const destParsed = p.dest.text !== null && p.dest.text.trim() !== '' ? parseSource(p.dest.text) : null
  const newNamespace = destinationNamespace(p, oldNamespace, destParsed)
  if (typeof newNamespace !== 'string') return newNamespace
  if ((oldNamespace === '') !== (newNamespace === '')) {
    const [from, to] = oldNamespace ? [oldNamespace, 'the global namespace'] : ['the global namespace', newNamespace]
    return fail(`the moved functions would go from ${from} to ${to}, and every unqualified call to them would change meaning; give ${oldNamespace ? destDisplay : sourceDisplay} a namespace first.`)
  }
  const sameNamespace = oldNamespace === newNamespace

  const blocks = [...p.blocks].sort((a, b) => a.start - b.start)
  const moved = new Set(p.moved)
  const masked = source.masked
  const imported = importedOf(source)
  const usedInMoved = new Set<string>()
  for (const block of blocks) for (const word of bareWords(masked, block.start, block.end, [])) usedInMoved.add(word)
  const usedInRest = bareWords(masked, 0, masked.length, [...blocks, ...source.statements])

  // The source's `use` lines the moved code needs go with it; those only it needed leave.
  const needed: Array<{ kind: UseKind; line: string }> = []
  const bound = new Set<string>()
  const removed = new Set<Imported>()
  for (const entry of imported) {
    if (!uses(usedInMoved, entry.kind, entry.binding)) continue
    bound.add(entry.binding.toLowerCase())
    if (!uses(usedInRest, entry.kind, entry.binding)) removed.add(entry)
    const home = entry.name.slice(0, Math.max(0, entry.name.lastIndexOf('\\')))
    if (entry.alias === null && home === newNamespace && entry.kind !== 'class') continue
    needed.push({ kind: entry.kind, line: useLine(entry.kind, entry.name, entry.alias) })
  }

  let blockText = blocks.map(block => block.text.replace(TRAILING_NEWLINES_RE, '\n')).join('\n')
  const backImports: string[] = []
  if (!sameNamespace) {
    // What the moved code reached bare in its old namespace now needs a `use`.
    const staying = p.topLevel.filter(entry => entry.depth === 0 && !moved.has(entry.name))
    for (const entry of staying) {
      if (entry.kind === 'function' && uses(usedInMoved, 'function', entry.name) && !bound.has(entry.name.toLowerCase())) {
        needed.push({ kind: 'function', line: useLine('function', `${oldNamespace}\\${entry.name}`) })
      }
    }
    for (const m of masked.matchAll(CONST_RE)) {
      const name = m[1]!
      if (!within(m.index, blocks) && usedInMoved.has(name) && !bound.has(name.toLowerCase())) {
        needed.push({ kind: 'const', line: useLine('const', `${oldNamespace}\\${name}`) })
      }
    }
    const stayingClasses = new Set(staying.filter(entry => CLASS_KINDS.has(entry.kind)).map(entry => entry.name.toLowerCase()))
    for (const word of usedInMoved) {
      if (!UPPERCASE_START_RE.test(word) || bound.has(word.toLowerCase()) || !isOldNamespaceClass(p, word, stayingClasses)) continue
      needed.push({ kind: 'class', line: useLine('class', `${oldNamespace}\\${word}`) })
    }
    blockText = qualifiedBlocks(blocks, masked, oldNamespace, new Set(imported.filter(entry => entry.kind === 'class').map(entry => entry.binding.toLowerCase())))
    for (const name of p.moved) if (uses(usedInRest, 'function', name)) backImports.push(useLine('function', `${newNamespace}\\${name}`))
  }

  const sourceText = withUses(applyLineEdits(p.source.text, [...cutEdits(p.source.text, blocks), ...useRemovals(p.source.text, imported, removed)]), backImports)
  const destination = destinationText(p, destParsed, newNamespace, oldNamespace, sortUses(needed), blockText, moved)
  const { importerEdits, skipped } = sameNamespace
    ? { importerEdits: [], skipped: [] }
    : importerReferences(p, oldNamespace, newNamespace)
  return { source: sourceText, destination, importerEdits, skipped, warnings: [autoloadWarning(p, sourceDisplay, destDisplay)] }
}

function destinationText(
  p: DeclarationPlanParams,
  dest: ParsedSource | null,
  newNamespace: string,
  oldNamespace: string,
  useLines: readonly string[],
  blockText: string,
  moved: ReadonlySet<string>,
): string {
  if (dest === null || p.dest.text === null) {
    const strict = STRICT_TYPES_RE.exec(p.source.text)
    return [
      '<?php',
      strict ? strict[0].trim() : '',
      newNamespace ? `namespace ${newNamespace};` : '',
      useLines.join('\n'),
      blockText.replace(TRAILING_NEWLINES_RE, ''),
    ]
      .filter(Boolean)
      .join('\n\n')
      .concat('\n')
  }
  const text = p.dest.text
  const imported = importedOf(dest)
  // Its own imports of the moved functions would now clash with their declarations.
  const local = new Set(imported.filter(entry => entry.kind === 'function' && moved.has(entry.binding) && entry.name === `${oldNamespace}\\${entry.binding}`))
  const has = new Set(imported.filter(entry => !local.has(entry)).map(entry => `${entry.kind} ${entry.binding.toLowerCase()}`))
  const missing = useLines.filter(line => {
    const m = USE_LINE_RE.exec(line)
    const kind = m?.[1] ?? 'class'
    const binding = m?.[3] ?? m?.[2]?.slice(m[2].lastIndexOf('\\') + 1) ?? ''
    return !has.has(`${kind} ${binding.toLowerCase()}`)
  })
  const updated = withUses(applyLineEdits(text, useRemovals(text, imported, local)), missing)
  const close = CLOSE_TAG_RE.exec(updated)
  if (close) return `${updated.slice(0, close.index).replace(TRAILING_NEWLINES_RE, '\n')}\n${blockText}${updated.slice(close.index)}`
  return `${updated.replace(TRAILING_NEWLINES_RE, '\n')}\n${blockText}`
}

/** PSR-4 loads classes only: how the destination's functions get loaded is the user's to settle. */
function autoloadWarning(p: DeclarationPlanParams, sourceDisplay: string, destDisplay: string): string {
  for (let dir = dirname(p.source.absPath); ; dir = dirname(dir)) {
    const text = p.readConfig(join(dir, 'composer.json'))
    if (text !== null) {
      const composer = relative(p.root, join(dir, 'composer.json')) || 'composer.json'
      const read = autoloadFiles(text)
      if ('error' in read) {
        return `PSR-4 does not autoload functions, and ${composer} could not be read (${read.error}): make sure ${destDisplay} is loaded wherever ${sourceDisplay} was.`
      }
      const files = read.files.map(file => join(dir, file))
      if (files.includes(p.dest.absPath)) return `${destDisplay} is in composer.json "autoload.files" already; run composer dump-autoload if it was just added.`
      const listed = files.includes(p.source.absPath) ? `, next to ${sourceDisplay}` : ''
      return `PSR-4 does not autoload functions: add ${relative(dir, p.dest.absPath)} to "autoload.files" in ${composer}${listed}, then run composer dump-autoload.`
    }
    if (dir === p.root || dirname(dir) === dir) break
  }
  return `PSR-4 does not autoload functions: make sure ${destDisplay} is loaded (a require, or composer.json "autoload.files") wherever ${sourceDisplay} was.`
}

function autoloadFiles(text: string): { files: string[] } | { error: string } {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch (e) {
    // Not swallowed: the reason reaches the model in the warning.
    return { error: e instanceof Error ? e.message : String(e) }
  }
  const files: string[] = []
  if (typeof json !== 'object' || json === null) return { files }
  for (const section of ['autoload', 'autoload-dev']) {
    const autoload = (json as Record<string, unknown>)[section]
    const list = typeof autoload === 'object' && autoload !== null ? (autoload as Record<string, unknown>).files : undefined
    if (Array.isArray(list)) for (const file of list) if (typeof file === 'string') files.push(file)
  }
  return { files }
}

// ---------------------------------------------------------------------------
// Importers
// ---------------------------------------------------------------------------

function tableOf(p: DeclarationPlanParams, oldNamespace: string, newNamespace: string): PhpMoveTable {
  const placed: PlacedFile = {
    from: p.source.absPath,
    to: p.dest.absPath,
    oldNamespace,
    newNamespace,
    names: p.moved,
    classes: [],
  }
  return {
    placed: [placed],
    placedByFrom: new Map([[placed.from, placed]]),
    refused: new Map(),
    types: new Map(p.moved.map(name => [`${oldNamespace}\\${name}`, `${newNamespace}\\${name}`])),
    namespaces: new Map(),
    // A declaration move moves no file: nothing for `reexport` on a file move to follow.
    owners: new Map(),
  }
}

/** Whether code calls `name` bare — not a method, a static call, a declaration or a qualified name. */
function callsBare(parsed: ParsedSource, name: string): boolean {
  const call = new RegExp(`(?<![\\w$\\\\])(?<!->)(?<!::)(?<!function\\s+)${escapeRegExp(name)}\\s*\\(`, 'gi')
  for (const m of parsed.masked.matchAll(call)) if (!within(m.index, parsed.statements)) return true
  return false
}

/**
 * A file of the old namespace called the moved function bare: PHP looked in
 * its namespace, found it, and now would fall back to a global one. It gets
 * `use function New\Ns\f;`, unless it declares or imports its own `f`.
 */
function bareCallerImports(file: CandidateFile, parsed: ParsedSource, oldNamespace: string, newNamespace: string, moved: readonly string[]): string[] {
  if (parsed.namespaces.length !== 1 || parsed.namespaces[0]!.name !== oldNamespace) return []
  const declared = new Set(scanSymbols(file.source, 'php').filter(entry => entry.depth === 0).map(entry => entry.name.toLowerCase()))
  const imported = new Set(importedOf(parsed).filter(entry => entry.kind === 'function').map(entry => entry.binding.toLowerCase()))
  return moved
    .filter(name => !declared.has(name.toLowerCase()) && !imported.has(name.toLowerCase()) && callsBare(parsed, name))
    .map(name => useLine('function', `${newNamespace}\\${name}`))
}

function importerReferences(
  p: DeclarationPlanParams,
  oldNamespace: string,
  newNamespace: string,
): { importerEdits: ReferenceEdit[]; skipped: SkippedReference[] } {
  const importerEdits: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  const table = tableOf(p, oldNamespace, newNamespace)
  const ctx = virtualMove(p.root, p.source.absPath, p.dest.absPath, p)
  for (const file of p.candidates) {
    if (file.lang === 'php') {
      const refs = sourceReferences(file, ctx, table)
      importerEdits.push(...refs.edits)
      skipped.push(...refs.skipped)
      const parsed = parseSource(file.source)
      const lines = bareCallerImports(file, parsed, oldNamespace, newNamespace, p.moved)
      if (lines.length > 0) importerEdits.push({ file: file.absPath, ...useInsertion(file.source, parsed, lines), kind: 'import' })
      continue
    }
    if (file.lang !== null && CONFIG_LANGS.has(file.lang)) importerEdits.push(...configReferences(file, table).edits)
  }
  return { importerEdits, skipped }
}

export const phpDeclarationAdapter: DeclarationAdapter = {
  id: 'php',
  appliesTo: lang => lang === 'php',
  plan: planPhp,
}
