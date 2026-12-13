// Which lines a declaration move cuts: the outline's own symbol table
// (scanSymbols) gives each top-level declaration's range, doc comment and
// decorators included, so the block that moves is the one `Read(symbol=…)`
// shows. Everything that cannot move as one block is refused here with the
// call that would work instead.

import type { OutlineLang, SymbolEntry } from 'src/tools/shared/codeOutline/types.js'
import { maskSourceForLang, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import { REFACTOR_TOOL_NAME } from 'src/tools/RefactorTool/prompt.js'

/** Languages whose top-level declarations can move between files. */
export const CODE_LANGS: ReadonlySet<OutlineLang> = new Set<OutlineLang>([
  'typescript',
  'javascript',
  'python',
  'go',
  'java',
  'kotlin',
  'csharp',
  'rust',
  'c',
  'php',
  'swift',
  'scala',
  'bash',
  'dart',
  'groovy',
  'ruby',
  'lua',
])

/** One contiguous run of lines that moves, in the source's LF-normalized text. */
export type DeclarationBlock = {
  /** The names declared in this run (overloads and merged declarations share one). */
  names: string[]
  /** Offset of the first character of the first line. */
  start: number
  /** Offset just past the block's last newline (or the end of the file). */
  end: number
  text: string
  entries: SymbolEntry[]
}

export type ExtractedBlocks = {
  blocks: DeclarationBlock[]
  /** Every top-level symbol of the source, moved or not. */
  topLevel: SymbolEntry[]
}

const MAX_LISTED_NAMES = 20

function lineStarts(source: string): number[] {
  const starts = [0]
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') starts.push(i + 1)
  return starts
}

function fail(message: string): { error: string } {
  return { error: `${REFACTOR_TOOL_NAME}: ${message}` }
}

/** TS and JS: the outline gives them no doc line, so their decorators and doc stay behind unless read here. */
const LEADING_TRIVIA_LANGS: ReadonlySet<OutlineLang> = new Set<OutlineLang>(['typescript', 'javascript'])
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*)/
const DECORATOR_LINE_RE = /^\s*@[\w$.]/
const OPEN_PAREN_RE = /\(/g
const CLOSE_PAREN_RE = /\)/g
/** How far up a multi-line decorator call is looked for. */
const MAX_DECORATOR_LINES = 200
/** A rule turned off until its `eslint-enable`; the `-line` and `-next-line` forms cover one line, and are not this. */
const ESLINT_DISABLE_RE = /^\s*\/\*\s*eslint-disable(?![-\w])\s*([^*]*?)\s*\*\/\s*$/
const ESLINT_ENABLE_RE = /^\s*\/\*\s*eslint-enable(?![-\w])\s*([^*]*?)\s*\*\/\s*$/

function parenBalance(code: string): number {
  return (code.match(CLOSE_PAREN_RE)?.length ?? 0) - (code.match(OPEN_PAREN_RE)?.length ?? 0)
}

/**
 * The line a decorator call that closes on line `n` opens on — `@Component({`
 * … `})` — or null when line `n` closes no such call.
 */
function decoratorOpening(masked: readonly string[], n: number): number | null {
  let depth = parenBalance(masked[n - 1] ?? '')
  if (depth <= 0) return null
  for (let k = n - 1; k >= 1 && k > n - MAX_DECORATOR_LINES; k--) {
    const code = masked[k - 1] ?? ''
    if (code.trim() === '') return null
    depth += parenBalance(code)
    if (depth <= 0) return DECORATOR_LINE_RE.test(code) ? k : null
  }
  return null
}

/**
 * The first line of `entry`'s block: the outline's doc line, or for TS and JS
 * the decorators and the comment directly above it (no blank line between),
 * which belong to the declaration and would decorate the next one if left.
 */
function firstLine(entry: SymbolEntry, lang: OutlineLang, lines: readonly string[], masked: readonly string[]): number {
  let first = entry.docLine ?? entry.startLine
  if (entry.docLine !== undefined || !LEADING_TRIVIA_LANGS.has(lang)) return first
  for (let n = first - 1; n >= 1; n--) {
    const text = lines[n - 1] ?? ''
    if (text.trim() === '') break
    const code = masked[n - 1] ?? ''
    if ((code.trim() === '' && COMMENT_LINE_RE.test(text)) || DECORATOR_LINE_RE.test(code)) {
      first = n
      continue
    }
    const opening = decoratorOpening(masked, n)
    if (opening === null) break
    first = opening
    n = opening
  }
  return first
}

/**
 * A line no declaration ends on: blank, or a decorator/attribute that opens the
 * next one. A scanner that ends a statement where the next begins (a `const`
 * without a semicolon) reaches into them, and a moved block must not take the
 * next declaration's `@decorator` along.
 */
const NOT_AN_END_RE = /^\s*(?:$|@[\w.]|#\[)/
/**
 * A line at column 0 that opens an import — TS/JS `import`, `export {…} from`,
 * Python's `from x import`, Rust's `use`: never the end of a declaration, but
 * a scanner ending a `const` where the next declaration begins reaches over it
 * when imports and code interleave (permissionSetup.ts before its split).
 */
const IMPORT_LINE_RE = /^(?:import\b|export\s+(?:type\s+)?[{*]|from\s+[\w.]+\s+import\b|use\s)/
const STARTS_AT_COLUMN_0_RE = /^\S/
const DEFAULT_EXPORT_RE = /^export\s+default\b/

/**
 * `entry.endLine`, less the trailing lines that belong to what follows. Read
 * the import lines off the string/comment mask, so a template literal's line
 * that reads like an import never counts as one; blank lines and decorators
 * off the text itself, where a string's closing line is not blank.
 */
function lastLine(entry: SymbolEntry, lines: readonly string[], masked: readonly string[]): number {
  let last = entry.endLine
  while (last > entry.startLine && isNotAnEnd(lines, masked, last, entry.startLine)) last--
  return last
}

/**
 * Whether line `n` cannot end the declaration: blank, a decorator, or part of
 * an import statement that opens at column 0 below the declaration's start.
 */
function isNotAnEnd(lines: readonly string[], masked: readonly string[], n: number, start: number): boolean {
  if (NOT_AN_END_RE.test(lines[n - 1] ?? '')) return true
  // The import's first line, or a continuation of one that opened below the start.
  for (let k = n; k > start; k--) {
    const text = masked[k - 1] ?? ''
    if (IMPORT_LINE_RE.test(text)) return true
    if (k !== n && STARTS_AT_COLUMN_0_RE.test(text)) return false
  }
  return false
}

/** Whether the outline keeps the file's types as files: a Java class, a PHP class. */
function isFileBoundType(lang: OutlineLang, entry: SymbolEntry): boolean {
  if (lang === 'java') return true
  if (lang === 'php') return ['class', 'interface', 'trait', 'enum'].includes(entry.kind)
  return false
}

/** Lines first..last of the source that move together; `wrap` puts a copy of a lint directive pair around them. */
type Run = { first: number; last: number; entries: SymbolEntry[]; wrap?: { open: string; close: string } }

/**
 * A run that opens on an `eslint-disable` it took from above its declaration:
 * when the matching enable follows the run, the pair moves whole; otherwise
 * the disable covers code that stays, so it stays too and the run lands
 * between a copy of it and a matching enable. Split apart, the source kept a
 * stray enable and the destination had the rule off to its end (the require
 * block of permissionSetup.ts in the #216 split).
 */
function pairLintDirectives(run: Run, lines: readonly string[]): void {
  const disable = ESLINT_DISABLE_RE.exec(lines[run.first - 1] ?? '')
  if (!disable) return
  const rules = disable[1]!
  let next = run.last + 1
  while (next <= lines.length && (lines[next - 1] ?? '').trim() === '') next++
  if (ESLINT_ENABLE_RE.exec(lines[next - 1] ?? '')?.[1] === rules) {
    run.last = next
    return
  }
  run.wrap = { open: lines[run.first - 1]!.trim(), close: `/* eslint-enable${rules ? ` ${rules}` : ''} */` }
  run.first += 1
}

/**
 * The blocks for `symbols` in `source`. Refused, with the call that works:
 * a member (depth > 0), a Java or PHP class (its file is the unit), a default
 * export, a declaration sharing lines with one that stays.
 */
export function extractBlocks(
  source: string,
  lang: OutlineLang,
  symbols: readonly string[],
  sourceDisplay: string,
): ExtractedBlocks | { error: string } {
  if (!CODE_LANGS.has(lang)) {
    return fail(`a declaration move is for code; ${sourceDisplay} is ${lang}. Move the whole file, or cut the lines with Patch.`)
  }
  const entries = scanSymbols(source, lang)
  const topLevel = entries.filter(entry => entry.depth === 0)
  const lines = source.split('\n')
  const maskedLines = (maskSourceForLang(source, lang) ?? source).split('\n')
  const endOf = (entry: SymbolEntry): number => lastLine(entry, lines, maskedLines)
  const firstOf = (entry: SymbolEntry): number => firstLine(entry, lang, lines, maskedLines)
  const wanted = new Set(symbols)
  const picked: SymbolEntry[] = []

  for (const symbol of symbols) {
    const own = topLevel.filter(entry => entry.name === symbol)
    if (own.length === 0) {
      const nested = entries.find(entry => entry.name === symbol)
      if (nested) {
        const parent = entries
          .filter(entry => entry.depth < nested.depth && entry.startLine <= nested.startLine && entry.endLine >= nested.endLine)
          .sort((a, b) => b.depth - a.depth)[0]
        return fail(
          `${symbol} is declared inside ${parent?.name ?? 'another declaration'} (${sourceDisplay}:${nested.startLine}); only a top-level declaration moves. Move ${parent?.name ?? 'its parent'} instead, or cut the member with Patch.`,
        )
      }
      const names = topLevel.map(entry => entry.name)
      const listed =
        names.length === 0
          ? 'none the outline can see'
          : `${names.slice(0, MAX_LISTED_NAMES).join(', ')}${names.length > MAX_LISTED_NAMES ? ', …' : ''}`
      return fail(`${sourceDisplay} declares no top-level ${symbol}. Top-level declarations there: ${listed}.`)
    }
    for (const entry of own) {
      if (isFileBoundType(lang, entry)) {
        return fail(
          `in ${lang === 'java' ? 'Java' : 'PHP'} a ${entry.kind} is its own file; move the file instead: {"operation": "move", "from": "${sourceDisplay}", "to": <new path>}.`,
        )
      }
      if (DEFAULT_EXPORT_RE.test(entry.signature)) {
        return fail(
          `${symbol} is the default export of ${sourceDisplay}; move the whole file, or make it a named export first.`,
        )
      }
    }
    picked.push(...own)
  }

  // A declaration that shares a line with one that stays cannot be cut cleanly:
  // `export const a = 1, b = 2`, or two statements on one line.
  for (const entry of picked) {
    const from = firstOf(entry)
    const sharing = topLevel.find(
      other => !wanted.has(other.name) && firstOf(other) <= endOf(entry) && endOf(other) >= from,
    )
    if (sharing) {
      return fail(
        `${entry.name} shares lines ${Math.max(from, firstOf(sharing))}-${Math.min(endOf(entry), endOf(sharing))} of ${sourceDisplay} with ${sharing.name}, which is not moving. Move both (symbol: "${entry.name}, ${sharing.name}") or split the declaration first.`,
      )
    }
  }

  // Merge overlapping or adjacent ranges into runs, in file order.
  const ordered = [...picked].sort((a, b) => firstOf(a) - firstOf(b))
  const runs: Run[] = []
  for (const entry of ordered) {
    const run = runs[runs.length - 1]
    if (run && firstOf(entry) <= run.last + 1) {
      run.last = Math.max(run.last, endOf(entry))
      if (!run.entries.includes(entry)) run.entries.push(entry)
    } else {
      runs.push({ first: firstOf(entry), last: endOf(entry), entries: [entry] })
    }
  }
  if (LEADING_TRIVIA_LANGS.has(lang)) for (const run of runs) pairLintDirectives(run, lines)

  const starts = lineStarts(source)
  const blocks = runs.map(run => {
    const start = starts[run.first - 1] ?? source.length
    const end = starts[run.last] ?? source.length
    const text = source.slice(start, end)
    return {
      names: [...new Set(run.entries.map(entry => entry.name))],
      start,
      end,
      text: run.wrap ? `${run.wrap.open}\n${text.endsWith('\n') ? text : `${text}\n`}${run.wrap.close}\n` : text,
      entries: run.entries,
    }
  })
  return { blocks, topLevel }
}

/**
 * The source with the blocks cut, as edits: each block goes, and so does one
 * of the blank lines that would otherwise meet where it was. Blocks with only
 * blank lines between them go as one span, so two neighbours never both claim
 * the blank line they share.
 */
export function cutEdits(source: string, blocks: readonly DeclarationBlock[]): Array<{ offset: number; before: string; after: string }> {
  const spans: Array<{ start: number; end: number }> = []
  for (const block of [...blocks].sort((a, b) => a.start - b.start)) {
    const last = spans[spans.length - 1]
    if (last && source.slice(last.end, block.start).trim() === '') last.end = block.end
    else spans.push({ start: block.start, end: block.end })
  }
  return spans.map(span => {
    let { start, end } = span
    const blankBefore = start === 0 || source.slice(0, start).endsWith('\n\n')
    const blankAfter = source.startsWith('\n', end)
    if (blankAfter && (blankBefore || end >= source.length - 1)) end += 1
    else if (!blankAfter && blankBefore && end >= source.length && start > 0) start -= 1
    return { offset: start, before: source.slice(start, end), after: '' }
  })
}

/** The blocks as they land in the destination: in source order, one blank line apart. */
export function joinBlocks(blocks: readonly DeclarationBlock[]): string {
  return blocks.map(block => (block.text.endsWith('\n') ? block.text : `${block.text}\n`)).join('\n')
}
