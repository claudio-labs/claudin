// Which lines a declaration move cuts: the outline's own symbol table
// (scanSymbols) gives each top-level declaration's range, doc comment and
// decorators included, so the block that moves is the one `Read(symbol=…)`
// shows. Everything that cannot move as one block is refused here with the
// call that would work instead.

import type { OutlineLang, SymbolEntry } from 'src/tools/shared/codeOutline/types.js'
import { maskSourceForLang, scanSymbols } from 'src/tools/shared/codeOutline/scanSymbols.js'
import { refuse } from 'src/tools/RefactorTool/prompt.js'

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

export const TS_LANGS: ReadonlySet<OutlineLang> = new Set<OutlineLang>(['typescript', 'javascript'])
/** A rule turned off until its `eslint-enable`; the `-line` and `-next-line` forms cover one line, and are not this. */
const ESLINT_DISABLE_RE = /^\s*\/\*\s*eslint-disable(?![-\w])\s*([^*]*?)\s*\*\/\s*$/
const ESLINT_ENABLE_RE = /^\s*\/\*\s*eslint-enable(?![-\w])\s*([^*]*?)\s*\*\/\s*$/

/** A line no declaration ends on: blank, or a decorator or attribute that opens the next one. */
const NOT_AN_END_RE = /^\s*(?:$|@[\w.]|#\[)/
const IMPORT_RE = /^import\b(?!\s*[(.])/
const DEFAULT_EXPORT_RE = /^export\s+default\b/

/**
 * `entry.endLine`, less the lines that belong to what follows: a Kotlin or
 * Scala constant, with no `;` to end it, reaches to the next declaration, over
 * the imports before it. They are read off the string/comment mask, so a
 * template literal's line that reads like one never counts.
 */
function lastLine(entry: SymbolEntry, lines: readonly string[], masked: readonly string[]): number {
  let last = entry.endLine
  for (let n = entry.startLine + 1; n <= last; n++) if (IMPORT_RE.test(masked[n - 1] ?? '')) last = n - 1
  while (last > entry.startLine && NOT_AN_END_RE.test(lines[last - 1] ?? '')) last--
  return last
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

const IDENT = '[\\p{L}_$][\\p{L}\\p{N}_$]*'
/** A declarator, right after the comma before it: `b = 2`, `b: T`, `{ b } = make()`, or a `let`'s bare `b`. */
const DECLARATOR_RE = new RegExp(`^\\s*(?:(${IDENT})\\s*(?:=(?![=>])|!?:|[,;]|$)|[{[][^\\p{L}_$]*(${IDENT})[\\s\\S]*?[}\\]]\\s*(?::[^=]*)?=(?![=>]))`, 'u')
/** The next statement, right after the `;` before it. */
const STATEMENT_RE = new RegExp(`^[^\\p{L}_$]*(?:(?:export|default|declare|abstract|async|const|let|var|function|class|type|interface|enum)\\s+)*(${IDENT})`, 'u')
/** A value or a type name, which a `<` after it compares or gives arguments to. */
const OPERAND_RE = /(?:(?<![\p{L}\p{N}_$.])(?!(?:async|as|satisfies|extends)\s*$)[\p{L}\p{N}_$]+|[)\]])\s*$/u

/**
 * The index past what the `<` at `at` opens — type arguments, type parameters
 * or a JSX element — or past the operator when it compares or shifts.
 */
function pastAngles(code: string, at: number): number {
  if (code[at + 1] === '<') return at + 2
  const before = code.slice(0, at)
  const operand = OPERAND_RE.test(before)
  if (/[\s=]/.test(code[at + 1] ?? ' ') || (operand && /\s$/.test(before))) return at + 1
  let brackets = 0
  let angles = 0
  for (let i = at; i < code.length; i++) {
    const ch = code[i]!
    if (ch === '(' || ch === '[' || ch === '{') brackets++
    else if (ch === ')' || ch === ']' || ch === '}') brackets--
    else if (brackets > 0) continue
    else if (ch === ';') break
    else if (ch === '<') angles++
    else if (ch === '>' && code[i - 1] !== '=' && --angles === 0) return operand ? i + 1 : pastElement(code, i)
  }
  return at + 1
}

/** The index past the JSX element whose opening tag ends at `end`, or past that `>` when none closes it: it ended type parameters. */
function pastElement(code: string, end: number): number {
  if (code[end - 1] === '/') return end + 1
  let braces = 0
  for (let i = end + 1; i < code.length; i++) {
    const ch = code[i]!
    if (ch === '{') braces++
    else if (ch === '}') braces--
    else if (braces > 0 || ch !== '<') continue
    else if (code[i + 1] === '/') return code.indexOf('>', i) + 1
    else i = pastAngles(code, i) - 1
  }
  return end + 1
}

/**
 * What a statement declares beside its first name — the `b` of
 * `const a = 1, b = 2` — or what else its last line runs, read off its masked
 * text. The outline lists the first name only, so nothing else would say
 * that a cut takes `b` along.
 */
function declaredBeside(code: string): string | null {
  let depth = 0
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (depth > 0) continue
    else if (ch === '<') i = pastAngles(code, i) - 1
    else if (ch === ',') {
      const next = DECLARATOR_RE.exec(code.slice(i + 1))
      if (next) return next[1] ?? next[2]!
    } else if (ch === ';') {
      return STATEMENT_RE.exec(code.slice(i + 1))?.[1] ?? null
    }
  }
  return null
}

/**
 * The blocks for `symbols` in `source`. Refused, with the call that works:
 * a member (depth > 0), a Java or PHP class (its file is the unit), a default
 * export, one of several names declared in one statement, a declaration
 * sharing lines with one that stays.
 */
export function extractBlocks(
  source: string,
  lang: OutlineLang,
  symbols: readonly string[],
  sourceDisplay: string,
): ExtractedBlocks | { error: string } {
  if (!CODE_LANGS.has(lang)) {
    return refuse(`a declaration move is for code; ${sourceDisplay} is ${lang}. Move the whole file, or cut the lines with Patch.`)
  }
  const entries = scanSymbols(source, lang)
  const topLevel = entries.filter(entry => entry.depth === 0)
  const lines = source.split('\n')
  const maskedLines = (maskSourceForLang(source, lang, { stringInterpolations: true }) ?? source).split('\n')
  const endOf = (entry: SymbolEntry): number => lastLine(entry, lines, maskedLines)
  const firstOf = (entry: SymbolEntry): number => entry.docLine ?? entry.startLine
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
        return refuse(
          `${symbol} is declared inside ${parent?.name ?? 'another declaration'} (${sourceDisplay}:${nested.startLine}); only a top-level declaration moves. Move ${parent?.name ?? 'its parent'} instead, or cut the member with Patch.`,
        )
      }
      const names = topLevel.map(entry => entry.name)
      const listed =
        names.length === 0
          ? 'none the outline can see'
          : `${names.slice(0, MAX_LISTED_NAMES).join(', ')}${names.length > MAX_LISTED_NAMES ? ', …' : ''}`
      return refuse(`${sourceDisplay} declares no top-level ${symbol}. Top-level declarations there: ${listed}.`)
    }
    for (const entry of own) {
      if (isFileBoundType(lang, entry)) {
        return refuse(
          `in ${lang === 'java' ? 'Java' : 'PHP'} a ${entry.kind} is its own file; move the file instead: {"operation": "move", "from": "${sourceDisplay}", "to": <new path>}.`,
        )
      }
      if (DEFAULT_EXPORT_RE.test(entry.signature)) {
        return refuse(
          `${symbol} is the default export of ${sourceDisplay}; move the whole file, or make it a named export first.`,
        )
      }
      const beside = TS_LANGS.has(lang) && entry.kind === 'const' ? declaredBeside(maskedLines.slice(entry.startLine - 1, endOf(entry)).join('\n')) : null
      if (beside) {
        return refuse(`${symbol} is declared together with ${beside} (${sourceDisplay}:${entry.startLine}); split the declaration first.`)
      }
    }
    picked.push(...own)
  }

  // A declaration that shares a line with one that stays cannot be cut cleanly.
  for (const entry of picked) {
    const from = firstOf(entry)
    const sharing = topLevel.find(
      other => !wanted.has(other.name) && firstOf(other) <= endOf(entry) && endOf(other) >= from,
    )
    if (sharing) {
      return refuse(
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
  if (TS_LANGS.has(lang)) for (const run of runs) pairLintDirectives(run, lines)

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
