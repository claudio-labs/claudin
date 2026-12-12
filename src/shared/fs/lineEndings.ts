/**
 * Line endings of a file with BOTH kinds, kept through an edit.
 *
 * The writers hold a file as LF-normalized text and write it back with one
 * ending (`writeTextContent`), which is right for a file that has one. A file
 * mixing CRLF and LF lines had every line rewritten to the majority (a tie
 * went LF), so a one-line Edit changed the bytes of every other line. Here a
 * line diff of the old text against the new one copies each unchanged line's
 * own ending back; only files with both endings pay for it.
 */

import { diffArrays } from 'diff'
import { detectLineEndingsForString } from 'src/shared/fs/fileRead.js'

type Eol = '\r\n' | '\n' | ''

/** True when `raw` holds a CRLF line and an LF line. */
export function hasMixedLineEndings(raw: string): boolean {
  const crlf = raw.indexOf('\r\n')
  if (crlf === -1) return false
  for (let i = raw.indexOf('\n'); i !== -1; i = raw.indexOf('\n', i + 1)) {
    if (i === 0 || raw[i - 1] !== '\r') return true
  }
  return false
}

/** Lines without their endings, and each line's ending ('' for a last line with none). */
function splitLines(text: string): { lines: string[]; eols: Eol[] } {
  const lines: string[] = []
  const eols: Eol[] = []
  let start = 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', start)) {
    const crlf = i > start && text[i - 1] === '\r'
    lines.push(text.slice(start, crlf ? i - 1 : i))
    eols.push(crlf ? '\r\n' : '\n')
    start = i + 1
  }
  if (start < text.length) {
    lines.push(text.slice(start))
    eols.push('')
  }
  return { lines, eols }
}

/**
 * Past this many inserted plus deleted lines the line diff gives up. It runs
 * synchronously on every write to a mixed file, and Myers is O(N·D): 8k lines
 * with 4k changed took about 10 s unbounded; giving up at this bound costs
 * about 130 ms, while a few hundred scattered changes still diff exactly.
 */
const MAX_DIFF_EDIT_LENGTH = 1000

/**
 * A line of the new text (split on LF alone) is the old line when it equals
 * it, or equals it plus the `\r` of a stray CRLF from raw model output. The
 * old line is the one `splitLines` cut from the file, so a line that itself
 * ends in `\r` (`a\r\r\n` on disk, `a\r` in the content) matches only itself.
 */
function sameLine(oldLine: string, newLine: string): boolean {
  return newLine === oldLine || (newLine.length === oldLine.length + 1 && newLine.endsWith('\r') && newLine.startsWith(oldLine))
}

function withoutStrayCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/**
 * `newText` (LF, or with stray CRLFs from raw model output) with the line
 * endings of `rawOld`, the file as it was on disk: an unchanged line keeps its
 * own bytes and ending, a changed line takes the ending of the line it
 * replaces, an added line the file's dominant one. A last line with no ending
 * keeps none.
 *
 * The common head and tail are matched first, so an edit pays for the lines
 * between its first and last change only. When even those are too far apart
 * for the bounded diff, lines are paired by position if both sides have as
 * many (a replace_all), and take the dominant ending otherwise.
 */
export function restoreLineEndings(rawOld: string, newText: string): string {
  const dominant: Eol = detectLineEndingsForString(rawOld) === 'CRLF' ? '\r\n' : '\n'
  const old = splitLines(rawOld)
  const nextLines = newText.split('\n')
  // The text decides whether it ends with a newline; the old file does not.
  const endsWithNewline = nextLines.at(-1) === ''
  if (endsWithNewline) nextLines.pop()

  let head = 0
  const shorter = Math.min(old.lines.length, nextLines.length)
  while (head < shorter && sameLine(old.lines[head]!, nextLines[head]!)) head++
  let tail = 0
  while (
    tail < shorter - head &&
    sameLine(old.lines[old.lines.length - 1 - tail]!, nextLines[nextLines.length - 1 - tail]!)
  ) {
    tail++
  }
  const oldEnd = old.lines.length - tail
  const nextEnd = nextLines.length - tail

  const lines: string[] = []
  const eols: Eol[] = []
  const keep = (oldIndex: number) => {
    lines.push(old.lines[oldIndex]!)
    eols.push(old.eols[oldIndex] || dominant)
  }
  const take = (line: string, eol: Eol) => {
    lines.push(withoutStrayCr(line))
    eols.push(eol)
  }

  for (let i = 0; i < head; i++) keep(i)
  const oldMiddle = old.lines.slice(head, oldEnd)
  const nextMiddle = nextLines.slice(head, nextEnd)
  const changes = diffArrays(oldMiddle, nextMiddle, {
    comparator: sameLine,
    maxEditLength: MAX_DIFF_EDIT_LENGTH,
  })
  if (changes === undefined) {
    const paired = oldMiddle.length === nextMiddle.length
    for (let i = 0; i < nextMiddle.length; i++) {
      if (!paired) take(nextMiddle[i]!, dominant)
      else if (sameLine(oldMiddle[i]!, nextMiddle[i]!)) keep(head + i)
      else take(nextMiddle[i]!, old.eols[head + i] || dominant)
    }
  } else {
    let oldIndex = head
    let nextIndex = head
    // The removed and added lines between two unchanged runs, paired in order.
    let removed: Eol[] = []
    let added = 0
    const flush = () => {
      for (let i = 0; i < added; i++) take(nextLines[nextIndex++]!, removed[i] || dominant)
      removed = []
      added = 0
    }
    for (const change of changes) {
      if (change.removed) {
        removed.push(...old.eols.slice(oldIndex, oldIndex + change.count))
        oldIndex += change.count
      } else if (change.added) {
        added += change.count
      } else {
        flush()
        for (let i = 0; i < change.count; i++) {
          keep(oldIndex++)
          nextIndex++
        }
      }
    }
    flush()
  }
  for (let i = oldEnd; i < old.lines.length; i++) keep(i)
  if (!endsWithNewline && eols.length > 0) eols[eols.length - 1] = ''
  return lines.map((line, i) => line + eols[i]).join('')
}
