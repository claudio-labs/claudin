import { afterEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { existsSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { parsePipeStatus, pipeStatusCapture, rearrangePipeCommand } from 'src/platform/bash/bashPipeCommand.js'

// What the provider hands to `eval` for a piped command (bashProvider.ts). The
// end-to-end cases — the census commands, run through a real bash — are in
// src/platform/shell/bashProvider.test.ts; these pin the quoting itself.

const evalIn = (quoted: string, env: Record<string, string> = {}) =>
  spawnSync('bash', ['-c', `eval ${quoted}`], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })

describe('rearrangePipeCommand', () => {
  test('sends the command byte for byte, single-quoted, with the redirect on eval', () => {
    expect(rearrangePipeCommand('ls ~/.cache | wc -l')).toBe("'ls ~/.cache | wc -l' < /dev/null")
  })

  test("closes and reopens around an embedded single quote, so ! stays a !", () => {
    const quoted = rearrangePipeCommand("echo 'select(.a != .b)' | cat")
    expect(quoted).toBe(`'echo '"'"'select(.a != .b)'"'"' | cat' < /dev/null`)
    expect(evalIn(quoted).stdout).toBe('select(.a != .b)\n')
  })

  test('bash expands what the command asks for: ~, braces, globs and variables', () => {
    const out = evalIn(rearrangePipeCommand('echo ~ {a,b} $GREETING | cat'), {
      HOME: '/home/someone',
      GREETING: 'hi',
    })
    expect(out.stdout).toBe('/home/someone a b hi\n')
  })
})

// census 12-18: without pipefail a piped command exits with its last
// command's status, so `bun test 2>&1 | grep -E 'pass|fail'` over a red run
// exited 0. The capture writes every status of the last pipeline; here it
// runs the way the provider runs it, appended to the text inside the eval, in
// a real bash and zsh.
const SHELLS = [
  { name: 'bash', path: Bun.which('bash') },
  { name: 'zsh', path: Bun.which('zsh') },
]

const statusFiles: string[] = []
afterEach(() => {
  for (const file of statusFiles.splice(0)) rmSync(file, { force: true })
})

function runCaptured(shell: string, command: string, file: string) {
  rmSync(file, { force: true })
  statusFiles.push(file)
  const capture = pipeStatusCapture(command, file)
  const evalText = capture === null ? command : command + capture
  const run = spawnSync(shell, ['-c', `eval ${rearrangePipeCommand(evalText)}`], {
    encoding: 'utf8',
    timeout: 10_000,
  })
  return {
    status: run.status,
    out: run.stdout + run.stderr,
    written: existsSync(file) ? readFileSync(file, 'utf8') : null,
  }
}

/** [command, exit, what the capture wrote (null: nothing), output when it matters] */
const CASES: Array<[string, number, string | null, string?]> = [
  [`sh -c 'echo "1 fail"; exit 1' 2>&1 | grep -E 'pass|fail'`, 0, '1 0', '1 fail\n'],
  ["printf 'a\\n' | grep zz | wc -l", 0, '0 1 0'],
  ['yes | head -1', 0, '141 0', 'y\n'],
  ['cd / && false | grep x', 1, '1 1'],
  ['false | true # a trailing comment', 0, '1 0'],
  ['set -u; false | true', 0, '1 0'],
  ['false |& cat', 0, '1 0'],
  ['grep x < /dev/null | wc -l', 0, '1 0'],
  ["grep x <<< 'a x' | wc -l", 0, '0 0'],
  ["echo 'it''s' | grep -v '!' | cat", 0, '0 0 0', 'its\n'],
  ["cat <<'EOF' | grep b\na\nb\nEOF", 0, '0 0', 'b\n'],
  ['cat <<-EOF | grep b\n\ta\n\tb\n\tEOF', 0, '0 0', 'b\n'],
  ['echo a | cat \\\\\\\\', 1, '0 1'],
  // The command never reaches its end: nothing is written, the exit is its own.
  ['false | true; exit 3', 3, null],
]

for (const shell of SHELLS) {
  describe.skipIf(shell.path === null)(`pipeStatusCapture under ${shell.name}`, () => {
    CASES.forEach(([command, exit, written, out], i) => {
      test(`${JSON.stringify(command)} exits ${exit} and writes ${JSON.stringify(written)}`, () => {
        const run = runCaptured(shell.path!, command, join(tmpdir(), `pipe-status-${shell.name}-${process.pid}-${i}`))
        expect(run.status).toBe(exit)
        expect(run.written).toBe(written)
        if (out !== undefined) expect(run.out).toBe(out)
        expect(run.out).not.toContain('__cps')
      })
    })

    test('a failed write (no such directory) loses the statuses, not the exit or the output', () => {
      const run = runCaptured(shell.path!, 'false | echo kept', join(tmpdir(), `no-such-dir-${process.pid}`, 'ps'))
      expect({ status: run.status, out: run.out, written: run.written }).toEqual({ status: 0, out: 'kept\n', written: null })
    })
  })
}

describe('pipeStatusCapture — when the command is left byte for byte', () => {
  test('a command with no pipe', () => {
    expect(pipeStatusCapture('echo hi', '/tmp/ps')).toBeNull()
  })

  test('an operator at the end would continue into the capture', () => {
    for (const command of ['echo a | cat &&', 'echo a | cat ||', 'echo a |', 'echo a |& ', 'echo a | cat && \n']) {
      expect(pipeStatusCapture(command, '/tmp/ps')).toBeNull()
    }
  })

  test('an odd run of backslashes at the end continues the line; an even one is a literal backslash', () => {
    expect(pipeStatusCapture('echo a | cat \\', '/tmp/ps')).toBeNull()
    expect(pipeStatusCapture('echo a | cat \\\\\\', '/tmp/ps')).toBeNull()
    expect(pipeStatusCapture('echo a | cat \\\\', '/tmp/ps')).not.toBeNull()
  })

  test('a heredoc no line closes would take the capture into its body', () => {
    expect(pipeStatusCapture('cat <<EOF | cat\na\nb', '/tmp/ps')).toBeNull()
    // `<<`, not `<<-`: a tab-indented delimiter does not close it
    expect(pipeStatusCapture('cat <<EOF | cat\na\n\tEOF', '/tmp/ps')).toBeNull()
    expect(pipeStatusCapture('cat <<\\EOF | cat\na', '/tmp/ps')).toBeNull()
    expect(pipeStatusCapture('cat <<"EOF" | cat\na\nEOF', '/tmp/ps')).not.toBeNull()
  })

  test('the capture text, with the path quoted for the shell', () => {
    expect(pipeStatusCapture('a | b', '/tmp/claude-1a2b-ps')).toBe(
      '\n{ __cps="${PIPESTATUS[*]-}${pipestatus[*]-}" __cs=$?; printf %s "$__cps" >| /tmp/claude-1a2b-ps || :; (exit $__cs); } 2>/dev/null',
    )
    expect(pipeStatusCapture('a | b', '/tmp/a dir/ps')).toContain(">| '/tmp/a dir/ps' ||")
  })
})

describe('parsePipeStatus — only statuses that agree with the exit', () => {
  test('a list of numbers whose last one is the exit', () => {
    expect(parsePipeStatus('1 0', 0)).toEqual([1, 0])
    expect(parsePipeStatus('141 0\n', 0)).toEqual([141, 0])
    expect(parsePipeStatus('0 1 0', 0)).toEqual([0, 1, 0])
    expect(parsePipeStatus('3', 3)).toEqual([3])
  })

  test('a last status that is not the exit: pipefail, or a file another command left', () => {
    expect(parsePipeStatus('1 0', 1)).toBeUndefined()
    expect(parsePipeStatus('0 0', 2)).toBeUndefined()
  })

  test('anything that is not a list of numbers', () => {
    for (const text of ['', ' ', 'garbage', '1,0', '1  0', '-1 0', '1 0 x']) {
      expect(parsePipeStatus(text, 0)).toBeUndefined()
    }
  })
})
