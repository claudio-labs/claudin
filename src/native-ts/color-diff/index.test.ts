import { describe, test, expect } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { ColorDiff, ColorFile, getSyntaxTheme } from 'src/native-ts/color-diff/index.js'
import { stringWidth } from 'src/terminal/ink/stringWidth.js'

const hunk = {
  oldStart: 1,
  newStart: 1,
  oldLines: 1,
  newLines: 1,
  lines: ['+const greeting = "hello";'],
}

function render(theme: string): string {
  return (new ColorDiff(hunk, null, 'demo.js').render(theme, 120, false) ?? []).join('\n')
}

test("'terminal' theme renders like an ANSI theme (terminal-default bg)", () => {
  const out = render('terminal')
  // ANSI path uses terminal-default backgrounds, never truecolor rgb bg fills
  expect(out.includes('48;2;')).toBe(false)
  // And no forced light/dark rgb diff line backgrounds
  expect(out.includes('220;255;220')).toBe(false)
  expect(out.includes('2;40;0')).toBe(false)
})

test("getSyntaxTheme routes 'terminal' to the ansi syntax theme", () => {
  expect(getSyntaxTheme('terminal').theme).toBe('ansi')
})

// A Patch, a Refactor and /diff hand the file's own tabs over; an Edit has
// already turned the leading ones into spaces. stringWidth counts a tab as 0
// columns, so a Go file overflowed the width it was wrapped to: the end of
// every long line was cut and the indentation had no background.
describe('tabs', () => {
  const WIDTH = 40
  // ` 1 +`: line number, its two spaces, the marker.
  const GUTTER = 4

  function diffRows(lines: string[]): string[] {
    const patch = { oldStart: 1, oldLines: lines.length, newStart: 1, newLines: lines.length, lines }
    return new ColorDiff(patch, null, 'main.go').render('dark', WIDTH, false) ?? []
  }

  const shown = (rows: string[]) => rows.map(row => stripAnsi(row))

  test('a tab-indented line fills exactly the width it is wrapped to', () => {
    const rows = shown(diffRows(['+\t\tshort()', '+\t\t\tcall("one", "two", "three", "four", "five")', '-\tgone()']))
    expect(rows.map(row => stringWidth(row))).toEqual(rows.map(() => WIDTH))
    expect(rows.join('')).not.toContain('\t')
  })

  test('an indenting tab takes two columns, as in an Edit', () => {
    const [one, two] = shown(diffRows(['+\tone()', '+\t\ttwo()']))
    expect(one!.slice(GUTTER)).toStartWith('  one()')
    expect(two!.slice(GUTTER)).toStartWith('    two()')
  })

  test('a tab after text goes to the next 8-column stop, so columns stay aligned', () => {
    const [short, long, wide] = shown(diffRows(['+CC\t= gcc', '+CFLAGS\t= -O2', '+\u4f60\u597d\t= cjk']))
    expect(short!.slice(GUTTER).indexOf('=')).toBe(8)
    expect(long!.slice(GUTTER).indexOf('=')).toBe(8)
    expect(stringWidth(wide!.slice(GUTTER, wide!.indexOf('=')))).toBe(8)
  })

  test('names lined up with tabs stay lined up under an indentation', () => {
    // As the file has it, and as an Edit's patch does.
    for (const indent of ['\t', '  ']) {
      const [short, long] = shown(diffRows([`+${indent}int\ta;`, `+${indent}struct\tb;`]))
      expect(short!.indexOf('a;')).toBe(long!.indexOf('b;'))
    }
  })

  // Both sides are drawn alike, so the highlight is all there is to see. The
  // short line is mostly spacing, more than a changed word may take.
  test.each(['call(one, two)', '}'])('a tab that became two spaces is highlighted before %s', code => {
    const rows = diffRows([`-\t${code}`, `+  ${code}`])
    // The indentation is a block of its own, on the changed-word background.
    for (const row of rows) expect(row).toMatch(/\x1b\[48;[\d;]+m {2}\x1b\[/)
  })

  test('a tab stop is counted on the whole text, however the highlight cuts it', () => {
    // The changed word ends inside the emoji: skin tones differ.
    const [before, after] = shown(diffRows(['-ok \u{1F44D}\u{1F3FB}\t= a', '+ok \u{1F44D}\u{1F3FF}\t= a']))
    expect(before!.slice(GUTTER)).toStartWith('ok \u{1F44D}\u{1F3FB}   = a')
    expect(after!.slice(GUTTER)).toStartWith('ok \u{1F44D}\u{1F3FF}   = a')
  })

  test('a whole file is drawn the same way', () => {
    const code = 'call("one", "two", "three", "four", "five")'
    const rows = shown(new ColorFile(`func main() {\n\t\t${code}\n}\n`, 'main.go').render('dark', WIDTH, false) ?? [])
    const body = rows.slice(1, -1).map(row => row.slice(GUTTER - 1))
    expect(body[0]).toStartWith('    call(')
    expect(body.join('').trim()).toBe(code)
    for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(WIDTH)
  })
})
