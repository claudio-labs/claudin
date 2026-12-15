// R3 of the 2026-12-12 review: ShellCommand's foreground size watchdog stops
// a command whose output file passes the cap, and puts the reason on stderr
// ("Command killed: output file exceeded …"). Bash builds its failure from the
// merged stdout alone, so the model saw a bare "Exit code 137" and never why;
// a timeout's "Command timed out after …" line was dropped the same way.
// Shell.exec is a spy (no mock.module) answering the result ShellCommand gives
// such a run; everything after it in BashTool.call runs for real.
import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { INTERRUPT_MESSAGE_FOR_TOOL_USE } from 'src/agent/messages/constants.js'
import { TaskOutput } from 'src/agent/tasks/TaskOutput.js'
import { formatError } from 'src/agent/tools/toolErrors.js'
import { SandboxManager } from 'src/platform/sandbox/sandbox-adapter.js'
import { ShellError } from 'src/shared/errors.js'
import * as Shell from 'src/platform/shell/Shell.js'
import type { ExecResult, ShellCommand } from 'src/shared/proc/ShellCommand.js'
import type { AppState } from 'src/terminal/state/AppStateStore.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

const spies: Array<{ mockRestore: () => void }> = []
let seq = 0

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

/** Shell.exec answers a command that has already ended with `result`. */
function execEndsWith(result: ExecResult): void {
  const command: ShellCommand = {
    status: 'killed',
    result: Promise.resolve(result),
    taskOutput: new TaskOutput(`bash-size-kill-${process.pid}-${++seq}`, null),
    background: () => false,
    kill: () => {},
    cleanup: () => {},
  }
  spies.push(spyOn(Shell, 'exec').mockImplementation((async () => command) as typeof Shell.exec))
}

function context(): ToolUseContext {
  let state = getDefaultAppState()
  return {
    abortController: new AbortController(),
    getAppState: () => state,
    setAppState: (f: (prev: AppState) => AppState) => {
      state = f(state)
    },
    toolUseId: 'toolu_size_kill',
    options: {},
  } as unknown as ToolUseContext
}

/** The model-facing text of the error BashTool.call fails with. */
async function failureText(command: string): Promise<string> {
  const error = await BashTool.call({ command }, context()).then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ShellError)
  return formatError(error)
}

test('a command killed for its output size fails with the size line, not as an interrupt', async () => {
  execEndsWith({
    code: 137,
    stdout: 'row 1\nrow 2\n',
    stderr: 'Command killed: output file exceeded 5GB',
    interrupted: false,
  })
  const text = await failureText('yes')
  expect(text).toContain('Exit code 137')
  expect(text).toContain('row 1\nrow 2')
  expect(text).toContain('Command killed: output file exceeded 5GB')
  expect(text).not.toContain(INTERRUPT_MESSAGE_FOR_TOOL_USE)
})

test('control: an ordinary failing command fails with its exit code and its own output only', async () => {
  execEndsWith({ code: 2, stdout: 'ls: cannot access nope\n', stderr: '', interrupted: false })
  const text = await failureText('ls nope')
  expect(text).toBe('Exit code 2\nls: cannot access nope')
})

test('a command stopped at its timeout fails with the timeout line ahead of its output', async () => {
  execEndsWith({ code: 143, stdout: 'partial\n', stderr: 'Command timed out after 2m 0s', interrupted: false })
  const text = await failureText('sleep 999')
  expect(text).toBe('Exit code 143\nCommand timed out after 2m 0s\npartial')
})

test('a stop line the output already holds is not repeated', async () => {
  const line = 'Command killed: output file exceeded 5GB'
  execEndsWith({ code: 137, stdout: `row 1\n${line}\n`, stderr: line, interrupted: false })
  const text = await failureText('yes')
  expect(text.split(line)).toHaveLength(2)
})
