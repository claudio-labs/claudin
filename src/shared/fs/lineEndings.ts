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
 * `newText` (LF, or with stray CRLFs from raw model output) with the line
 * endings of `rawOld`, the file as it was on disk: an unchanged line keeps its
 * own ending, a changed line takes the ending of the line it replaces, an
 * added line the file's dominant one. A last line with no ending keeps none.
 */
export function restoreLineEndings(rawOld: string, newText: string): string {
  const dominant: Eol = detectLineEndingsForString(rawOld) === 'CRLF' ? '\r\n' : '\n'
  const old = splitLines(rawOld)
  const next = splitLines(newText.replaceAll('\r\n', '\n'))
  const eols: Eol[] = []
  let oldIndex = 0
  // The removed and added lines between two unchanged runs, paired in order.
  let removed: Eol[] = []
  let added = 0
  const flush = () => {
    for (let i = 0; i < added; i++) eols.push(removed[i] || dominant)
    removed = []
    added = 0
  }
  for (const change of diffArrays(old.lines, next.lines)) {
    if (change.removed) {
      removed.push(...old.eols.slice(oldIndex, oldIndex + change.count))
      oldIndex += change.count
    } else if (change.added) {
      added += change.count
    } else {
      flush()
      for (let i = 0; i < change.count; i++) eols.push(old.eols[oldIndex++] || dominant)
    }
  }
  flush()
  // The text decides whether it ends with a newline; the old file does not.
  if (next.eols.at(-1) === '') eols[eols.length - 1] = ''
  return next.lines.map((line, i) => line + eols[i]).join('')
}
