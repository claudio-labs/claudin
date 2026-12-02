import { describe, expect, test } from 'bun:test'
import { interpretCommandResult, isQueryAnswer } from 'src/tools/BashTool/commandSemantics.js'

// The tokenizer splits words only at a newline, so on a multi-line command two
// words in a row are two commands. A word right after a substitution's `)` is
// not in a row with a word: on its own line it is still that command's
// argument. A newline after an operator comes back glued to the next word as
// the tokenizer's placeholder, which used to stand in for the command's name.
const isError = (command: string, code: number) => interpretCommandResult(command, code, '', '').isError

describe('exit semantics on a multi-line command', () => {
  test('diff <(…) file after a cd line reads diff semantics, as it does on one line', () => {
    expect(isError('diff <(sort a) b.txt', 1)).toBe(false)
    expect(isError('cd d\ndiff <(sort a) b.txt', 1)).toBe(false)
  })

  test('grep $(…) path after a cd line is grep no-match, not a failure', () => {
    expect(isError('grep -rn $(cat pat) src', 1)).toBe(false)
    expect(isError('cd d\ngrep -rn $(cat pat) src', 1)).toBe(false)
    expect(isQueryAnswer('cd d\ngrep -rn $(cat pat) src', 1)).toBe(true)
  })

  test('a command on the line after a substitution is a command of its own', () => {
    expect(isError('x=$(date)\ngrep y f', 1)).toBe(false)
    expect(isQueryAnswer('x=$(date)\ngrep y f', 1)).toBe(true)
    expect(isError('diff <(sort a) <(sort b)\nls', 1)).toBe(true)
  })

  test('a command on the line after an operator keeps that operator', () => {
    expect(isError('cd d &&\ngrep x f', 1)).toBe(false)
    // `&&` then an `echo` that cannot fail: diff's status is the line's.
    expect(isError('diff a b &&\necho same', 1)).toBe(false)
    expect(isError('grep x f ||\nls', 1)).toBe(true)
  })
})
