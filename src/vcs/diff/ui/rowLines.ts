import type { StructuredPatchHunk } from 'diff'
import type { DiffSegment } from 'src/vcs/diff/ui/types.js'

/**
 * Maps each **rendered** diff row back to the new-file line number it shows, so
 * a visual selection in the pane can be turned into an `@path#La-Lb` mention.
 *
 * Why this is not trivial: `renderDiffRows` hands back opaque ANSI strings from
 * `ColorDiff.render()` with no metadata, and a long source line wraps to
 * several rows. The authoritative numbers live in the segments
 * (`StructuredPatchHunk.newStart` plus the `+`/`-`/` ` prefixes on `lines`), so
 * they come from there; the rendered rows are only asked the much weaker
 * question "does this row start the next logical line, or continue the previous
 * one?", which its gutter answers: the number that line must have, or blank.
 *
 * Fails closed rather than guessing: if the two sides disagree on any row, it
 * returns `null` and the caller disables selection for that file instead of
 * attaching a wrong range.
 *
 * Pure (no React/ink imports) so it is unit-testable — importing the `.tsx`
 * would pull in `ink.js` → the build-time-stubbed analytics module.
 */

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001B\[[0-9;]*m/g
/** A collapsed-gap marker row (`··· 8 lines ────`). */
const GAP_PREFIX = '···'

type LogicalLine = {
  segment: DiffSegment
  /** New-file line number. `null` for a removed (`-`) line or a collapsed gap. */
  newLine: number | null
  /** How its first row starts: the gutter with its number, or the gap marker. */
  opening: string
  /** Columns its wrap continuations leave blank. A gap has no continuation. */
  gutterWidth: number
}

/** The lines of the diff in render order, with the gutter ColorDiff gives each. */
export function logicalLines(segments: DiffSegment[]): LogicalLine[] {
  const out: LogicalLine[] = []
  for (const segment of segments) {
    if (segment.kind === 'gap') {
      out.push({ segment, newLine: null, opening: GAP_PREFIX, gutterWidth: Infinity })
      continue
    }
    const { oldStart, oldLines, newStart, newLines, lines } = segment.hunk
    const lastLine = Math.max(0, oldStart + oldLines - 1, newStart + newLines - 1)
    const digits = String(lastLine).length
    let oldLine = oldStart
    let newLine = newStart
    for (const raw of lines) {
      const removed = raw[0] === '-'
      const number = String(removed ? oldLine : newLine).padStart(digits)
      out.push({
        segment,
        newLine: removed ? null : newLine,
        opening: ` ${number} `,
        gutterWidth: digits + 2,
      })
      // Context advances both cursors.
      if (raw[0] !== '+') oldLine += 1
      if (!removed) newLine += 1
    }
  }
  return out
}

/**
 * Index of the logical line each rendered row shows, or `null` when the rows
 * are not those of the segments. What a wrapped line goes on with, such as a
 * number, is past its gutter and does not count.
 */
function lineOfEachRow(lines: LogicalLine[], rows: string[]): number[] | null {
  const shown: number[] = []
  let current = -1
  for (const row of rows) {
    const plain = row.replace(ANSI_RE, '')
    const above = lines[current]
    const next = lines[current + 1]
    if (next && plain.startsWith(next.opening)) current += 1
    else if (!above || plain.slice(0, above.gutterWidth).trim() !== '') return null
    shown.push(current)
  }
  return current === lines.length - 1 ? shown : null
}

/**
 * `rows[i]` → new-file line number, or `null` for a wrap continuation, a
 * removed line or a gap marker. `null` overall when the rendered rows and the
 * segments disagree.
 */
export function buildRowLineIndex(
  segments: DiffSegment[],
  rows: string[],
): (number | null)[] | null {
  const lines = logicalLines(segments)
  const shown = lineOfEachRow(lines, rows)
  if (shown === null) return null
  return shown.map((line, row) => (line === shown[row - 1] ? null : lines[line]!.newLine))
}

/**
 * New-file line range covered by rendered rows `from..to` (inclusive), or
 * `null` when the selection has no new-file lines at all (a block of pure
 * deletions, or only gap markers).
 */
export function selectionRange(
  index: (number | null)[],
  from: number,
  to: number,
): { start: number; end: number } | null {
  const lo = Math.max(0, Math.min(from, to))
  const hi = Math.min(index.length - 1, Math.max(from, to))
  let start: number | null = null
  let end: number | null = null
  for (let i = lo; i <= hi; i++) {
    const line = index[i]
    if (line == null) continue
    if (start === null || line < start) start = line
    if (end === null || line > end) end = line
  }
  return start === null || end === null ? null : { start, end }
}

export type ScreenRowSpan = {
  /** Absolute screen row of the pane's FIRST content row (border excluded). */
  firstContentRow: number
  /** Content rows the pane shows. */
  height: number
  /** Index into `diffRows` of the row drawn at `firstContentRow`. */
  scrollOffset: number
  /** The selection's endpoints, in absolute screen rows, in any order. */
  fromRow: number
  toRow: number
}

/**
 * New-file line range for a selection expressed in ABSOLUTE SCREEN rows — what
 * a mouse drag gives us, as opposed to the rendered-row indices `v` works in.
 *
 * The screen rows are clipped to the pane first, so a drag that runs off the
 * top or bottom attaches the part that was actually over the diff instead of
 * nothing. Returns null when the drag never overlapped the pane at all, or
 * when the rows it covered carry no new-file lines (pure deletions).
 */
export function rangeFromScreenRows(
  index: (number | null)[],
  { firstContentRow, height, scrollOffset, fromRow, toRow }: ScreenRowSpan,
): { start: number; end: number } | null {
  const lastContentRow = firstContentRow + height - 1
  const lo = Math.max(firstContentRow, Math.min(fromRow, toRow))
  const hi = Math.min(lastContentRow, Math.max(fromRow, toRow))
  if (lo > hi) return null
  return selectionRange(
    index,
    scrollOffset + (lo - firstContentRow),
    scrollOffset + (hi - firstContentRow),
  )
}

/**
 * The hunk segment rendered row `row` belongs to — what `x` in /diff reverts.
 * A wrap continuation belongs to the line it continues; a collapsed-gap marker
 * belongs to no hunk. `null` too when the rows and the segments disagree, the
 * same fail-closed rule `buildRowLineIndex` follows.
 */
export function hunkAtRow(
  segments: DiffSegment[],
  rows: string[],
  row: number,
): StructuredPatchHunk | null {
  const lines = logicalLines(segments)
  const line = lineOfEachRow(lines, rows)?.[row]
  const segment = line === undefined ? undefined : lines[line]!.segment
  return segment?.kind === 'hunk' ? segment.hunk : null
}
