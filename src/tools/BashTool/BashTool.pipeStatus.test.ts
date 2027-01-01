// Census 12-18, §8b: BashTool reads the status of every segment of the last
// pipeline. Without pipefail, `bun test 2>&1 | grep -E 'pass|fail'` on a red
// suite exits with grep's 0 (linux 56ab0905: `(fail)` lines, no is_error),
// so neither a `then` check nor the response-chain guard saw the failure. An
// earlier segment that failed becomes `hiddenExit`, an answer when it is a
// query's (grep finding nothing ahead of `wc -l`).
//
// BashTool.call runs IN PROCESS on a real shell (the child-process probe in
// responseChain.hiddenExit.test.ts leaves BashTool.tsx's hiddenExit lines
// uncovered). Red until BashTool reads ExecResult.pipeStatus.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { isFailedResult } from 'src/agent/tools/responseChain.js'
import { SandboxManager } from 'src/platform/sandbox/sandbox-adapter.js'
import type { AppState } from 'src/terminal/state/AppStateStore.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import type { Message } from 'src/shared/types/message.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

const T = 30_000
/** `bun test 2>&1 | grep -E 'pass|fail'` on a red suite, without bun. */
const RED_RUNNER_PIPE = `sh -c 'echo "1 fail"; exit 1' 2>&1 | grep -E 'pass|fail'`
/** Python flushing into a pipe `head` already closed exits 120 (measured, python 3). */
const PYTHON_INTO_HEAD = `python3 -c 'for i in range(100000): print(i)' | head -1`

const spies: Array<{ mockRestore: () => void }> = []

beforeEach(() => {
  // Under bun test the sandbox runtime is a stub whose annotation is not the output.
  spies.push(
    spyOn(SandboxManager, 'annotateStderrWithSandboxFailures').mockImplementation(
      (_command: string, output: string) => output,
    ),
  )
})

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
})

function context(): ToolUseContext {
  let state = getDefaultAppState()
  return {
    abortController: new AbortController(),
    getAppState: () => state,
    setAppState: (f: (prev: AppState) => AppState) => {
      state = f(state)
    },
    toolUseId: 'toolu_pipe_status',
    options: {},
  } as unknown as ToolUseContext
}

async function call(command: string) {
  const { data } = await BashTool.call({ command }, context())
  return data
}

describe('census 12-18: an earlier pipe segment that failed becomes hiddenExit', () => {
  test("linux 56ab0905: a red `bun test 2>&1 | grep -E 'pass|fail'` stand-in → hiddenExit {1, answer: false}", async () => {
    const data = await call(RED_RUNNER_PIPE)
    expect(data.stdout).toContain('1 fail')
    expect(data.hiddenExit).toEqual({ code: 1, answer: false, command: 'sh -c' })
  }, T)

  test('linux 56ab0905: the response-chain guard reads that run as a failure', async () => {
    const data = await call(RED_RUNNER_PIPE)
    const run = { id: 'toolu_tests', name: 'Bash', readOnly: false, description: 'Bash(bun test)' }
    const message = {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: run.id, content: data.stdout }] },
      toolUseResult: data,
    } as unknown as Message
    expect(isFailedResult(run, message)).toBe(true)
  }, T)

  test("`printf 'a\\n' | grep zz | wc -l` → hiddenExit {1, answer: true}: grep's no-match is a query's answer", async () => {
    const data = await call("printf 'a\\n' | grep zz | wc -l")
    expect(data.stdout.trim()).toBe('0')
    expect(data.hiddenExit).toEqual({ code: 1, answer: true, command: 'grep zz' })
  }, T)

  // The line's last command was grep, whose no-match is an answer; the runner
  // before it failed, and that failure replaces the answer.
  test("`sh -c 'echo x; exit 1' | grep zz` → hiddenExit {1, answer: false}: a failure behind the pipe wins over grep's answer", async () => {
    const data = await call("sh -c 'echo x; exit 1' | grep zz")
    expect(data.hiddenExit).toEqual({ code: 1, answer: false, command: 'sh -c' })
  }, T)
})

// The line's own exit, not a pipe's: `ls` exits 2 when one path is missing,
// and a listing in the output makes that an answer. The `ls` row reads the
// raw merged output, which BashTool passes on.
describe('hiddenExit for the last command reads the raw output', () => {
  let dir: string
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'bash-hidden-exit-'))
    writeFileSync(join(dir, 'present.txt'), 'x\n')
  })
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  test('`ls <file> /nonexistent` (exit 2, one path listed) → hiddenExit {2, answer: true}', async () => {
    const present = join(dir, 'present.txt')
    const data = await call(`ls ${present} /nonexistent-bash-hidden-exit`)
    expect(data.stdout).toContain(present)
    expect(data.hiddenExit).toEqual({ code: 2, answer: true })
  }, T)
})

describe('controls', () => {
  test('`yes | head -1` (SIGPIPE 141 upstream) has no hiddenExit', async () => {
    const data = await call('yes | head -1')
    expect(data.stdout.trim()).toBe('y')
    expect(data.hiddenExit).toBeUndefined()
  }, T)

  // Python's 120 before `head` is the same cut as a SIGPIPE, not a failure
  // (21 python/node → head shapes in the window).
  test.skipIf(Bun.which('python3') === null)('a python print loop cut by `| head -1` (exit 120) has no hiddenExit', async () => {
    const data = await call(PYTHON_INTO_HEAD)
    expect(data.stdout).toStartWith('0\n')
    expect(data.hiddenExit).toBeUndefined()
  }, T)

  test('a clean pipe has no hiddenExit', async () => {
    const data = await call('echo a | cat')
    expect(data.stdout.trim()).toBe('a')
    expect(data.hiddenExit).toBeUndefined()
  }, T)

  test('`exit 3` after a pipe is still a tool error with code 3', async () => {
    await expect(BashTool.call({ command: 'false | true; exit 3' }, context())).rejects.toMatchObject({ code: 3 })
  }, T)
})

describe('census 12-31: a `| tail` on the last step of a chain', () => {
  test('runs as sent: what the step before it prints is kept, and a failure in front of the tail is still told', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tail-chain-'))
    try {
      const log = join(dir, 'run.log')
      writeFileSync(log, 'DONE 3 failed\n97%\n98%\n')
      const found = await call(`grep '^DONE' ${log}; grep '%' ${log} | tail -1`)
      expect(found.stdout.trim()).toBe('DONE 3 failed\n98%')
      expect(found.hiddenExit).toBeUndefined()

      const failing = `grep '%' ${join(dir, 'missing.log')} | tail -1`
      const [alone, chained] = [await call(failing), await call(`grep '^DONE' ${log}; ${failing}`)]
      expect(alone.hiddenExit?.code).toBe(2)
      expect(chained.hiddenExit).toEqual(alone.hiddenExit)
      expect(chained.stdout).toContain('DONE 3 failed')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, T)
})
