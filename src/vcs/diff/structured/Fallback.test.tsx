import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import { stringWidth } from 'src/terminal/ink/stringWidth.js'
import { renderToAnsiString, renderToString } from 'src/terminal/render/staticRender.js'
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

test('names lined up with tabs stay lined up under an indentation', async () => {
  const [short, long] = await rows(['+\tint\ta;', '+\tstruct\tb;'])
  expect(short!.indexOf('a;')).toBe(long!.indexOf('b;'))
})

// Word by word there is nothing to draw on the empty side, but it is a line too.
test.each([
  ['loses its spaces', '-    ', '+'],
  ['gets spaces', '-', '+    '],
  ['loses a tab', '-\t', '+'],
])('a blank line that %s is drawn on both sides', async (_, removed, added) => {
  expect((await rows([removed, added])).map(row => row.trimEnd())).toEqual([' 1 -', ' 1 +'])
})

describe('with colors', () => {
  const savedLevel = chalk.level
  beforeAll(() => {
    chalk.level = 3
  })
  afterAll(() => {
    chalk.level = savedLevel
  })

  test.each(['call(one, two)', '}'])('a tab that became two spaces is marked before %s', async code => {
    const patch = { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`-\t${code}`, `+  ${code}`] }
    const ansi = await renderToAnsiString(<StructuredDiffFallback patch={patch} dim={false} width={WIDTH} />, WIDTH + 10)
    const backgrounds = ansi.split('\n').filter(row => row.includes(code)).map(row => new Set(row.match(/\x1b\[48;[\d;]+m/g)).size)
    // The line's own background, and the changed indentation's.
    expect(backgrounds).toEqual([2, 2])
  })
})
