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

/** A line no declaration ends on: blank, a decorator or attribute that opens the next one, an import. */
const NOT_AN_END_RE = /^\s*(?:$|@[\w.]|#\[)/
const IMPORT_LINE_RE = /^import\b/
const DEFAULT_EXPORT_RE = /^export\s+default\b/

/**
 * `entry.endLine`, less the trailing lines that belong to what follows: a
 * Kotlin or Scala constant, with no `;` to end it, reaches to the next
 * declaration. The import lines are read off the string/comment mask, so a
 * template literal's line that reads like one never counts; blank lines and
 * decorators off the text itself, where a string's closing line is not blank.
 */
function lastLine(entry: SymbolEntry, lines: readonly string[], masked: readonly string[]): number {
  let last = entry.endLine
  while (last > entry.startLine && (NOT_AN_END_RE.test(lines[last - 1] ?? '') || IMPORT_LINE_RE.test(masked[last - 1] ?? ''))) last--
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

const CONST_RE = /^\s*(?:export\s+)?(?:declare\s+)?const\b/
/** A declarator, right after the comma before it: `b = 2`, `b: T`, `{ b } = make()`. */
const DECLARATOR_RE = /^\s*(?:([A-Za-z_$][\w$]*)\s*(?:=(?![=>])|!?:)|[{[]\W*([A-Za-z_$][\w$]*)[\s\S]*?[}\]]\s*(?::[^=]*)?=(?![=>]))/
/** One with no value, which `let` and `var` take. */
const BARE_DECLARATOR_RE = /^\s*([A-Za-z_$][\w$]*)\s*(?:[,;]|$)/
/** The next statement, right after the `;` before it. */
const STATEMENT_RE = /^\W*(?:(?:export|default|declare|abstract|async|const|let|var|function|class|type|interface|enum)\s+)*([A-Za-z_$][\w$]*)/
/** `&nbsp`: the `;` after it is JSX text. */
const ENTITY_RE = /&#?\w+$/

/**
 * The index just past what the `<` at `at` opens — type arguments, type
 * parameters, a JSX tag — or past the `<` alone when it compares.
 */
function pastAngles(code: string, at: number): number {
  if (code[at + 1] === ' ' || code[at + 1] === '=') return at + 1
  let brackets = 0
  let angles = 0
  for (let i = at; i < code.length; i++) {
    const ch = code[i]!
    if (ch === '(' || ch === '[' || ch === '{') brackets++
    else if (ch === ')' || ch === ']' || ch === '}') brackets--
    else if (brackets > 0) continue
    else if (ch === ';') break
    else if (ch === '<') angles++
    else if (ch === '>' && code[i - 1] !== '=' && --angles === 0) return i + 1
  }
  return at + 1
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
      const rest = code.slice(i + 1)
      const next = DECLARATOR_RE.exec(rest) ?? (CONST_RE.test(code) ? null : BARE_DECLARATOR_RE.exec(rest))
      if (next) return next[1] ?? next[2]!
    } else if (ch === ';' && !ENTITY_RE.test(code.slice(0, i))) {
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
