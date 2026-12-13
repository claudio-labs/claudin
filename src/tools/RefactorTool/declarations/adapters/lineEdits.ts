// Line-level text helpers the declaration adapters share: where a line starts
// and ends, and applying edits so a removed run of lines does not leave two
// blank lines meeting where it was.

import { applyEdits, type FileEdit } from 'src/tools/RefactorTool/plan.js'

const BLANK_RE = /^[ \t]*$/

/** The offset of the first character of the line `offset` is on. */
export function lineStartOf(text: string, offset: number): number {
  // lastIndexOf reads a negative start as 0, where a text opening on a newline has one.
  return offset <= 0 ? 0 : text.lastIndexOf('\n', offset - 1) + 1
}

/** The offset just past the newline ending the line `offset` is on, or the end of the text. */
export function nextLineStart(text: string, offset: number): number {
  const eol = text.indexOf('\n', offset)
  return eol < 0 ? text.length : eol + 1
}

function isBlankLineAt(source: string, start: number): boolean {
  const end = nextLineStart(source, start)
  return BLANK_RE.test(source.slice(start, source[end - 1] === '\n' ? end - 1 : end))
}

/**
 * The edits applied with touching deletions merged (a cut at the end of the
 * file takes the blank lines before it, an import removal may sit right
 * there), and a run of whole lines removed between two blank lines takes one
 * of them, so the gap stays what it was.
 */
export function applyLineEdits(source: string, edits: readonly FileEdit[]): string {
  const merged: FileEdit[] = []
  for (const edit of [...edits].sort((a, b) => a.offset - b.offset)) {
    const last = merged.at(-1)
    const lastEnd = last ? last.offset + last.before.length : 0
    if (last && edit.offset <= lastEnd && last.after === '' && edit.after === '') {
      const end = Math.max(lastEnd, edit.offset + edit.before.length)
      merged[merged.length - 1] = { offset: last.offset, before: source.slice(last.offset, end), after: '' }
    } else {
      merged.push(edit)
    }
  }
  const collapsed = merged.map((edit, i) => {
    const end = edit.offset + edit.before.length
    const wholeLines = edit.after === '' && lineStartOf(source, edit.offset) === edit.offset && source[end - 1] === '\n'
    if (!wholeLines || end >= source.length || !isBlankLineAt(source, end)) return edit
    if (edit.offset > 0 && !isBlankLineAt(source, lineStartOf(source, edit.offset - 1))) return edit
    const next = nextLineStart(source, end)
    if ((merged[i + 1]?.offset ?? Number.POSITIVE_INFINITY) < next) return edit
    return { ...edit, before: source.slice(edit.offset, next) }
  })
  return applyEdits(source, collapsed)
}
