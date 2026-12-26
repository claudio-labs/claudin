import { expect, test } from 'bun:test'
import { lastLineOf } from 'src/shared/text/lastLine.js'

test('the last line with text in it, without its colours', () => {
  expect(lastLineOf('one\n\u001b[32mtwo\u001b[39m\n\n')).toBe('two')
  expect(lastLineOf('\n  \n')).toBeUndefined()
  expect(lastLineOf(undefined)).toBeUndefined()
})

test('a progress bar rewriting its line shows where it is now', () => {
  expect(lastLineOf('Downloading\n10%\r55%\r')).toBe('55%')
})

test('a page on one line is cut', () => {
  expect(lastLineOf('x'.repeat(5000))).toHaveLength(300)
})
