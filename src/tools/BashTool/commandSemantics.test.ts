import { describe, expect, test } from 'bun:test'
import { interpretCommandResult } from 'src/tools/BashTool/commandSemantics.js'

// Pins the exit-code reading BashTool.tsx applies to every command. The table
// rows, the "last segment decides" rule and the default are the whole surface;
// stdout/stderr are accepted but read by no rule today.

const ok = { isError: false, message: undefined }
const failed = (code: number) => ({
  isError: true,
  message: `Command failed with exit code ${code}`,
})

function read(command: string, exitCode: number, stdout = '', stderr = '') {
  return interpretCommandResult(command, exitCode, stdout, stderr)
}

describe('default semantic (a command with no table row)', () => {
  test('exit 0 is success with no message', () => {
    expect(read('ls -la', 0)).toStrictEqual(ok)
  })

  test('any non-zero exit is an error naming the code', () => {
    expect(read('ls nope', 1)).toStrictEqual(failed(1))
    expect(read('ls nope', 2)).toStrictEqual(failed(2))
    expect(read('make', 127)).toStrictEqual(failed(127))
    expect(read('sleep 9', 130)).toStrictEqual(failed(130))
  })

  test('an empty command falls to the default', () => {
    expect(read('', 0)).toStrictEqual(ok)
    expect(read('', 1)).toStrictEqual(failed(1))
  })

  test('the table is matched by exact name, not by path or case', () => {
    expect(read('/usr/bin/grep x f', 1)).toStrictEqual(failed(1))
    expect(read('GREP x f', 1)).toStrictEqual(failed(1))
    expect(read('egrep x f', 1)).toStrictEqual(failed(1))
  })
})

describe('table rows', () => {
  const rows: Array<[string, string, string]> = [
    ['grep', 'grep -n foo src/a.ts', 'No matches found'],
    ['rg', 'rg foo src', 'No matches found'],
    ['find', 'find / -name x', 'Some directories were inaccessible'],
    ['diff', 'diff a.txt b.txt', 'Files differ'],
    ['test', 'test -f missing', 'Condition is false'],
    ['[', '[ -f missing ]', 'Condition is false'],
  ]

  for (const [name, command, oneMessage] of rows) {
    describe(name, () => {
      test('exit 0 is success with no message', () => {
        expect(read(command, 0)).toStrictEqual(ok)
      })

      test(`exit 1 is an answer: "${oneMessage}"`, () => {
        expect(read(command, 1)).toStrictEqual({
          isError: false,
          message: oneMessage,
        })
      })

      test('exit 2 and above are errors with no message', () => {
        expect(read(command, 2)).toStrictEqual({
          isError: true,
          message: undefined,
        })
        expect(read(command, 3)).toStrictEqual({
          isError: true,
          message: undefined,
        })
        expect(read(command, 130)).toStrictEqual({
          isError: true,
          message: undefined,
        })
      })
    })
  }

  test('wc, head, tail and cat have no row and use the default', () => {
    for (const command of ['wc -l f', 'head -5 f', 'tail f', 'cat f']) {
      expect(read(command, 0)).toStrictEqual(ok)
      expect(read(command, 1)).toStrictEqual(failed(1))
    }
  })

  test('pgrep has no row: exit 1 is an error', () => {
    // changes with the 12-01 census fix (E1)
    expect(read('pgrep -f nothing-running', 1)).toStrictEqual(failed(1))
  })

  test('printenv has no row: exit 1 is an error', () => {
    // changes with the 12-01 census fix (E1)
    expect(read('printenv NOPE', 1)).toStrictEqual(failed(1))
  })

  test('which has no row: exit 1 is an error', () => {
    // changes with the 12-01 census fix (E1)
    expect(read('which nope-binary', 1)).toStrictEqual(failed(1))
  })
})

describe('the last segment decides', () => {
  test('a pipeline ending in grep reads grep semantics', () => {
    expect(read('cat f | grep x', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
  })

  test('a pipeline starting with grep reads its last command', () => {
    expect(read('grep x f | wc -l', 1)).toStrictEqual(failed(1))
  })

  test('&&, || and ; chains read their last command', () => {
    expect(read('cd src && grep -r x .', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
    expect(read('false || diff a b', 1)).toStrictEqual({
      isError: false,
      message: 'Files differ',
    })
    expect(read('grep x f; ls', 1)).toStrictEqual(failed(1))
  })

  test('a trailing echo after diff takes the default', () => {
    // changes with the 12-01 census fix (E1)
    expect(read('diff a b && echo same', 1)).toStrictEqual(failed(1))
  })

  test('diff over process substitutions takes the default', () => {
    // changes with the 12-01 census fix (E1)
    expect(read('diff <(sort a) <(sort b)', 1)).toStrictEqual(failed(1))
  })

  test('leading whitespace and a stripped redirect keep the command', () => {
    expect(read('   grep x f', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
    expect(read('grep x f 2>/dev/null', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
    expect(read('rg x 2>&1', 1)).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
  })

  test('a leading env assignment hides the command from the table', () => {
    expect(read('LC_ALL=C grep x f', 1)).toStrictEqual(failed(1))
  })
})

describe('stdout and stderr', () => {
  test('are not read by any rule', () => {
    expect(read('grep x f', 1, 'x', 'grep: f: No such file')).toStrictEqual({
      isError: false,
      message: 'No matches found',
    })
    expect(read('ls', 0, '', 'error: boom')).toStrictEqual(ok)
    expect(read('ls', 1, 'all good', '')).toStrictEqual(failed(1))
  })
})

describe('result shape', () => {
  test('carries exactly isError and message', () => {
    expect(Object.keys(read('grep x f', 1)).sort()).toEqual([
      'isError',
      'message',
    ])
    expect(Object.keys(read('ls', 0)).sort()).toEqual(['isError', 'message'])
  })
})
