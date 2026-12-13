// Python's half of a declaration move: what the three sides need once `def`s
// and `class`es leave one module for another.
//
//   - the destination imports what the moved code uses: the source's own
//     imports (a relative one re-based on where the code lands, an absolute one
//     as it was), and the names that stay behind, from the source module;
//   - the source drops the imports only the moved code used, and imports back
//     the moved names it still uses (or re-exports them all, with `reexport`);
//   - every other module that imported a moved name from the source is pointed
//     at the destination: `from src import a, b` re-pointed or split,
//     `import pkg.src` + `pkg.src.a` re-pointed attribute by attribute, and a
//     `mock.patch("pkg.src.a")` string the same way.
//
// Modules are resolved with the file-move adapter's own rules
// (names/python.ts), and an existing statement is re-spelled by asking that
// adapter how it would read if the source moved to the destination
// (symbols/spelling.ts), so absolute stays absolute and relative stays relative.
// Statements are read off the string/comment mask: a docstring never imports.

import { basename, dirname, join, relative } from 'path'

import { maskSourceForLang, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import type { SymbolEntry } from 'src/tools/shared/codeOutline/types.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'
import { applyEdits } from 'src/tools/RefactorTool/plan.js'
import type { DeclarationBlock } from 'src/tools/RefactorTool/declarations/blocks.js'
import type {
  DeclarationAdapter,
  DeclarationPlan,
  DeclarationPlanParams,
} from 'src/tools/RefactorTool/declarations/types.js'
import { DEFAULT_RESOLVERS } from 'src/tools/RefactorTool/references/registry.js'
import {
  dottedName,
  type FromStatement,
  type ImportedName,
  type ImportStatement,
  type MoveIndex,
  modulePathOf,
  moveIndex,
  packageRootOf,
  parseStatements,
  relativeName,
  rootsFor,
  type Statement,
  topLevelRoot,
} from 'src/tools/RefactorTool/references/names/python.js'
import { applyLineEdits, lineStartOf, nextLineStart } from 'src/tools/RefactorTool/declarations/adapters/lineEdits.js'
import { respell, virtualMove } from 'src/tools/RefactorTool/declarations/adapters/spelling.js'
import type { CandidateFile, ReferenceEdit, SkippedReference } from 'src/tools/RefactorTool/references/types.js'

const IDENTIFIER_RE = /[\p{L}_][\p{L}\p{N}_]*/gu
const DOTTED_RE = /^[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*$/u
/** `a.b.c` in code, not the tail of a longer attribute chain (`self.a.b`). */
const DOTTED_CHAIN_RE = /(?<![\p{L}\p{N}_.])[\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)+/gu
/** What follows a module name in a string: `.attr` (mock targets) or `:attr` (entry points). */
const NEXT_SEGMENT_RE = /^[.:]([\p{L}_][\p{L}\p{N}_]*)/u
const AS_ALIAS_RE = /^\s*as\s+[\p{L}_][\p{L}\p{N}_]*/u
/** A module-level assignment: `LIMIT = 3`, `LIMIT: int = 3` — not `==`. */
const ASSIGNED_RE = /^([\p{L}_][\p{L}\p{N}_]*)[ \t]*(?::[^=\n]+)?=(?!=)/gmu
const ALL_RE = /^__all__[ \t]*(?::[^=\n]*)?\+?=[ \t]*[[(]([^\])]*)[\])]/gm
const QUOTED_NAME_RE = /['"]([\p{L}_][\p{L}\p{N}_]*)['"]/gu
const BLANK_RE = /^[ \t]*$/
const LEADING_SPACE_RE = /^[ \t]*/
const DEFINITION_RE = /^[ \t]*(?:@|def\b|async[ \t]+def\b|class\b)/
const TRAILING_NEWLINES_RE = /\n*$/
const LEADING_NEWLINES_RE = /^\n+/
const LINE_FEED_END_RE = /\n$/
/** Past this, a from-import is wrapped in parentheses, one name a line (black's width). */
const MAX_LINE = 88

type FileEdit = { offset: number; before: string; after: string }

type Item = ImportedName & { end: number }

/** An import the destination needs: `import a.b [as c]`, `from m import x [as y]`, or a `__future__` line. */
type NeededImport =
  | { kind: 'import'; name: string; alias: string | null }
  | { kind: 'from'; module: string; items: Array<{ name: string; alias: string | null }> }
  | { kind: 'future'; text: string }

function fail(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

function isTopLevel(text: string, statement: Statement): boolean {
  return lineStartOf(text, statement.start) === statement.start
}

function within(offset: number, ranges: ReadonlyArray<{ start: number; end: number }>): boolean {
  return ranges.some(range => offset >= range.start && offset < range.end)
}

/** Identifiers of the masked text in [start, end), outside `skip`; an attribute (`x.name`) is not one. */
function identifiersIn(
  masked: string,
  start: number,
  end: number,
  skip: ReadonlyArray<{ start: number; end: number }>,
  into: Set<string>,
): void {
  const slice = masked.slice(start, end)
  for (const m of slice.matchAll(IDENTIFIER_RE)) {
    const at = start + m.index
    if (masked[at - 1] === '.' || within(at, skip)) continue
    into.add(m[0])
  }
}

function isFuture(statement: Statement): boolean {
  return statement.kind === 'from' && statement.level === 0 && statement.module === '__future__'
}

function itemsOf(statement: Statement): ImportedName[] {
  if (statement.kind === 'import') return statement.items
  return statement.names === '*' ? [] : statement.names
}

/** The local name an import binds: `import a.b` binds `a`, `as` binds the alias. */
function bindingOf(statement: Statement, item: ImportedName): string {
  if (item.alias !== null) return item.alias
  return statement.kind === 'import' ? item.name.split('.')[0]! : item.name
}

function withEnd(masked: string, item: ImportedName): Item {
  let end = item.offset + item.name.length
  if (item.alias !== null) end += AS_ALIAS_RE.exec(masked.slice(end))?.[0].length ?? 0
  return { ...item, end }
}

function renderItem(item: { name: string; alias: string | null }): string {
  return item.alias === null ? item.name : `${item.name} as ${item.alias}`
}

function renderFrom(module: string, items: ReadonlyArray<{ name: string; alias: string | null }>, indent = ''): string {
  const flat = `${indent}from ${module} import ${items.map(renderItem).join(', ')}`
  if (flat.length <= MAX_LINE || items.length < 2) return flat
  return `${indent}from ${module} import (\n${items.map(item => `${indent}    ${renderItem(item)},\n`).join('')}${indent})`
}

function renderNeeded(needed: NeededImport): string {
  if (needed.kind === 'future') return needed.text
  if (needed.kind === 'import') return `import ${renderItem(needed)}`
  return renderFrom(needed.module, needed.items)
}

/**
 * The statement's text with `removed` taken out, commas and line breaks with
 * them: a run that ends the list takes the comma before it, any other run the
 * comma after it. Never called with every item removed.
 */
function withoutItems(source: string, masked: string, statement: Statement, removed: ReadonlySet<ImportedName>): string {
  const items = itemsOf(statement).map(item => ({ item, ...withEnd(masked, item) }))
  const spans: Array<[number, number]> = []
  for (let i = 0; i < items.length; ) {
    if (!removed.has(items[i]!.item)) {
      i++
      continue
    }
    let j = i
    while (j + 1 < items.length && removed.has(items[j + 1]!.item)) j++
    if (j + 1 < items.length) spans.push([items[i]!.offset, items[j + 1]!.offset])
    else spans.push([items[i - 1]!.end, items[j]!.end])
    i = j + 1
  }
  let text = ''
  let cursor = statement.start
  for (const [from, to] of spans) {
    text += source.slice(cursor, from)
    cursor = to
  }
  return text + source.slice(cursor, statement.end)
}

/** An import statement losing `removed`: its whole line when nothing is left, else the statement without them. */
function removalEdit(source: string, masked: string, statement: Statement, removed: ReadonlySet<ImportedName>): FileEdit {
  if (removed.size < itemsOf(statement).length) {
    return { offset: statement.start, before: source.slice(statement.start, statement.end), after: withoutItems(source, masked, statement, removed) }
  }
  const start = lineStartOf(source, statement.start)
  const end = nextLineStart(source, statement.end)
  return { offset: start, before: source.slice(start, end), after: '' }
}

/**
 * The cut, Python-style: a block takes the blank lines after it, so the two
 * PEP 8 blank lines between the declarations around it stay two; at the end of
 * the file it takes the ones before it instead.
 */
function cutEdits(source: string, blocks: readonly DeclarationBlock[]): FileEdit[] {
  const edits: FileEdit[] = []
  let floor = 0
  for (const block of [...blocks].sort((a, b) => a.start - b.start)) {
    let start = Math.max(block.start, floor)
    let end = block.end
    while (end < source.length) {
      const next = nextLineStart(source, end)
      if (!BLANK_RE.test(source.slice(end, source[next - 1] === '\n' ? next - 1 : next))) break
      end = next
    }
    if (end >= source.length) {
      while (start > floor && start > 0) {
        const previous = lineStartOf(source, start - 1)
        if (!BLANK_RE.test(source.slice(previous, start - 1))) break
        start = previous
      }
    }
    edits.push({ offset: start, before: source.slice(start, end), after: '' })
    floor = end
  }
  return edits
}

/** `lines` inserted among the imports of `text`, read afresh: the statements as they are now. */
function withImports(text: string, lines: readonly string[]): string {
  if (lines.length === 0) return text
  const masked = maskSourceForLang(text, 'python') ?? text
  const top = parseStatements(masked).filter(statement => isTopLevel(text, statement))
  return applyEdits(text, [importInsertion(text, masked, top, firstDeclarationOffset(text, scanSymbols(text, 'python')), lines)])
}

function firstDeclarationOffset(source: string, entries: readonly SymbolEntry[]): number {
  let first = Number.POSITIVE_INFINITY
  const starts = [0]
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') starts.push(i + 1)
  for (const entry of entries) {
    if (entry.depth !== 0) continue
    first = Math.min(first, starts[(entry.docLine ?? entry.startLine) - 1] ?? source.length)
  }
  return first
}

/**
 * The insertion of `lines` among a file's imports: after the last top-level
 * import above its first declaration; without one, before its first line of
 * code (a docstring and comments stay above).
 */
function importInsertion(source: string, masked: string, top: readonly Statement[], firstDeclaration: number, lines: readonly string[]): FileEdit {
  const block = lines.join('\n')
  const above = top.filter(statement => statement.start < firstDeclaration)
  const last = above.at(-1)
  if (last) {
    const at = nextLineStart(source, last.end)
    // isort's sections: the `__future__` imports stand apart.
    const gap = isFuture(last) ? '\n' : ''
    return { offset: at, before: '', after: source[at - 1] === '\n' ? `${gap}${block}\n` : `\n${gap}${block}\n` }
  }
  for (let at = 0; at < source.length; at = nextLineStart(source, at)) {
    const line = masked.slice(at, nextLineStart(masked, at)).replace(LINE_FEED_END_RE, '')
    if (BLANK_RE.test(line)) continue
    return { offset: at, before: '', after: `${block}\n${DEFINITION_RE.test(line) ? '\n\n' : '\n'}` }
  }
  const lead = source === '' ? '' : source.endsWith('\n') ? (source.trim() ? '\n' : '') : '\n\n'
  return { offset: source.length, before: '', after: `${lead}${block}\n` }
}

function namesInAll(source: string): Set<string> {
  const names = new Set<string>()
  for (const m of source.matchAll(ALL_RE)) {
    for (const q of m[1]!.matchAll(QUOTED_NAME_RE)) names.add(q[1]!)
  }
  return names
}

// ---------------------------------------------------------------------------
// Module names
// ---------------------------------------------------------------------------

function absoluteModulePath(dotted: string, file: string, index: MoveIndex): string | null {
  const segments = dotted.split('.')
  const root = topLevelRoot(segments[0]!, rootsFor(file, index), index)
  return root === null ? null : join(root, ...segments)
}

/** The module or package a from-statement in `file` names, by its path without extension. */
function fromModulePath(statement: FromStatement, file: string, index: MoveIndex): string | null {
  if (statement.level === 0) return absoluteModulePath(statement.module, file, index)
  let base = dirname(file)
  for (let up = 1; up < statement.level; up++) base = dirname(base)
  return statement.module ? join(base, ...statement.module.split('.')) : base
}

/** How a new statement in `file` names `module`: relative when the file imports that way and can, else dotted. */
function nameFrom(file: string, module: string, relativeStyle: boolean, index: MoveIndex): string | null {
  const roots = rootsFor(file, index)
  if (relativeStyle) {
    const dir = dirname(file)
    const name = relativeName(dir, module, packageRootOf(dir, roots, index))
    if (name !== null) return name
  }
  return dottedName(module, roots)
}

function usesRelativeImports(statements: readonly Statement[]): boolean {
  return statements.some(statement => statement.kind === 'from' && statement.level > 0)
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

type Side = {
  source: string
  masked: string
  /** Top-level import statements, outside the moved blocks. */
  top: Statement[]
}

function sideOf(source: string, masked: string, exclude: ReadonlyArray<{ start: number; end: number }>): Side {
  const top = parseStatements(masked).filter(statement => isTopLevel(source, statement) && !within(statement.start, exclude))
  return { source, masked, top }
}

function planPython(p: DeclarationPlanParams): DeclarationPlan | { error: string } {
  const display = (path: string): string => relative(p.root, path) || path
  const sourceDisplay = display(p.source.absPath)
  const destDisplay = display(p.dest.absPath)
  const masked = maskSourceForLang(p.source.text, 'python')
  if (masked === null) return fail(`could not tell code from strings and comments in ${sourceDisplay}.`)

  const index = moveIndex(virtualMove(p.root, p.source.absPath, p.dest.absPath, p))
  const sourceModule = modulePathOf(p.source.absPath)
  const destModule = modulePathOf(p.dest.absPath)
  const moved = new Set(p.moved)
  const blocks = [...p.blocks].sort((a, b) => a.start - b.start)
  const warnings: string[] = []

  const allStatements = parseStatements(masked)
  const source = sideOf(p.source.text, masked, blocks)
  const outside = allStatements.filter(statement => !within(statement.start, blocks))
  const relativeStyle = usesRelativeImports(source.top)

  // What the moved code uses, and what the code that stays still uses.
  const usedInMoved = new Set<string>()
  for (const block of blocks) identifiersIn(masked, block.start, block.end, [], usedInMoved)
  const usedInRest = new Set<string>()
  identifiersIn(masked, 0, masked.length, [...blocks, ...outside], usedInRest)
  const exported = namesInAll(p.source.text)
  const stillUsed = (name: string): boolean => usedInRest.has(name) || exported.has(name)

  // --- the destination's imports -------------------------------------------------
  const ownSpelling = respell(
    { absPath: p.source.absPath, source: p.source.text, lang: 'python' },
    p.source.absPath,
    p.dest.absPath,
    p.root,
    DEFAULT_RESOLVERS,
    p,
  )
  const needed: NeededImport[] = []
  const copiedBindings = new Set<string>()
  const sourceImportsDest: string[] = []
  for (const statement of source.top) {
    if (statement.kind === 'from') {
      if (isFuture(statement)) {
        needed.push({ kind: 'future', text: p.source.text.slice(statement.start, statement.end) })
        continue
      }
      const target = fromModulePath(statement, p.source.absPath, index)
      if (target === destModule) {
        if (statement.names !== '*') sourceImportsDest.push(...statement.names.map(item => item.alias ?? item.name))
        continue
      }
      if (statement.names === '*') {
        warnings.push(
          `${sourceDisplay} has \`from ${statement.moduleText} import *\`; if the moved code uses a name from it, import that name in ${destDisplay}.`,
        )
        continue
      }
      const used = statement.names.filter(item => usedInMoved.has(bindingOf(statement, item)))
      if (used.length === 0) continue
      let module = statement.moduleText
      if (statement.level > 0) {
        const edit = ownSpelling.find(e => e.offset === statement.moduleOffset && e.before === statement.moduleText)
        const respelled = edit?.after.trim() ?? (target === null ? null : nameFrom(p.dest.absPath, target, true, index))
        if (respelled === null) {
          warnings.push(`${destDisplay} cannot name ${statement.moduleText} (imported by ${sourceDisplay}) as a module; import ${used.map(i => i.name).join(', ')} there by hand.`)
          continue
        }
        module = respelled
      }
      for (const item of used) copiedBindings.add(bindingOf(statement, item))
      needed.push({ kind: 'from', module, items: used.map(item => ({ name: item.name, alias: item.alias })) })
    } else {
      for (const item of statement.items) {
        if (!usedInMoved.has(bindingOf(statement, item))) continue
        copiedBindings.add(bindingOf(statement, item))
        needed.push({ kind: 'import', name: item.name, alias: item.alias })
      }
    }
  }
  // A binding made under a condition (`if TYPE_CHECKING:`, `try:`) is not copied: where it goes is a choice.
  for (const statement of outside) {
    if (source.top.includes(statement)) continue
    for (const item of itemsOf(statement)) {
      const name = bindingOf(statement, item)
      if (usedInMoved.has(name) && !copiedBindings.has(name)) {
        warnings.push(`the moved code uses ${name}, which ${sourceDisplay} imports inside a block; import it in ${destDisplay} by hand.`)
        copiedBindings.add(name)
      }
    }
  }

  // The names that stay and that the moved code uses come from the source module.
  const staying: string[] = []
  const seen = new Set<string>()
  const addStaying = (name: string): void => {
    if (seen.has(name) || moved.has(name) || copiedBindings.has(name) || !usedInMoved.has(name)) return
    seen.add(name)
    staying.push(name)
  }
  const restEntries = p.topLevel.filter(entry => entry.depth === 0 && !moved.has(entry.name))
  const assigned: Array<{ name: string; offset: number }> = []
  for (const m of masked.matchAll(ASSIGNED_RE)) {
    if (!within(m.index, blocks)) assigned.push({ name: m[1]!, offset: m.index })
  }
  const starts = [0]
  for (let i = 0; i < p.source.text.length; i++) if (p.source.text[i] === '\n') starts.push(i + 1)
  for (const { name } of [
    ...restEntries.map(entry => ({ name: entry.name, offset: starts[entry.startLine - 1] ?? 0 })),
    ...assigned,
  ].sort((a, b) => a.offset - b.offset)) {
    if (name !== '__all__') addStaying(name)
  }

  // --- the source ------------------------------------------------------------------
  const sourceEdits: FileEdit[] = cutEdits(p.source.text, blocks)
  for (const statement of source.top) {
    if (isFuture(statement)) continue
    const removed = new Set(
      itemsOf(statement).filter(item => {
        const name = bindingOf(statement, item)
        return usedInMoved.has(name) && !stillUsed(name)
      }),
    )
    if (removed.size > 0) sourceEdits.push(removalEdit(p.source.text, masked, statement, removed))
  }
  const backNames = p.reexport ? p.moved : p.moved.filter(stillUsed)
  const backLines: string[] = []
  if (backNames.length > 0) {
    const destName = nameFrom(p.source.absPath, destModule, relativeStyle, index)
    if (destName === null) {
      return fail(`${sourceDisplay} still uses ${backNames.join(', ')}, and ${destDisplay} cannot be named as a module from it.`)
    }
    backLines.push(`${renderFrom(destName, backNames.map(name => ({ name, alias: null })))}${p.reexport ? '  # re-exported' : ''}`)
  }
  let sourceText = withImports(applyLineEdits(p.source.text, sourceEdits), backLines)
  if (!p.source.text.startsWith('\n')) sourceText = sourceText.replace(LEADING_NEWLINES_RE, '')

  if (staying.length > 0) {
    const destRelative = p.dest.text !== null && p.dest.text.trim() !== '' ? relativeStyleOf(p.dest.text) ?? relativeStyle : relativeStyle
    const sourceName = nameFrom(p.dest.absPath, sourceModule, destRelative, index)
    if (sourceName === null) {
      return fail(`the moved code uses ${staying.join(', ')} from ${sourceDisplay}, which ${destDisplay} cannot name as a module.`)
    }
    needed.push({ kind: 'from', module: sourceName, items: staying.map(name => ({ name, alias: null })) })
    const destImported = [...backNames, ...sourceImportsDest]
    if (destImported.length > 0) {
      warnings.push(
        `circular import: ${destDisplay} imports ${staying.join(', ')} from ${sourceDisplay}, which imports ${[...new Set(destImported)].join(', ')} from ${destDisplay}; whichever is imported first fails. Move ${staying.join(', ')} too, or import inside the functions that use them.`,
      )
    }
  }

  // --- the destination -------------------------------------------------------------
  const blockText = blocks.map(block => block.text.replace(TRAILING_NEWLINES_RE, '\n')).join('\n\n')
  const destination = destinationText(p, blockText, needed, moved, sourceModule, index, warnings)
  if ('error' in destination) return destination

  // --- the importers ---------------------------------------------------------------
  const importerEdits: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  if (!p.reexport) {
    for (const file of p.candidates) {
      const refs = importerReferences(file, p, index, sourceModule, moved, destDisplay, sourceDisplay)
      importerEdits.push(...refs.edits)
      skipped.push(...refs.skipped)
    }
  }

  return {
    source: sourceText,
    destination: destination.text,
    importerEdits,
    skipped,
    warnings,
  }
}

function relativeStyleOf(text: string): boolean | null {
  const masked = maskSourceForLang(text, 'python')
  if (masked === null) return null
  const statements = parseStatements(masked).filter(statement => isTopLevel(text, statement))
  return statements.length === 0 ? null : usesRelativeImports(statements)
}

function destinationText(
  p: DeclarationPlanParams,
  blockText: string,
  needed: readonly NeededImport[],
  moved: ReadonlySet<string>,
  sourceModule: string,
  index: MoveIndex,
  warnings: string[],
): { text: string } | { error: string } {
  const destDisplay = relative(p.root, p.dest.absPath) || p.dest.absPath
  if (p.dest.text === null || p.dest.text.trim() === '') {
    const header = [needed.filter(item => item.kind === 'future'), needed.filter(item => item.kind !== 'future')]
      .map(section => section.map(renderNeeded).join('\n'))
      .filter(Boolean)
      .join('\n\n')
    return { text: header ? `${header}\n\n\n${blockText}` : blockText }
  }

  const text = p.dest.text
  const masked = maskSourceForLang(text, 'python')
  if (masked === null) return fail(`could not tell code from strings and comments in ${destDisplay}.`)
  const dest = sideOf(text, masked, [])
  const edits: FileEdit[] = []
  const bound = new Map<string, string>()
  for (const statement of dest.top) {
    // The destination's own imports of the moved names from the source: they are local now.
    if (statement.kind === 'from' && statement.names !== '*' && fromModulePath(statement, p.dest.absPath, index) === sourceModule) {
      const local = new Set(statement.names.filter(item => moved.has(item.name)))
      if (local.size > 0) edits.push(removalEdit(text, masked, statement, local))
      for (const item of statement.names) if (!local.has(item)) bound.set(bindingOf(statement, item), text.slice(statement.start, statement.end))
      continue
    }
    for (const item of itemsOf(statement)) bound.set(bindingOf(statement, item), text.slice(statement.start, statement.end))
  }

  const lines: string[] = []
  const alreadyBound = (binding: string, wanted: string): boolean => {
    const existing = bound.get(binding)
    if (existing === undefined) return false
    if (!existing.includes(wanted)) warnings.push(`${destDisplay} already binds ${binding} (\`${existing}\`); the moved code expects ${wanted}.`)
    return true
  }
  for (const item of needed) {
    if (item.kind === 'future') {
      if (!text.includes(item.text)) warnings.push(`the moved code comes from a module with \`${item.text}\`; ${destDisplay} has none.`)
      continue
    }
    if (item.kind === 'import') {
      if (!alreadyBound(item.alias ?? item.name.split('.')[0]!, item.name)) lines.push(renderNeeded(item))
      continue
    }
    const items = item.items.filter(entry => !alreadyBound(entry.alias ?? entry.name, entry.name))
    if (items.length > 0) lines.push(renderFrom(item.module, items))
  }
  let updated = withImports(applyLineEdits(text, edits), lines)
  if (!text.startsWith('\n')) updated = updated.replace(LEADING_NEWLINES_RE, '')
  return { text: `${updated.replace(TRAILING_NEWLINES_RE, '\n')}\n\n${blockText}` }
}

// ---------------------------------------------------------------------------
// Importers
// ---------------------------------------------------------------------------

function importerReferences(
  file: CandidateFile,
  p: DeclarationPlanParams,
  index: MoveIndex,
  sourceModule: string,
  moved: ReadonlySet<string>,
  destDisplay: string,
  sourceDisplay: string,
): { edits: ReferenceEdit[]; skipped: SkippedReference[] } {
  const edits: ReferenceEdit[] = []
  const skipped: SkippedReference[] = []
  const skip = (offset: number, text: string, reason: string): void => {
    skipped.push({ file: file.absPath, offset, text, reason })
  }
  let spelled: ReferenceEdit[] | null = null
  const respelled = (): ReferenceEdit[] => (spelled ??= respell(file, p.source.absPath, p.dest.absPath, p.root, DEFAULT_RESOLVERS, p))
  const isPyproject = basename(file.absPath) === 'pyproject.toml'
  if (file.lang !== 'python' && !isPyproject) return { edits, skipped }

  let statements: Statement[] = []
  let masked = file.source
  if (!isPyproject) {
    const read = maskSourceForLang(file.source, 'python')
    if (read === null) {
      skip(0, '', 'could not tell code from strings and comments in this file')
      return { edits, skipped }
    }
    masked = read
    statements = parseStatements(masked)
  }
  const usesMoved = new Set<string>()
  if (!isPyproject) identifiersIn(masked, 0, masked.length, statements, usesMoved)
  for (const name of usesMoved) if (!moved.has(name)) usesMoved.delete(name)

  for (const statement of statements) {
    if (statement.kind === 'from') {
      const target = fromModulePath(statement, file.absPath, index)
      if (target === null) continue
      if (target === sourceModule) {
        fromSourceEdits(statement, file, masked, moved, usesMoved, respelled, edits, skip, sourceDisplay, destDisplay)
        continue
      }
      if (statement.names === '*') continue
      // `from pkg import src`: the module bound whole, its attributes used later.
      for (const item of statement.names) {
        if (join(target, item.name) !== sourceModule) continue
        const binding = item.alias ?? item.name
        const uses = attributeUses(masked, statements, binding.split('.'), moved)
        if (uses.length > 0) {
          skip(statement.start, file.source.slice(statement.start, statement.end), `binds the module ${binding}, and ${uses.map(u => `${binding}.${u.name}`).join(', ')} moved to ${destDisplay}: import from there`)
        }
      }
      continue
    }
    for (const item of statement.items) {
      if (absoluteModulePath(item.name, file.absPath, index) !== sourceModule) continue
      importItemEdits(statement, item, file, masked, statements, moved, respelled, edits, skip, destDisplay)
    }
  }

  // Strings naming a moved name through the source module: mock targets, entry points.
  const needle = basename(sourceModule)
  if (file.source.includes(needle)) {
    for (const edit of respelled()) {
      if (edit.kind !== 'path' || !DOTTED_RE.test(edit.before) || within(edit.offset, statements)) continue
      const next = NEXT_SEGMENT_RE.exec(file.source.slice(edit.offset + edit.before.length))
      if (next && moved.has(next[1]!)) edits.push({ ...edit, file: file.absPath })
    }
  }
  return { edits, skipped }
}

function fromSourceEdits(
  statement: FromStatement,
  file: CandidateFile,
  masked: string,
  moved: ReadonlySet<string>,
  usesMoved: ReadonlySet<string>,
  respelled: () => ReferenceEdit[],
  edits: ReferenceEdit[],
  skip: (offset: number, text: string, reason: string) => void,
  sourceDisplay: string,
  destDisplay: string,
): void {
  const text = file.source.slice(statement.start, statement.end)
  if (statement.names === '*') {
    if (usesMoved.size > 0) {
      skip(statement.start, text, `a star import from ${sourceDisplay}, and ${[...usesMoved].join(', ')} moved to ${destDisplay}: import from there`)
    }
    return
  }
  const movedItems = statement.names.filter(item => moved.has(item.name))
  if (movedItems.length === 0) return
  const spelling = respelled().find(edit => edit.offset === statement.moduleOffset && edit.before === statement.moduleText)
  if (!spelling) {
    skip(statement.start, text, `${destDisplay} cannot be named as a module from this file`)
    return
  }
  if (movedItems.length === statement.names.length) {
    edits.push({ file: file.absPath, offset: spelling.offset, before: spelling.before, after: spelling.after, kind: 'import' })
    return
  }
  const lineStart = lineStartOf(file.source, statement.start)
  const lead = file.source.slice(lineStart, statement.start)
  const joiner = BLANK_RE.test(lead) ? `\n${lead}` : '; '
  const staying = withoutItems(file.source, masked, statement, new Set(movedItems))
  edits.push({
    file: file.absPath,
    offset: statement.start,
    before: text,
    after: `${staying}${joiner}${renderFrom(spelling.after.trim(), movedItems, BLANK_RE.test(lead) ? lead : '').trimStart()}`,
    kind: 'import',
  })
}

type AttributeUse = { offset: number; name: string }

/** `binding.attr` chains in code, by the attribute right after the binding's segments. */
function attributeUses(masked: string, statements: readonly Statement[], segments: readonly string[], moved: ReadonlySet<string>): AttributeUse[] {
  return allAttributeUses(masked, statements, segments).filter((use): use is AttributeUse => use.name !== null && moved.has(use.name))
}

function allAttributeUses(masked: string, statements: readonly Statement[], segments: readonly string[]): Array<{ offset: number; name: string | null }> {
  const uses: Array<{ offset: number; name: string | null }> = []
  for (const m of masked.matchAll(DOTTED_CHAIN_RE)) {
    if (within(m.index, statements)) continue
    const chain = m[0].split('.')
    if (chain.length < segments.length || !segments.every((segment, i) => chain[i] === segment)) continue
    uses.push({ offset: m.index, name: chain[segments.length] ?? null })
  }
  return uses
}

/**
 * `import pkg.src` (no alias): every `pkg.src.moved` in code is re-pointed, and
 * the import follows when nothing else of the module is used, else the
 * destination's import is added under it. An alias (`import pkg.src as s`)
 * would need a second alias, so those uses are listed instead.
 */
function importItemEdits(
  statement: ImportStatement,
  item: ImportedName,
  file: CandidateFile,
  masked: string,
  statements: readonly Statement[],
  moved: ReadonlySet<string>,
  respelled: () => ReferenceEdit[],
  edits: ReferenceEdit[],
  skip: (offset: number, text: string, reason: string) => void,
  destDisplay: string,
): void {
  const segments = (item.alias ?? item.name).split('.')
  const uses = allAttributeUses(masked, statements, segments)
  const movedUses = uses.filter((use): use is AttributeUse => use.name !== null && moved.has(use.name))
  if (movedUses.length === 0) return
  const text = file.source.slice(statement.start, statement.end)
  if (item.alias !== null) {
    skip(statement.start, text, `${movedUses.map(use => `${item.alias}.${use.name}`).join(', ')} moved to ${destDisplay}: import from there`)
    return
  }
  const spelling = respelled().find(edit => edit.offset === item.offset && edit.before === item.name)
  if (!spelling) {
    skip(statement.start, text, `${destDisplay} cannot be named as a module from this file`)
    return
  }
  for (const use of movedUses) {
    edits.push({ file: file.absPath, offset: use.offset, before: item.name, after: spelling.after, kind: 'import' })
  }
  if (movedUses.length === uses.length) {
    edits.push({ file: file.absPath, offset: spelling.offset, before: spelling.before, after: spelling.after, kind: 'import' })
    return
  }
  const indent = LEADING_SPACE_RE.exec(file.source.slice(lineStartOf(file.source, statement.start)))![0]
  const at = nextLineStart(file.source, statement.end)
  const lead = file.source[at - 1] === '\n' ? '' : '\n'
  edits.push({ file: file.absPath, offset: at, before: '', after: `${lead}${indent}import ${spelling.after}\n`, kind: 'import' })
}

export const pythonDeclarationAdapter: DeclarationAdapter = {
  id: 'python',
  appliesTo: lang => lang === 'python',
  plan: planPython,
}
