// S8 from the opencode tools+MCP comparison (2026-12-12): a non-positive Bash
// `timeout` is clamped to the default in one shared resolver
// (.claudin/memory/team/tools/decisions/opencode-tools-mcp-round-2026-12.md,
// "Shell", S8/N6). Before 2026-12-12 a negative one survived
// `Math.min(timeout || default, max)` and the command was killed at once as
// "timed out after -0.0s". The schema does not change, so the S8 tests go
// through runShellCommand, where the resolver is applied.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { isLocalShellTask } from 'src/agent/tasks/LocalShellTask/guards.js'
import * as Shell from 'src/platform/shell/Shell.js'
import type { ExecResult } from 'src/shared/proc/ShellCommand.js'
import type { AppState } from 'src/terminal/state/AppStateStore.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { inputSchema as bashInputSchema, type BashToolInput } from 'src/tools/BashTool/bashSchemas.js'
import { getDefaultTimeoutMs, getMaxTimeoutMs } from 'src/tools/BashTool/prompt.js'
import { runShellCommand } from 'src/tools/BashTool/runShellCommand.js'

const realExec = Shell.exec
const spies: Array<{ mockRestore: () => void }> = []

afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
})

/** Calls the real exec and records the timeout runShellCommand handed it. */
function recordExecTimeouts(): number[] {
  const seen: number[] = []
  spies.push(
    spyOn(Shell, 'exec').mockImplementation(((...args: Parameters<typeof Shell.exec>) => {
      seen.push(args[3]?.timeout ?? Number.NaN)
      return realExec(...args)
    }) as typeof Shell.exec),
  )
  return seen
}

let state = getDefaultAppState()

async function run(input: BashToolInput): Promise<ExecResult> {
  state = getDefaultAppState()
  const gen = runShellCommand({
    input,
    abortController: new AbortController(),
    setAppState: (f: (prev: AppState) => AppState) => {
      state = f(state)
    },
    setToolJSX: () => {},
    isMainThread: true,
  })
  while (true) {
    const step = await gen.next()
    if (step.done) return step.value
  }
}

const SHORT = 'sleep 0.3; echo ok'

describe('S8 — a non-positive Bash timeout falls back to the default', () => {
  test('S8: a negative timeout reaches exec as the default timeout', async () => {
    const seen = recordExecTimeouts()
    await run({ command: SHORT, timeout: -1 })
    expect(seen).toEqual([getDefaultTimeoutMs()])
  }, 20_000)

  test('S8: a negative timeout does not send the command to the background at once', async () => {
    // A timeout of -1 fires after 1 ms; this command may be auto-backgrounded,
    // so it is registered as a background task the moment it starts.
    const result = await run({ command: SHORT, timeout: -1 })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('ok')
    expect(Object.values(state.tasks).filter(isLocalShellTask).map(t => t.status)).toEqual([])
  }, 20_000)

  test('S8 control: a zero timeout already uses the default', async () => {
    const seen = recordExecTimeouts()
    const result = await run({ command: SHORT, timeout: 0 })
    expect(seen).toEqual([getDefaultTimeoutMs()])
    expect(result.code).toBe(0)
  }, 20_000)

  test('S8 control: a timeout above the maximum is capped to it', async () => {
    const seen = recordExecTimeouts()
    await run({ command: 'true', timeout: getMaxTimeoutMs() + 1_000 })
    expect(seen).toEqual([getMaxTimeoutMs()])
  }, 20_000)

  test('S8 control: the input schema is unchanged — a positive and an omitted timeout parse', () => {
    expect(bashInputSchema().safeParse({ command: 'echo hi', timeout: 1_000 }).success).toBe(true)
    expect(bashInputSchema().safeParse({ command: 'echo hi' }).success).toBe(true)
  })
})
