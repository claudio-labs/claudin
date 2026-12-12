// Drives PowerShellTool.call() on a machine with no pwsh. Two seams are
// replaced with spies (no mock.module, so nothing leaks past the file):
//   - getCachedPowerShellPath answers a path, so the pre-flight passes;
//   - Shell.exec runs the command through the REAL bash provider instead of
//     pwsh, recording the options PowerShellTool handed it.
// Everything between — progress loop, foreground registration, backgrounding,
// result mapping — runs for real. Commands must therefore be valid bash; the
// tests are about the tool's wiring, not PowerShell semantics.
import { spyOn } from 'bun:test'
import type { AppState } from 'src/terminal/state/AppStateStore.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import * as powershellDetection from 'src/platform/shell/powershellDetection.js'
import * as Shell from 'src/shared/proc/Shell.js'
import type { ExecOptions } from 'src/shared/proc/Shell.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

const realExec = Shell.exec

export type ExecCall = { command: string; shellType: string; options: ExecOptions | undefined }

export type FakePwsh = {
  calls: ExecCall[]
  restore: () => void
}

/**
 * Install the two spies. `exec` overrides what the exec seam does (default:
 * run through bash); `pwshPath` null makes the pre-flight report no pwsh.
 */
export function installFakePwsh(
  opts: { pwshPath?: string | null; exec?: (call: ExecCall) => ReturnType<typeof Shell.exec> } = {},
): FakePwsh {
  const calls: ExecCall[] = []
  const pathSpy = spyOn(powershellDetection, 'getCachedPowerShellPath').mockImplementation(async () =>
    opts.pwshPath === undefined ? '/opt/fake/pwsh' : opts.pwshPath,
  )
  const execSpy = spyOn(Shell, 'exec').mockImplementation(((
    command: string,
    signal: AbortSignal,
    shellType: string,
    options?: ExecOptions,
  ) => {
    const call = { command, shellType, options }
    calls.push(call)
    if (opts.exec) return opts.exec(call)
    return realExec(command, signal, 'bash', options)
  }) as typeof Shell.exec)
  return {
    calls,
    restore: () => {
      pathSpy.mockRestore()
      execSpy.mockRestore()
    },
  }
}

export type StateHarness = {
  setAppState: (f: (prev: AppState) => AppState) => void
  getState: () => AppState
}

export function makeStateHarness(): StateHarness {
  let state = getDefaultAppState()
  return {
    setAppState: f => {
      state = f(state)
    },
    getState: () => state,
  }
}

/** A tool-use context for the main thread (no agentId) over a state harness. */
export function makeContext(
  harness: StateHarness,
  extra: Partial<{ abortController: AbortController; setToolJSX: unknown; agentId: string }> = {},
): ToolUseContext {
  return {
    abortController: extra.abortController ?? new AbortController(),
    getAppState: harness.getState,
    setAppState: harness.setAppState,
    setToolJSX: extra.setToolJSX,
    agentId: extra.agentId,
    toolUseId: 'toolu_ps_test',
    options: {},
  } as unknown as ToolUseContext
}
