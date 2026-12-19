/**
 * The text around a match on a line too long for ripgrep to print.
 *
 * GrepTool passes `--max-columns 500` so a minified bundle or a base64 blob
 * cannot flood a result, and ripgrep prints `[Omitted long matching line]` in
 * place of such a line: the model learned that the line matched and nothing
 * of what it says. In the 12-13..18 census that was 34 (Linux) and 51 (Mac)
 * results, and 17 | 23 were followed by another call for the same text — a
 * Read of the file, or `grep | cut -c` in Bash.
 *
 * Here each such line is replaced by up to MAX_WINDOWS windows of
 * WINDOW_RADIUS chars either side of its matches. Where the matches are comes
 * from a second ripgrep run over the files concerned, in `--json` with the
 * same matching flags, so the regex dialect, the case rule and PCRE2 are
 * ripgrep's own: nothing is re-matched here.
 *
 * Each placeholder is paired with what it stands for by file and line number
 * when the output carries them, else by its place among the file's
 * placeholders in the whole output — never by its place in the slice shown,
 * which an `offset` moves. Which lines ripgrep omits is decided by ripgrep's
 * own rule: a line's bytes with its terminator past the cap; under `-o`, a
 * match's bytes; under `-U`, each line of a match on its own.
 */
import { safeParseJSON } from 'src/shared/data/json.js'
import { ripGrepWithStatus } from 'src/shared/fs/ripgrep.js'
import { logError } from 'src/shared/log.js'

export const OMITTED_LONG_MATCH = '[Omitted long matching line]'

/** GrepTool's `--max-columns`: ripgrep prints a line longer than this many BYTES as the placeholder. */
export const LONG_LINE_BYTES = 500

const WINDOW_RADIUS = 150
const MAX_WINDOWS = 3

/** The flags that decide what matches; a flag in MATCH_VALUE_FLAGS takes the next arg too. */
const MATCH_FLAGS = new Set(['-U', '--multiline-dotall', '-i', '--case-sensitive', '--smart-case', '--text', '--pcre2'])
const MATCH_VALUE_FLAGS = new Set(['--encoding'])
/** Flags whose value is skipped with them, so a pattern or a glob that reads like a flag is not taken for one. */
const OTHER_VALUE_FLAGS = new Set(['-e', '--glob', '--type', '-A', '-B', '-C', '--max-columns'])

const NUMBERED_HEAD_RE = /^(?:(.*):)?(\d+):$/

/** Where a placeholder is: the file it names (null for a single-file search) and its line, when numbered. */
type Placeholder = { path: string | null; line: number | null }

function parsePlaceholder(line: string, lineNumbers: boolean): Placeholder | undefined {
  if (!line.endsWith(OMITTED_LONG_MATCH)) return undefined
  const head = line.slice(0, -OMITTED_LONG_MATCH.length)
  if (lineNumbers) {
    const numbered = NUMBERED_HEAD_RE.exec(head)
    return numbered ? { path: numbered[1] ?? null, line: Number(numbered[2]) } : undefined
  }
  if (head === '') return { path: null, line: null }
  return head.endsWith(':') ? { path: head.slice(0, -1), line: null } : undefined
}

type MatchEvent = {
  type?: string
  data?: {
    path?: { text?: string }
    lines?: { text?: string }
    line_number?: number | null
    submatches?: Array<{ start: number; end: number }>
  }
}

type Span = { start: number; end: number }

/** Char index of a byte offset in `text` (ripgrep reports UTF-8 byte offsets, at char boundaries). */
function charIndex(bytes: Buffer, byteOffset: number): number {
  return bytes.subarray(0, byteOffset).toString('utf8').length
}

/**
 * Up to MAX_WINDOWS slices of `text` around its matches (`submatches` in
 * UTF-8 bytes), merged where they overlap, an ellipsis where a slice stops
 * short of the line's ends, and a count of the matches left out. With no
 * match on the line, its head.
 */
export function windowsAround(text: string, submatches: ReadonlyArray<Span>): string {
  if (submatches.length === 0) {
    return text.length > 2 * WINDOW_RADIUS ? `${text.slice(0, 2 * WINDOW_RADIUS)}…` : text
  }
  const bytes = Buffer.from(text, 'utf8')
  const spans: Array<[number, number]> = []
  for (const { start, end } of submatches) {
    const from = Math.max(0, charIndex(bytes, start) - WINDOW_RADIUS)
    const to = Math.min(text.length, charIndex(bytes, end) + WINDOW_RADIUS)
    const last = spans.at(-1)
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else spans.push([from, to])
  }
  const shown = spans.slice(0, MAX_WINDOWS)
  const parts = shown.map(([from, to]) => `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`)
  const hidden = spans.length - shown.length
  return parts.join(' ') + (hidden > 0 ? ` (+${hidden} more on this line)` : '')
}

/** A match too long to print under `-o`: its two ends. */
function clipMatch(text: string): string {
  return text.length > 2 * WINDOW_RADIUS ? `${text.slice(0, WINDOW_RADIUS)}…${text.slice(-WINDOW_RADIUS)}` : text
}

/** The lines of a match event's text: where each starts, where its content ends, and where it ends with its terminator. */
function physicalLines(bytes: Buffer): Array<{ start: number; contentEnd: number; end: number }> {
  const lines: Array<{ start: number; contentEnd: number; end: number }> = []
  let start = 0
  while (start < bytes.length) {
    const newline = bytes.indexOf(0x0a, start)
    const end = newline === -1 ? bytes.length : newline + 1
    let contentEnd = newline === -1 ? bytes.length : newline
    if (newline !== -1 && contentEnd > start && bytes[contentEnd - 1] === 0x0d) contentEnd--
    lines.push({ start, contentEnd, end })
    start = end
  }
  return lines
}

/** The submatches on one line, as offsets into it: a match that spans lines (`-U`) counts on each, clipped. */
function submatchesOn(line: { start: number; contentEnd: number }, submatches: ReadonlyArray<Span>): Span[] {
  const on: Span[] = []
  for (const s of submatches) {
    const crosses = s.start < line.contentEnd && s.end > line.start
    const emptyHere = s.start === s.end && s.start >= line.start && s.start <= line.contentEnd
    if (!crosses && !emptyHere) continue
    on.push({ start: Math.max(s.start, line.start) - line.start, end: Math.min(s.end, line.contentEnd) - line.start })
  }
  return on
}

/**
 * What ripgrep prints as the placeholder in one match event, in output order,
 * each with its line number and the text to show in its place: a line whose
 * bytes with the terminator pass the cap, or under `-o` a match whose bytes do.
 */
function omittedUnits(event: MatchEvent, onlyMatching: boolean): Array<{ line: number; shown: string }> {
  const text = event.data?.lines?.text
  const first = event.data?.line_number
  if (event.type !== 'match' || typeof text !== 'string' || typeof first !== 'number') return []
  const bytes = Buffer.from(text, 'utf8')
  const submatches = event.data?.submatches ?? []
  const units: Array<{ line: number; shown: string }> = []
  physicalLines(bytes).forEach((physical, k) => {
    const on = submatchesOn(physical, submatches)
    if (onlyMatching) {
      for (const s of on) {
        if (s.end - s.start <= LONG_LINE_BYTES) continue
        const match = bytes.subarray(physical.start + s.start, physical.start + s.end).toString('utf8')
        units.push({ line: first + k, shown: clipMatch(match) })
      }
    } else if (physical.end - physical.start > LONG_LINE_BYTES) {
      const lineText = bytes.subarray(physical.start, physical.contentEnd).toString('utf8')
      units.push({ line: first + k, shown: windowsAround(lineText, on) })
    }
  })
  return units
}

/**
 * `lines.slice(from, to)` with every placeholder replaced by the text around
 * its matches. `lines` is the search's whole output, so a placeholder before
 * the slice still counts where placeholders are paired by their place. Any
 * failure keeps the placeholders — the search result itself never depends on
 * this.
 */
export async function expandOmittedLongMatches(
  lines: readonly string[],
  {
    shown: [from, to],
    onlyMatching,
    lineNumbers,
    args,
    pattern,
    target,
    signal,
    cwd,
  }: {
    /** The slice of `lines` the result shows. */
    shown: readonly [number, number]
    /** The search ran with `-o`. */
    onlyMatching: boolean
    /** The search ran with `-n`: its lines carry line numbers. */
    lineNumbers: boolean
    /** The search's own ripgrep args; only the matching flags are reused. */
    args: readonly string[]
    pattern: string
    /** The search target, for a single-file search whose lines name no file. */
    target: string | readonly string[]
    signal: AbortSignal
    cwd: string | undefined
  },
): Promise<string[]> {
  const slice = lines.slice(from, to)
  const fileOf = (placeholder: Placeholder): string | null =>
    placeholder.path ?? (typeof target === 'string' ? target : null)
  const files = new Set<string>()
  for (const line of slice) {
    const placeholder = parsePlaceholder(line, lineNumbers)
    const file = placeholder && fileOf(placeholder)
    if (file) files.add(file)
  }
  if (files.size === 0) return slice

  const jsonArgs = ['--json']
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (OTHER_VALUE_FLAGS.has(arg)) i++
    else if (MATCH_FLAGS.has(arg)) jsonArgs.push(arg)
    else if (MATCH_VALUE_FLAGS.has(arg) && i + 1 < args.length) jsonArgs.push(arg, args[++i]!)
  }
  jsonArgs.push('-e', pattern)

  try {
    const search = await ripGrepWithStatus(jsonArgs, [...files], signal, { cwd })
    if (search.usageError) return slice
    const keyOf = (file: string, line: number | null) => (lineNumbers ? `${file}\u0000${line}` : file)
    const shownFor = new Map<string, string[]>()
    for (const raw of search.lines) {
      const event = safeParseJSON(raw) as MatchEvent | null
      const path = event?.data?.path?.text
      if (!event || path === undefined) continue
      for (const unit of omittedUnits(event, onlyMatching)) {
        const key = keyOf(path, unit.line)
        const list = shownFor.get(key) ?? []
        list.push(unit.shown)
        shownFor.set(key, list)
      }
    }
    const taken = new Map<string, number>()
    const expanded: string[] = []
    for (let i = 0; i < to; i++) {
      const line = lines[i]!
      const placeholder = parsePlaceholder(line, lineNumbers)
      const file = placeholder && fileOf(placeholder)
      if (!placeholder || !file || !files.has(file)) {
        if (i >= from) expanded.push(line)
        continue
      }
      const key = keyOf(file, placeholder.line)
      const k = taken.get(key) ?? 0
      taken.set(key, k + 1)
      if (i < from) continue
      const shown = shownFor.get(key)?.[k]
      expanded.push(shown === undefined ? line : line.slice(0, -OMITTED_LONG_MATCH.length) + shown)
    }
    return expanded
  } catch (e) {
    logError(e)
    return slice
  }
}
