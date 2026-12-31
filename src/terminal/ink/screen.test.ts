import { describe, expect, test } from 'bun:test'

import {
  CellWidth,
  CharPool,
  createScreen,
  diffEach,
  firstDifferentRow,
  HyperlinkPool,
  markNoSelectRegion,
  resetScreen,
  rowAfterLastDifferent,
  type Screen,
  sameRows,
  setCellAt,
  StylePool,
} from 'src/terminal/ink/screen.ts'

function makeScreen(width: number, lines: string[]) {
  const stylePool = new StylePool()
  const charPool = new CharPool()
  const hyperlinkPool = new HyperlinkPool()
  const screen = createScreen(
    width,
    lines.length,
    stylePool,
    charPool,
    hyperlinkPool,
  )
  for (const [y, line] of lines.entries()) {
    for (const [x, char] of [...line].entries()) {
      setCellAt(screen, x, y, {
        char,
        styleId: stylePool.none,
        width: CellWidth.Narrow,
        hyperlink: undefined,
      })
    }
  }
  // Reset the damage accrued while populating, then mark only the cells that
  // actually changed — this mirrors the production frame where damage tracks
  // the WRITTEN region of `next`, not the cells that `prev` left behind.
  screen.damage = undefined
  return screen
}

// Regression for the stale-character bug: a row shrinks at constant terminal
// width (e.g. a task-list row whose owner/spinner suffix vanishes, or a wide
// tool-output row replaced by a shorter task row). The damage region only
// covers the left portion that changed value, so the right-hand columns the
// text vacated must still be diffed and emitted as removals to be cleared.
test('diffEach emits removals for cells vacated by a shrinking row at constant width', () => {
  const width = 20
  const prev = makeScreen(width, ['task open (@owner)x'])
  const next = makeScreen(width, ['task open'])

  // Simulate a narrow damage region that only spans the leftmost changed cell,
  // as render-node-to-output would record when content shrinks.
  next.damage = { x: 0, y: 0, width: 1, height: 1 }

  // Columns the text vacated must be VISITED by the diff (prev had a glyph,
  // next is empty) so the renderer can overwrite them with spaces. Before the
  // fix the narrow damage region clipped the scan and these were never seen.
  const clearedXs: number[] = []
  diffEach(prev, next, (x, _y, removed, added) => {
    if (removed && removed.char !== ' ' && added && added.char === ' ') {
      clearedXs.push(x)
    }
  })

  // Every column holding the vacated '(@owner)x' suffix must be visited,
  // including the trailing 'x' at the far right of the old row.
  for (let x = 'task open '.length; x < 'task open (@owner)x'.length; x++) {
    expect(clearedXs).toContain(x)
  }
})

// Regression for the orphan-row bug: a whole subtree (the AskUserQuestion
// permission dialog) unmounts and nothing reflows into its rectangle. The
// vacated rows fall entirely outside `next.damage`'s Y-range, so the diff
// never visited them and glyphs from the old navigation bar ("S … →" from
// "← Submit →") stayed painted on the terminal above the status bar.
test('diffEach emits removals for rows vacated by an unmounted subtree at constant width', () => {
  const width = 20
  const prev = makeScreen(width, [
    'task open',
    '',
    '   S        ->   ',
    '',
    'status bar',
  ])
  const next = makeScreen(width, [
    'task open',
    '',
    '',
    '',
    'status bar',
  ])

  // Render-node-to-output only records damage for cells WRITTEN to next, and
  // the unmount produced no new content for row 2 — so damage sits elsewhere.
  next.damage = { x: 0, y: 0, width: 1, height: 1 }

  const clearedXs: number[] = []
  diffEach(prev, next, (x, y, removed, added) => {
    if (y === 2 && removed && removed.char !== ' ' && (!added || added.char === ' ')) {
      clearedXs.push(x)
    }
  })

  // Every non-empty column of the orphaned row must be visited so the
  // renderer can overwrite it with spaces.
  for (const x of [3, 12, 13]) {
    expect(clearedXs).toContain(x)
  }
})

// Rows are compared by the block, with a memcmp over the bytes of 32 of them:
// the rows beside a block's edge are the ones to get wrong.
describe('comparing rows by the block', () => {
  const WIDTH = 12
  const HEIGHT = 100
  const EDGES = [0, 1, 31, 32, 33, 63, 64, 99]

  const styles = new StylePool()
  const chars = new CharPool()
  const links = new HyperlinkPool()
  const put = (screen: Screen, x: number, y: number, char: string) =>
    setCellAt(screen, x, y, { char, styleId: styles.none, width: CellWidth.Narrow, hyperlink: undefined })
  const tall = (height = HEIGHT, width = WIDTH): Screen => {
    const screen = createScreen(width, height, styles, chars, links)
    for (let y = 0; y < height; y++) put(screen, 0, y, String(y % 10))
    return screen
  }

  const CHANGES: [string, (screen: Screen, y: number) => void][] = [
    ['the glyph in the last column', (screen, y) => put(screen, WIDTH - 1, y, '!')],
    ['the soft-wrap mark', (screen, y) => { screen.softWrap[y] = 3 }],
    ['the no-select mark', (screen, y) => markNoSelectRegion(screen, WIDTH - 1, y, 1, 1)],
  ]

  test.each(CHANGES)('%s of one row is found from either side', (_, change) => {
    for (const y of EDGES) {
      const next = tall()
      change(next, y)
      const prev = tall()

      expect(firstDifferentRow(prev, next, 0, HEIGHT)).toBe(y)
      expect(rowAfterLastDifferent(prev, next, 0, HEIGHT)).toBe(y + 1)
      // Every other row is alike, so each scan runs to its own end.
      expect(firstDifferentRow(prev, next, 0, y)).toBe(y)
      expect(firstDifferentRow(prev, next, y + 1, HEIGHT)).toBe(HEIGHT)
      expect(rowAfterLastDifferent(prev, next, 0, y)).toBe(0)
      expect(rowAfterLastDifferent(prev, next, y + 1, HEIGHT)).toBe(y + 1)
    }
  })

  test('of two changes in one block, each scan stops at its own', () => {
    const next = tall()
    put(next, 0, 40, '!')
    put(next, 0, 45, '!')

    expect(firstDifferentRow(tall(), next, 7, HEIGHT)).toBe(40)
    expect(rowAfterLastDifferent(tall(), next, 7, HEIGHT)).toBe(46)
    // Neither looks past its range, though both changes are within a block of it.
    expect(firstDifferentRow(tall(), next, 30, 38)).toBe(38)
    expect(rowAfterLastDifferent(tall(), next, 50, 60)).toBe(50)
  })

  test('a row is compared with one at another height', () => {
    const [prev, next] = [tall(), tall()]

    expect(sameRows(prev, next, 13, 3)).toBe(true)
    expect(sameRows(prev, next, 13, 3, 20)).toBe(true)
    expect(sameRows(prev, next, 13, 4)).toBe(false)
  })

  test('screens of two widths have no row alike', () => {
    expect(firstDifferentRow(tall(), tall(HEIGHT, WIDTH + 1), 0, HEIGHT)).toBe(0)
    expect(rowAfterLastDifferent(tall(), tall(HEIGHT, WIDTH + 1), 0, HEIGHT)).toBe(HEIGHT)
  })

  test('a screen that outgrew its buffers is read from the new ones', () => {
    const next = tall(2)
    expect(firstDifferentRow(tall(2), next, 0, 2)).toBe(2)

    resetScreen(next, WIDTH, HEIGHT)
    put(next, 0, 70, '!')

    expect(firstDifferentRow(createScreen(WIDTH, HEIGHT, styles, chars, links), next, 0, HEIGHT)).toBe(70)
  })

  test('diffEach visits the changed rows, and the rows only one screen has', () => {
    const visited = (prev: Screen, next: Screen): number[] => {
      const rows = new Set<number>()
      diffEach(prev, next, (_x, y) => { rows.add(y) })
      return [...rows]
    }
    const changed = tall()
    changed.damage = undefined
    for (const y of EDGES) put(changed, 3, y, '!')

    expect(visited(tall(), changed)).toEqual(EDGES)
    expect(visited(tall(70), tall(73))).toEqual([70, 71, 72])
    expect(visited(tall(73), tall(70))).toEqual([70, 71, 72])
  })
})
