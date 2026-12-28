// `x` in /diff reverts the hunk of the row the cursor is on, so a row that is
// counted wrong reverts another one. A wrapped line that goes on with a number
// used to read as a new line, and turned the mapping off for the whole file.
import { describe, expect, test } from 'bun:test'
import type { StructuredPatchHunk } from 'diff'
import { buildDiffRenderModel } from 'src/vcs/diff/ui/collapse.js'
import { renderDiffRows } from 'src/vcs/diff/ui/DiffPane.js'
import { buildRowLineIndex, hunkAtRow } from 'src/vcs/diff/ui/rowLines.js'
import type { DiffSegment } from 'src/vcs/diff/ui/types.js'

const hunkA: StructuredPatchHunk = {
  oldStart: 10,
  oldLines: 2,
  newStart: 10,
  newLines: 2,
  // A context line long enough to wrap, whose continuation starts with "42 ".
  lines: [` ${'x'.repeat(34)} 42 items are kept in the buffer`, '-old', '+new'],
}
const hunkB: StructuredPatchHunk = {
  oldStart: 40,
  oldLines: 1,
  newStart: 40,
  newLines: 1,
  lines: ['-b', '+c'],
}
const segments: DiffSegment[] = [
  { kind: 'hunk', hunk: hunkA },
  { kind: 'gap', id: 'g', startLine: 12, lineCount: 28 },
  { kind: 'hunk', hunk: hunkB },
]

const render = (of: DiffSegment[], width: number) =>
  renderDiffRows(of, { filePath: 'a.txt', firstLine: null, fileContent: undefined, width, theme: 'dark' })

describe('a wrapped context line that goes on with a number', () => {
  const rows = render(segments, 40)

  test('the number is not taken for a line number', () => {
    // hunk A: the long line on two rows, -old, +new; the gap; hunk B: -b, +c.
    expect(buildRowLineIndex(segments, rows)).toEqual([10, null, null, 11, null, null, 40])
  })

  test('every row names the hunk it is in, and the gap none', () => {
    expect(rows.map((_, row) => hunkAtRow(segments, rows, row))).toEqual([
      hunkA, hunkA, hunkA, hunkA, null, hunkB, hunkB,
    ])
  })

  test('rows that do not match the segments still name nothing', () => {
    const missing = rows.filter((_, row) => row !== 2)
    expect(buildRowLineIndex(segments, missing)).toBeNull()
    expect(missing.map((_, row) => hunkAtRow(segments, missing, row))).toEqual(missing.map(() => null))
  })
})

test('a table of numbers separated by tabs maps every row, wrapped or not', () => {
  const numbers = (from: number) => Array.from({ length: 16 }, (_, i) => String(from + i)).join('\t')
  const table: StructuredPatchHunk = {
    oldStart: 98,
    oldLines: 3,
    newStart: 98,
    newLines: 4,
    lines: [` ${numbers(100)}`, ` ${numbers(200)}`, `+${numbers(300)}`, ` ${numbers(400)}`],
  }
  const of: DiffSegment[] = [{ kind: 'hunk', hunk: table }]
  const rows = render(of, 60)
  expect(rows.length).toBeGreaterThan(4)
  const index = buildRowLineIndex(of, rows)
  expect(index?.filter(line => line !== null)).toEqual([98, 99, 100, 101])
  expect(rows.map((_, row) => hunkAtRow(of, rows, row))).toEqual(rows.map(() => table))
})

test('a hunk far below a gap, with much longer line numbers, is still read', () => {
  const at = (line: number): StructuredPatchHunk => ({ oldStart: line, oldLines: 1, newStart: line, newLines: 1, lines: ['-old', '+new'] })
  const of: DiffSegment[] = [
    { kind: 'hunk', hunk: at(9) },
    { kind: 'gap', id: 'g', startLine: 10, lineCount: 9_990 },
    { kind: 'hunk', hunk: at(10_000) },
  ]
  expect(buildRowLineIndex(of, render(of, 60))).toEqual([null, 9, null, null, 10_000])
})

// `a` opens every gap. The hunk of lines 1 to 6 has a gutter for one digit, and
// the rest of the file, right under it, one for four.
describe('a file of 1,000 lines, edited at line 3 and open to the end', () => {
  const edited = (line6 = 'line 6'): StructuredPatchHunk => ({
    oldStart: 1,
    oldLines: 6,
    newStart: 1,
    newLines: 6,
    lines: [' line 1', ' line 2', '-was 3', '+line 3', ' line 4', ' line 5', ` ${line6}`],
  })
  const open = (hunk: StructuredPatchHunk, line7 = 'line 7') => {
    const file = Array.from({ length: 1000 }, (_, i) => (i === 6 ? line7 : `line ${i + 1}`))
    return buildDiffRenderModel([hunk], file.join('\n'), new Map(), true)
  }
  const hunkOfEachRow = (of: DiffSegment[], rows: string[]) =>
    rows.map((_, row) => {
      const hunk = hunkAtRow(of, rows, row)
      return hunk && of.findIndex(segment => segment.kind === 'hunk' && segment.hunk === hunk)
    })

  test('every line is mapped', () => {
    const of = open(edited())
    const rows = render(of, 40)
    expect(buildRowLineIndex(of, rows)?.filter(line => line !== null)).toEqual(rows.slice(1).map((_, i) => i + 1))
    expect(hunkOfEachRow(of, rows)).toEqual(rows.map((_, row) => (row < 7 ? 0 : 1)))
  })

  test('a wrapped line that goes on like a gap marker names its own hunk', () => {
    const of = open(edited(), `${'x'.repeat(33)} ··· and the rest`)
    const rows = render(of, 40)
    expect(rows).toHaveLength(1002)
    expect(hunkOfEachRow(of, rows)).toEqual(rows.map((_, row) => (row < 7 ? 0 : 1)))
  })

  // `    7 more` can be line 7 or the rest of line 6. The row that has to come
  // after it tells, and then nothing is mapped.
  test('a wrapped line that goes on exactly like the next one names nothing', () => {
    const of = open(edited(`${'x'.repeat(35)} 7 more`))
    const rows = render(of, 40)
    expect(rows).toHaveLength(1002)
    expect(buildRowLineIndex(of, rows)).toBeNull()
    expect(hunkOfEachRow(of, rows)).toEqual(rows.map(() => null))
  })
})
