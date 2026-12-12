// Cover for PowerShellTool.tsx, written ahead of the opencode-round fixes
// (.claudin/memory/team/tools/decisions/opencode-tools-mcp-round-2026-12.md,
// "Shell", N6). Pins the tool surface and the foreground/background lifecycle
// of runPowerShellCommand, which N6 left alone apart from how the timeout is
// resolved — that part (a non-positive timeout) is pinned in
// PowerShellTool.timeoutClamp.test.ts, so no test here passes one.
//
// There is no pwsh on the test machines. The exec seam is faked by
// __testutils__/fakePwsh.ts: the pre-flight sees a pwsh path, and each command
// runs through the real bash provider, so the progress loop, the foreground
// registration, the backgrounding paths and the result mapping all run for
// real. What this cannot reach is listed in the cover report: PowerShell's own
// parsing (checkPermissions' AST path), the Windows sandbox refusal on a real
// Windows host (driven here through spies), and the sleep-blocking branch of
// validateInput, which sits behind feature('MONITOR_TOOL') — false under bun test.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { backgroundAll } from 'src/agent/tasks/LocalShellTask/LocalShellTask.js'
import { isLocalShellTask } from 'src/agent/tasks/LocalShellTask/guards.js'
import { resetCommandQueue } from 'src/agent/messageQueueManager.js'
import { drainSdkEvents } from 'src/agent/sdkEventQueue.js'
import { SandboxManager } from 'src/platform/sandbox/sandbox-adapter.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import { ShellError } from 'src/shared/errors.js'
import * as platform from 'src/shared/proc/platform.js'
import { createFailedCommand } from 'src/shared/proc/ShellCommand.js'
import { detectBlockedSleepPattern, PowerShellTool } from 'src/tools/PowerShellTool/PowerShellTool.js'
import { getDefaultTimeoutMs } from 'src/tools/PowerShellTool/prompt.js'
import {
  type FakePwsh,
  installFakePwsh,
  makeContext,
  makeStateHarness,
  type StateHarness,
} from 'src/tools/PowerShellTool/__testutils__/fakePwsh.js'

const PNG_1x1 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
const TEST_TIMEOUT_MS = 30_000

let fake: FakePwsh | undefined
const spies: Array<{ mockRestore: () => void }> = []
const harnesses: StateHarness[] = []
const savedMaxOutput = process.env.BASH_MAX_OUTPUT_LENGTH
let configDir: string
let priorConfigDir: string | undefined

beforeAll(() => {
  priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
  configDir = mkdtempSync(join(tmpdir(), 'pwsh-cover-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  getProjectDir.cache.clear?.()
})

beforeEach(() => {
  resetCommandQueue()
  drainSdkEvents()
})

afterEach(() => {
  fake?.restore()
  fake = undefined
  for (const s of spies.splice(0)) s.mockRestore()
  // Stop anything a test left running in the background.
  for (const h of harnesses.splice(0)) {
    for (const task of Object.values(h.getState().tasks).filter(isLocalShellTask)) {
      if (task.status === 'running') task.shellCommand?.kill()
    }
  }
  if (savedMaxOutput === undefined) delete process.env.BASH_MAX_OUTPUT_LENGTH
  else process.env.BASH_MAX_OUTPUT_LENGTH = savedMaxOutput
  resetCommandQueue()
  drainSdkEvents()
})

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  getProjectDir.cache.clear?.()
  rmSync(configDir, { recursive: true, force: true })
})

function state(): StateHarness {
  const h = makeStateHarness()
  harnesses.push(h)
  return h
}

function shellTasks(h: StateHarness) {
  return Object.values(h.getState().tasks).filter(isLocalShellTask)
}

/**
 * Runs `action` once the command's foreground task is registered (past the
 * 2 s progress threshold). A fixed delay raced that registration on a loaded
 * CI runner: Ctrl+B fired before the task existed and the command ran out.
 */
function onceForegroundRegistered(h: StateHarness, action: () => void): void {
  let polls = 0
  const poll = setInterval(() => {
    // Gives up with the test's own timeout, so a run that never registers
    // fails on its assertions instead of leaving the poll behind.
    if (++polls * 50 > TEST_TIMEOUT_MS) return clearInterval(poll)
    if (shellTasks(h).length === 0) return
    clearInterval(poll)
    action()
  }, 50)
  poll.unref()
}

function asWindowsUnderStrictSandboxPolicy(): void {
  spies.push(spyOn(platform, 'getPlatform').mockReturnValue('windows'))
  spies.push(spyOn(SandboxManager, 'isSandboxEnabledInSettings').mockReturnValue(true))
  spies.push(spyOn(SandboxManager, 'areUnsandboxedCommandsAllowed').mockReturnValue(false))
}

describe('detectBlockedSleepPattern', () => {
  test('a standalone sleep of 2 s or more is named', () => {
    expect(detectBlockedSleepPattern('Start-Sleep 5')).toBe('standalone Start-Sleep 5')
    expect(detectBlockedSleepPattern('sleep 3')).toBe('standalone Start-Sleep 3')
    expect(detectBlockedSleepPattern('Start-Sleep -Seconds 10')).toBe('standalone Start-Sleep 10')
    expect(detectBlockedSleepPattern('start-sleep -s 2')).toBe('standalone Start-Sleep 2')
  })

  test('a sleep followed by more work names what follows', () => {
    expect(detectBlockedSleepPattern('Start-Sleep 5; Get-Process')).toBe('Start-Sleep 5 followed by: Get-Process')
    expect(detectBlockedSleepPattern('sleep 4 && echo hi')).toBe('Start-Sleep 4 followed by: echo hi')
  })

  test('short sleeps, milliseconds, fractions and a later sleep are fine', () => {
    expect(detectBlockedSleepPattern('Start-Sleep 1')).toBeNull()
    expect(detectBlockedSleepPattern('Start-Sleep -Milliseconds 500')).toBeNull()
    expect(detectBlockedSleepPattern('Start-Sleep 2.5')).toBeNull()
    expect(detectBlockedSleepPattern('Get-Process; Start-Sleep 5')).toBeNull()
    expect(detectBlockedSleepPattern('')).toBeNull()
  })
})

describe('PowerShellTool metadata', () => {
  test('names, flags and summaries', async () => {
    expect(PowerShellTool.name).toBe('PowerShell')
    expect(PowerShellTool.userFacingName()).toBe('PowerShell')
    expect(PowerShellTool.isEnabled()).toBe(true)
    expect(PowerShellTool.toAutoClassifierInput({ command: 'Get-Date' } as never)).toBe('Get-Date')
    expect(await PowerShellTool.description({ description: 'List files' } as never)).toBe('List files')
    expect(await PowerShellTool.description({} as never)).toBe('Run PowerShell command')
    expect(PowerShellTool.getToolUseSummary!(undefined)).toBeNull()
    expect(PowerShellTool.getToolUseSummary!({ command: 'Get-Date', description: 'Show date' })).toBe('Show date')
    expect(PowerShellTool.getToolUseSummary!({ command: 'Get-Date' })).toBe('Get-Date')
    expect(PowerShellTool.getActivityDescription!(undefined)).toBe('Running command')
    expect(PowerShellTool.getActivityDescription!({ command: 'Get-Date' })).toBe('Running Get-Date')
    expect(PowerShellTool.getActivityDescription!({ command: 'Get-Date', description: 'the date' })).toBe('Running the date')
  })

  test('the prompt is the PowerShell prompt', async () => {
    fake = installFakePwsh()
    const prompt = await PowerShellTool.prompt()
    expect(prompt).toContain('PowerShell')
  })

  test('the model-facing schema hides the sandbox override fields', () => {
    const shape = Object.keys((PowerShellTool.inputSchema as unknown as { shape: Record<string, unknown> }).shape)
    expect(shape).toContain('command')
    expect(shape).toContain('timeout')
    expect(shape).not.toContain('dangerouslyDisableSandbox')
    expect(shape).not.toContain('_dangerouslyDisableSandboxApproved')
    expect(PowerShellTool.inputSchema.safeParse({ command: 'Get-Date', dangerouslyDisableSandbox: true }).success).toBe(false)
  })

  test('isSearchOrReadCommand classifies by canonical cmdlet', () => {
    const classify = (command?: string) => PowerShellTool.isSearchOrReadCommand!({ command })
    expect(classify(undefined)).toEqual({ isSearch: false, isRead: false })
    expect(classify('   ')).toEqual({ isSearch: false, isRead: false })
    expect(classify(' ; | ')).toEqual({ isSearch: false, isRead: false })
    expect(classify('Get-Content a.txt')).toEqual({ isSearch: false, isRead: true })
    expect(classify('Select-String foo *.ts')).toEqual({ isSearch: true, isRead: false })
    expect(classify('Get-ChildItem -Recurse | Select-String foo')).toEqual({ isSearch: true, isRead: true })
    expect(classify('Get-Content a.txt; Write-Output done')).toEqual({ isSearch: false, isRead: true })
    expect(classify('Write-Output hi')).toEqual({ isSearch: false, isRead: false })
    expect(classify('Get-Content a.txt | Remove-Item')).toEqual({ isSearch: false, isRead: false })
    expect(classify('gc a.txt')).toEqual({ isSearch: false, isRead: true })
  })

  test('isReadOnly refuses on a sync security concern; concurrency follows it', () => {
    expect(PowerShellTool.isReadOnly({ command: 'Remove-Item x' } as never)).toBe(false)
    expect(PowerShellTool.isReadOnly({ command: 'Get-Content $(Remove-Item x)' } as never)).toBe(false)
    expect(PowerShellTool.isConcurrencySafe({ command: 'Remove-Item x' } as never)).toBe(false)
    const plain = { command: 'Get-Location' } as never
    expect(PowerShellTool.isConcurrencySafe(plain)).toBe(PowerShellTool.isReadOnly(plain))
  })

  test('isResultTruncated looks at both streams', () => {
    expect(PowerShellTool.isResultTruncated!({ stdout: 'a', stderr: 'b', interrupted: false })).toBe(false)
  })

  test('the result block goes through the shared shell mapper', () => {
    const block = PowerShellTool.mapToolResultToToolResultBlockParam(
      { stdout: 'hello', stderr: '', interrupted: false },
      'toolu_ps',
    )
    expect(block.tool_use_id).toBe('toolu_ps')
    expect(block.type).toBe('tool_result')
    expect(JSON.stringify(block.content)).toContain('hello')
  })
})

describe('validateInput and the Windows sandbox policy', () => {
  test('passes on a POSIX host', async () => {
    expect(await PowerShellTool.validateInput!({ command: 'Get-Date' } as never)).toEqual({ result: true })
  })

  test('on Windows with sandboxing required and unavailable, validateInput refuses with code 11', async () => {
    asWindowsUnderStrictSandboxPolicy()
    const out = await PowerShellTool.validateInput!({ command: 'Get-Date' } as never)
    expect(out).toMatchObject({ result: false, errorCode: 11 })
    expect(out.result === false && out.message).toContain('Enterprise policy requires sandboxing')
  })

  test('call() refuses under the same policy before running anything', async () => {
    asWindowsUnderStrictSandboxPolicy()
    fake = installFakePwsh()
    await expect(PowerShellTool.call({ command: 'echo hi' }, makeContext(state()))).rejects.toThrow(
      'Enterprise policy requires sandboxing',
    )
    expect(fake.calls).toEqual([])
  })

  test('the policy needs all three: Windows alone, or a permissive policy, passes', async () => {
    spies.push(spyOn(platform, 'getPlatform').mockReturnValue('windows'))
    spies.push(spyOn(SandboxManager, 'isSandboxEnabledInSettings').mockReturnValue(true))
    spies.push(spyOn(SandboxManager, 'areUnsandboxedCommandsAllowed').mockReturnValue(true))
    expect(await PowerShellTool.validateInput!({ command: 'Get-Date' } as never)).toEqual({ result: true })
  })
})

describe('call — foreground runs', () => {
  test(
    'a short command returns its output, and exec gets the PowerShell options',
    async () => {
      fake = installFakePwsh()
      const jsx: unknown[] = []
      const { data } = await PowerShellTool.call(
        { command: 'echo hello-pwsh' },
        makeContext(state(), { setToolJSX: (v: unknown) => jsx.push(v) }),
      )
      expect(data).toMatchObject({ stdout: 'hello-pwsh', stderr: '', interrupted: false, isImage: false })
      expect(data.backgroundTaskId).toBeUndefined()
      expect(data.persistedOutputPath).toBeUndefined()
      expect(fake.calls).toHaveLength(1)
      const [call] = fake.calls
      expect(call!.command).toBe('echo hello-pwsh')
      expect(call!.shellType).toBe('powershell')
      expect(call!.options).toMatchObject({
        timeout: getDefaultTimeoutMs(),
        preventCwdChanges: false,
        shouldUseSandbox: false,
        shouldAutoBackground: true,
      })
      // The tool clears its JSX on the way out.
      expect(jsx.at(-1)).toBeNull()
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'a sub-agent run may not change the cwd, and Start-Sleep is never auto-backgrounded',
    async () => {
      fake = installFakePwsh()
      await PowerShellTool.call({ command: 'sleep 0.1' }, makeContext(state(), { agentId: 'agent-1' }))
      expect(fake.calls[0]!.options).toMatchObject({ preventCwdChanges: true, shouldAutoBackground: false })
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'a failing command throws a ShellError with its exit code and stderr',
    async () => {
      fake = installFakePwsh()
      const err = await PowerShellTool.call({ command: 'echo out; echo bad >&2; exit 3' }, makeContext(state())).catch(
        (e: unknown) => e,
      )
      expect(err).toBeInstanceOf(ShellError)
      const shellErr = err as ShellError
      expect(shellErr.code).toBe(3)
      expect(shellErr.stdout).toContain('out')
      expect(shellErr.stdout).toContain('bad')
      expect(shellErr.interrupted).toBe(false)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'claude-code hint tags are stripped from what the model sees',
    async () => {
      fake = installFakePwsh()
      const { data } = await PowerShellTool.call(
        { command: `echo before; echo '<claude-code-hint v="1" type="plugin" value="x" />'; echo after` },
        makeContext(state()),
      )
      expect(data.stdout).toContain('before')
      expect(data.stdout).toContain('after')
      expect(data.stdout).not.toContain('claude-code-hint')
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'a data-URI image on stdout comes back flagged as an image',
    async () => {
      fake = installFakePwsh()
      const { data } = await PowerShellTool.call({ command: `printf 'data:image/png;base64,${PNG_1x1}'` }, makeContext(state()))
      expect(data.isImage).toBe(true)
      expect(data.stdout).toStartWith('data:image/')
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'output past the inline limit is saved, and the result points at the saved file',
    async () => {
      process.env.BASH_MAX_OUTPUT_LENGTH = '1000'
      fake = installFakePwsh()
      const { data } = await PowerShellTool.call(
        { command: `head -c 20000 /dev/zero | tr '\\0' a` },
        makeContext(state()),
      )
      expect(data.persistedOutputPath).toBeString()
      expect(data.persistedOutputSize).toBe(20_000)
      expect(readFileSync(data.persistedOutputPath!, 'utf8')).toBe('a'.repeat(20_000))
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'a failing run that spilled throws with the page of its saved output',
    async () => {
      process.env.BASH_MAX_OUTPUT_LENGTH = '1000'
      fake = installFakePwsh()
      const err = await PowerShellTool.call(
        { command: `head -c 20000 /dev/zero | tr '\\0' b; exit 4` },
        makeContext(state()),
      ).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(ShellError)
      expect((err as ShellError).code).toBe(4)
      expect((err as ShellError).stdout).toContain('b'.repeat(500))
    },
    TEST_TIMEOUT_MS,
  )
})

describe('call — pre-flight failures', () => {
  test('no pwsh on the system: stderr says so, exec is never reached', async () => {
    fake = installFakePwsh({ pwshPath: null })
    const { data } = await PowerShellTool.call({ command: 'Get-Date' }, makeContext(state()))
    expect(data).toMatchObject({ stdout: '', stderr: 'PowerShell is not available on this system.', interrupted: false })
    expect(fake.calls).toEqual([])
  })

  test('exec rejecting before the command runs is reported in stderr, not thrown', async () => {
    fake = installFakePwsh({ exec: () => Promise.reject(new Error('spawn EACCES')) })
    const { data } = await PowerShellTool.call({ command: 'Get-Date' }, makeContext(state()))
    expect(data.stderr).toBe('Failed to execute PowerShell command: spawn EACCES')
    expect(data.stdout).toBe('')
  })

  test('a shell that failed before the command ran (preSpawnError) throws its message', async () => {
    fake = installFakePwsh({ exec: async () => createFailedCommand('Working directory "/gone" is no longer a valid directory.') })
    await expect(PowerShellTool.call({ command: 'Get-Date' }, makeContext(state()))).rejects.toThrow(
      'Working directory "/gone" is no longer a valid directory.',
    )
  })
})

describe('call — background lifecycle', () => {
  test(
    'run_in_background returns a task id at once and registers a backgrounded task',
    async () => {
      fake = installFakePwsh()
      const h = state()
      const { data } = await PowerShellTool.call(
        { command: 'sleep 0.3; echo bg-done', run_in_background: true, description: 'bg job' },
        makeContext(h),
      )
      expect(data.backgroundTaskId).toBeString()
      expect(data).toMatchObject({ stdout: '', interrupted: false })
      const tasks = shellTasks(h)
      expect(tasks).toHaveLength(1)
      expect(tasks[0]!.id).toBe(data.backgroundTaskId!)
      expect(tasks[0]!.isBackgrounded).toBe(true)
      expect(tasks[0]!.description).toBe('bg job')
      await Bun.sleep(600)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'past 2 s it reports progress, shows the background hint, and unregisters the foreground task on completion',
    async () => {
      fake = installFakePwsh()
      const h = state()
      const progress: Array<{ data: Record<string, unknown> }> = []
      const jsx: unknown[] = []
      const { data } = await PowerShellTool.call(
        { command: 'echo started; sleep 3.2; echo finished', timeout: 60_000 },
        makeContext(h, { setToolJSX: (v: unknown) => jsx.push(v) }),
        undefined,
        undefined,
        p => progress.push(p as never),
      )
      expect(data.stdout).toBe('started\nfinished')
      expect(progress.length).toBeGreaterThanOrEqual(1)
      expect(progress[0]!.data).toMatchObject({ type: 'powershell_progress', timeoutMs: 60_000 })
      expect(typeof progress[0]!.data.taskId).toBe('string')
      // The hint was shown, then cleared.
      expect(jsx.some(v => v !== null && typeof v === 'object' && 'jsx' in (v as object))).toBe(true)
      expect(jsx.at(-1)).toBeNull()
      // The foreground registration is gone once the command completed.
      expect(shellTasks(h)).toEqual([])
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'a timeout on an auto-backgroundable command moves it to the background',
    async () => {
      fake = installFakePwsh()
      const h = state()
      const { data } = await PowerShellTool.call({ command: 'true; sleep 5', timeout: 300 }, makeContext(h))
      expect(data.backgroundTaskId).toBeString()
      expect(data.backgroundedByUser).toBeUndefined()
      expect(data.assistantAutoBackgrounded).toBe(false)
      expect(shellTasks(h).map(t => t.id)).toEqual([data.backgroundTaskId!])
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'an interrupt before the 2 s threshold backgrounds the command instead of killing it',
    async () => {
      fake = installFakePwsh()
      const h = state()
      const abortController = new AbortController()
      setTimeout(() => abortController.abort('interrupt'), 300)
      const { data } = await PowerShellTool.call(
        { command: 'echo early; sleep 5' },
        makeContext(h, { abortController, setToolJSX: () => {} }),
      )
      expect(data.backgroundTaskId).toBeString()
      expect(data.interrupted).toBe(false)
      expect(shellTasks(h).map(t => t.status)).toEqual(['running'])
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'an interrupt after the foreground task registered backgrounds that same task',
    async () => {
      fake = installFakePwsh()
      const h = state()
      const abortController = new AbortController()
      onceForegroundRegistered(h, () => abortController.abort('interrupt'))
      const { data } = await PowerShellTool.call(
        { command: 'echo partial; sleep 6' },
        makeContext(h, { abortController, setToolJSX: () => {} }),
      )
      expect(data.backgroundTaskId).toBeString()
      expect(data.stdout).toContain('partial')
      const tasks = shellTasks(h)
      expect(tasks.map(t => t.id)).toEqual([data.backgroundTaskId!])
      expect(tasks[0]!.isBackgrounded).toBe(true)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'Ctrl+B on a registered foreground task returns it as backgrounded by the user',
    async () => {
      fake = installFakePwsh()
      const h = state()
      onceForegroundRegistered(h, () => backgroundAll(h.getState, h.setAppState))
      const { data } = await PowerShellTool.call(
        { command: 'sleep 6; echo never' },
        makeContext(h, { setToolJSX: () => {} }),
      )
      expect(data.backgroundedByUser).toBe(true)
      expect(data.backgroundTaskId).toBeString()
      expect(shellTasks(h).map(t => t.id)).toEqual([data.backgroundTaskId!])
    },
    TEST_TIMEOUT_MS,
  )

  test(
    'a non-interrupt abort kills the command and the run ends interrupted',
    async () => {
      fake = installFakePwsh()
      const h = state()
      const abortController = new AbortController()
      setTimeout(() => abortController.abort('user-cancel'), 300)
      const out = await PowerShellTool.call({ command: 'sleep 5' }, makeContext(h, { abortController })).catch(
        (e: unknown) => e,
      )
      // A killed run is an error (it did not finish), and it says it was interrupted.
      expect(out).toBeInstanceOf(ShellError)
      expect((out as ShellError).interrupted).toBe(true)
      expect(shellTasks(h)).toEqual([])
    },
    TEST_TIMEOUT_MS,
  )
})
