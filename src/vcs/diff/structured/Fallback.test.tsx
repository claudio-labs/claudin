import { expect, test } from 'bun:test'
import { stringWidth } from 'src/terminal/ink/stringWidth.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import { StructuredDiffFallback } from 'src/vcs/diff/structured/Fallback.js'

// The diff with syntax highlighting off. Ink measures a tab as 8 columns and
// this component padded the row as if it were 0, so each tab-indented line
// wrapped into three rows, its marker alone on the second one.

const WIDTH = 60

async function rows(lines: string[]): Promise<string[]> {
  const patch = { oldStart: 1, oldLines: lines.length, newStart: 1, newLines: lines.length, lines }
  const text = await renderToString(<StructuredDiffFallback patch={patch} dim={false} width={WIDTH} />, WIDTH + 10)
  return text.split('\n').filter(row => row !== '')
}

test('a tab-indented line stays on one row, indented as in an Edit', async () => {
  expect((await rows(['+\tone()', '+\t\ttwo()'])).map(row => row.trimEnd())).toEqual([' 1 +  one()', ' 2 +    two()'])
})

test('a changed tab-indented line stays on one row on both sides', async () => {
  const [removed, added, ...rest] = await rows(['-\t\treturn oldName(a, b)', '+\t\treturn newName(a, b)'])
  expect(removed!.trimEnd()).toBe(' 1 -    return oldName(a, b)')
  expect(added!.trimEnd()).toBe(' 1 +    return newName(a, b)')
  expect(rest).toEqual([])
})

test('a long tab-indented line wraps inside the width', async () => {
  const wrapped = await rows(['+\t\tcall("aaaaaaaaaa", "bbbbbbbbbb", "cccccccccc", "dddddddddd")'])
  expect(wrapped.length).toBe(2)
  for (const row of wrapped) expect(stringWidth(row)).toBeLessThanOrEqual(WIDTH)
})
