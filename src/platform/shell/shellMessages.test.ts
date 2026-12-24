import { describe, expect, test } from 'bun:test'
import { commandNotFound, isShellMessage } from 'src/platform/shell/shellMessages.js'

/** The shell's own words, as the Bash tool gets them: the command runs in an eval. */
function say(shell: string, command: string): string {
  const run = Bun.spawnSync([shell, '-c', `eval '${command}'`])
  return `${run.stdout.toString()}${run.stderr.toString()}`.trim()
}

const SHELLS = ['bash', 'zsh', 'sh', 'dash'].filter(name => Bun.which(name) !== null)

describe('commandNotFound', () => {
  for (const shell of SHELLS) {
    test(`names the command ${shell} could not find`, () => {
      expect(commandNotFound(`some output\n${say(shell, 'no-such-x --flag')}\nmore`)).toBe('no-such-x')
    })
  }

  test('reads the forms a script, a function and an interactive shell use', () => {
    expect(commandNotFound('./run.sh: line 12: protoc: command not found')).toBe('protoc')
    expect(commandNotFound('./gen.sh: 2: protoc: not found')).toBe('protoc')
    expect(commandNotFound('-bash: protoc: command not found')).toBe('protoc')
    expect(commandNotFound('/bin/sh: 1: protoc: not found')).toBe('protoc')
    expect(commandNotFound('build:3: command not found: protoc')).toBe('protoc')
    expect(commandNotFound('zsh: command not found: protoc')).toBe('protoc')
  })

  test('is not a tool reporting its own missing file', () => {
    expect(commandNotFound('Error: config.yaml: not found')).toBeNull()
    expect(commandNotFound('ld: library not found for -lssl')).toBeNull()
    expect(commandNotFound('hash: abc: not found')).toBeNull()
  })
})

describe('isShellMessage', () => {
  for (const shell of SHELLS) {
    test(`knows what ${shell} says of itself`, () => {
      for (const command of ['no-such-x', 'echo "${x!y}"', '. /no/such/file']) {
        const line = say(shell, command).split('\n')[0]!
        expect({ line, is: isShellMessage(line) }).toEqual({ line, is: true })
      }
    })
  }

  test('the forms the census and the shell matrix met', () => {
    for (const line of [
      '(eval):1: read-only variable: status',
      '(eval):read:1: bad option: -a',
      '/bin/bash: line 1: 63354 Segmentation fault: 11  ./a.out',
      '/bin/bash: ${v^^}: bad substitution',
      'zsh:1: no matches found: *.zz',
    ]) {
      expect({ line, is: isShellMessage(line) }).toEqual({ line, is: true })
    }
  })

  test('is not a log line whose first word ends in sh', () => {
    for (const line of ['hash: 9f2c', 'refresh: 12 items', 'ssh: connect to host x port 22', 'publish: ok', 'push: 3']) {
      expect({ line, is: isShellMessage(line) }).toEqual({ line, is: false })
    }
  })
})
