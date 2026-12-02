// E1 of the 2026-11-29..12-01 census, Bash side: a command whose non-zero exit
// IS the answer ("nothing matched", "they differ", "not set") was reported as
// a tool error — 31 Bash results since 09-01, and an error result makes the
// response chain skip the sibling calls. Each `census 12-01 E1` test is red on
// main; each `E1 control` pins an exit that must stay an error, or a leniency
// that must stay.
import { describe, expect, test } from 'bun:test'

import { interpretCommandResult } from 'src/tools/BashTool/commandSemantics.js'

const isError = (command: string, exitCode: number, stdout = '') =>
  interpretCommandResult(command, exitCode, stdout, '').isError

describe('E1 a no-match exit is an answer, not an error', () => {
  test('census 12-01 E1: pgrep exit 1 (no process matched) is not an error', () => {
    expect(isError("pgrep -a -f '(^|/)(cargo|rustc|clippy-driver)( |$)'", 1)).toBe(false)
  })

  test('census 12-01 E1: printenv exit 1 (a named variable is unset) is not an error', () => {
    expect(isError('printenv CI JOBS CARGO_BUILD_JOBS RUST_TEST_THREADS', 1)).toBe(false)
  })

  test('census 12-01 E1: which exit N (N of the names are missing) is not an error', () => {
    expect(isError('which python3.12 python3 uv pyenv virtualenv', 3, '/usr/bin/python3\n')).toBe(false)
  })

  test('census 12-01 E1: `diff <(…) <(…)` exit 1 is "they differ", not an error', () => {
    expect(isError('diff <(ls /tmp/a) <(ls /tmp/b)', 1, '1c1\n< x\n---\n> y\n')).toBe(false)
  })

  test('census 12-01 E1: `diff a b && echo same` exit 1 is diff\'s answer, not an error', () => {
    expect(isError('diff /tmp/a /tmp/b && echo same', 1, '1c1\n< x\n---\n> y\n')).toBe(false)
  })

  test('census 12-01 E1: `[ -f x ] && echo yes` exit 1 is a false test, not an error', () => {
    expect(isError('[ -f /tmp/nope ] && echo yes', 1)).toBe(false)
  })

  test('E1 control: grep exit 1 is "No matches found"; exit 2 stays an error', () => {
    expect(interpretCommandResult('grep foo f', 1, '', '')).toEqual({ isError: false, message: 'No matches found' })
    expect(isError('grep foo f', 2)).toBe(true)
  })

  test('E1 control: exit 2 of pgrep, printenv and diff, and a failing write chain, stay errors', () => {
    expect(isError('pgrep --bogus', 2)).toBe(true)
    expect(isError('printenv --bogus', 2)).toBe(true)
    expect(isError('diff /tmp/a /tmp/missing', 2)).toBe(true)
    expect(isError('cd /x && rm y', 1)).toBe(true)
  })

  test('E1 control: a mixed chain ending in grep stays lenient', () => {
    expect(isError('cd src && grep -rn needle .', 1)).toBe(false)
  })
})
