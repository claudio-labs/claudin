import { expect, spyOn, test } from 'bun:test'
import { ColorDiff } from 'src/native-ts/color-diff/index.js'
import { renderDiffRows } from 'src/vcs/diff/ui/DiffPane.js'

const OPTIONS = { filePath: 'a.txt', firstLine: null, width: 80, theme: 'dark' }
const HUNK = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [' a'] }

// Passed to one call as its arguments, the rows of a long file crashed the app:
// `a` on 200,000 lines did it. Node takes about 100,000 and Bun under a million.
test('a hunk can have any number of rows', () => {
  const render = spyOn(ColorDiff.prototype, 'render').mockReturnValue(Array(1_000_000).fill('row'))
  try {
    expect(renderDiffRows([{ kind: 'hunk', hunk: HUNK }], OPTIONS)).toHaveLength(1_000_000)
  } finally {
    render.mockRestore()
  }
})
