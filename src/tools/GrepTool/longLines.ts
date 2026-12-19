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
 */
import { ripGrepWithStatus } from 'src/shared/fs/ripgrep.js'
import { logError } from 'src/shared/log.js'

export const OMITTED_LONG_MATCH = '[Omitted long matching line]'

/** GrepTool's `--max-columns`: ripgrep prints a line longer than this many BYTES as the placeholder. */
export const LONG_LINE_BYTES = 500

const WINDOW_RADIUS = 150
const MAX_WINDOWS = 3

/** The flags that decide what matches; a flag in VALUE_FLAGS takes the next arg too. */
const MATCH_FLAGS = new Set(['-U', '--multiline-dotall', '-i', '--case-sensitive', '--smart-case', '--text', '--pcre2'])
const VALUE_FLAGS = new Set(['--encoding'])

/** A ripgrep output line that is the placeholder, and the file it is in when the line names one. */
function placeholderFile(line: string): string | null | undefined {
  if (!line.endsWith(OMITTED_LONG_MATCH)) return undefined
  const head = line.slice(0, -OMITTED_LONG_MATCH.length)
  if (head === '' || LINE_NUMBER_ONLY_RE.test(head)) return null
  const numbered = NUMBERED_HEAD_RE.exec(head)
  if (numbered) return numbered[1]!
  return head.endsWith(':') ? head.slice(0, -1) : null
}

const LINE_NUMBER_ONLY_RE = /^\d+:$/
const NUMBERED_HEAD_RE = /^(.+):\d+:$/
const TRAILING_NEWLINE_RE = /\r?\n$/

type JsonMatch = {
  type: string
  data?: {
    path?: { text?: string }
    lines?: { text?: string }
    submatches?: Array<{ start: number; end: number }>
  }
}

/** Char index of a byte offset in `text` (ripgrep reports UTF-8 byte offsets, at char boundaries). */
function charIndex(bytes: Buffer, byteOffset: number): number {
  return bytes.subarray(0, byteOffset).toString('utf8').length
}

/**
 * Up to MAX_WINDOWS slices of `text` around its matches (`submatches` in
 * UTF-8 bytes), merged where they overlap, an ellipsis where a slice stops
 * short of the line's ends, and a count of the matches left out.
 */
export function windowsAround(text: string, submatches: ReadonlyArray<{ start: number; end: number }>): string {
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

/**
 * `lines` with every placeholder replaced by the text around its matches.
 * The placeholders of a file are matched, in order, to that file's matching
 * lines longer than the column cap: ripgrep prints both in line order. Any
 * failure keeps the placeholders — the search result itself never depends on
 * this.
 */
export async function expandOmittedLongMatches(
  lines: readonly string[],
  {
    args,
    pattern,
    target,
    signal,
    cwd,
  }: {
    /** The search's own ripgrep args; only the matching flags are reused. */
    args: readonly string[]
    pattern: string
    /** The search target, for a single-file search whose lines name no file. */
    target: string | readonly string[]
    signal: AbortSignal
    cwd: string | undefined
  },
): Promise<string[]> {
  const files = new Set<string>()
  for (const line of lines) {
    const file = placeholderFile(line)
    if (file === undefined) continue
    if (file !== null) files.add(file)
    else if (typeof target === 'string') files.add(target)
  }
  if (files.size === 0) return [...lines]

  const jsonArgs = ['--json']
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (MATCH_FLAGS.has(arg)) jsonArgs.push(arg)
    else if (VALUE_FLAGS.has(arg) && i + 1 < args.length) jsonArgs.push(arg, args[++i]!)
  }
  jsonArgs.push('-e', pattern)

  try {
    const search = await ripGrepWithStatus(jsonArgs, [...files], signal, { cwd })
    if (search.usageError) return [...lines]
    const windows = new Map<string, string[]>()
    for (const raw of search.lines) {
      let event: JsonMatch
      try {
        event = JSON.parse(raw) as JsonMatch
      } catch {
        continue
      }
      const text = event.data?.lines?.text
      const path = event.data?.path?.text
      if (event.type !== 'match' || text === undefined || path === undefined) continue
      const line = text.replace(TRAILING_NEWLINE_RE, '')
      if (Buffer.byteLength(line, 'utf8') <= LONG_LINE_BYTES) continue
      const list = windows.get(path) ?? []
      list.push(windowsAround(line, event.data?.submatches ?? []))
      windows.set(path, list)
    }
    const taken = new Map<string, number>()
    return lines.map(line => {
      const named = placeholderFile(line)
      if (named === undefined) return line
      const file = named ?? (typeof target === 'string' ? target : null)
      if (file === null) return line
      const k = taken.get(file) ?? 0
      const shown = windows.get(file)?.[k]
      if (shown === undefined) return line
      taken.set(file, k + 1)
      return line.slice(0, -OMITTED_LONG_MATCH.length) + shown
    })
  } catch (e) {
    logError(e)
    return [...lines]
  }
}
