// A failed poll ends the wait only for an error on the first or the last line
// of its output: a command that rejects its arguments says so first, one that
// dies on it says so last. Stdout and stderr share one file, so a line in the
// middle is the log the poll prints, and the program behind that log may
// still finish.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import type { ToolUseContext } from 'src/tools/Tool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'waitfor-log-lines-'))
  writeFileSync(join(dir, 'setup.log'), 'installing deps\n./setup.sh: line 12: nvm: command not found\nbuilding (this takes a while)\n')
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function makeContext(): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({}),
    setAppState: () => {},
    options: {},
  } as unknown as ToolUseContext
}

// Every test here ends on a match or a poll count, so the budget only bounds a
// red run; three polls took up to 2.4 s on a CI runner.
const wait = (command: string, extra: Record<string, unknown> = {}) =>
  WaitForTool.call(
    { command, until: '^ok', interval_s: 0.2, timeout_s: 6, description: 'd', ...extra } as never,
    makeContext(),
  )

describe('WaitFor: where the error sits in a failed poll', () => {
  test('in the middle of a log, it keeps the wait going until the sentinel appears', async () => {
    const log = join(dir, 'setup.log')
    const done = join(dir, 'setup.done')
    const timer = setTimeout(() => writeFileSync(done, ''), 1_500)
    try {
      const { data } = await wait(`cat '${log}'; test -f '${done}' && echo SETUP-DONE`, {
        until: 'SETUP-DONE',
        timeout_s: 6,
      })
      expect(data.reason as string).toBe('match')
    } finally {
      clearTimeout(timer)
    }
  }, 15_000)

  test('first, followed by the usage a CLI prints, it ends the wait', async () => {
    const { data } = await wait(`printf 'unknown flag: --jsonn\\n\\nUsage:  gh run view [flags]\\n' >&2; exit 1`)
    expect(data.reason).toBe('failing')
  }, 10_000)

  test('last, after the lines that led to it, it ends the wait', async () => {
    const { data } = await wait(
      `printf 'jq: error: syntax error, unexpected end of file at <top-level>, line 1:\\n.foo |\\njq: 1 compile error\\n' >&2; exit 3`,
    )
    expect(data.reason).toBe('failing')
    expect(data.exitCode).toBe(3)
  }, 10_000)
})
