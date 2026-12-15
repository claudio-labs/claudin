// Drives PowerShellTool.call() on a machine with no pwsh. Two seams are
// replaced with spies (no mock.module, so nothing leaks past the file):
//   - getCachedPowerShellPath answers a path, so the pre-flight passes;
//   - Shell.exec runs the command through the REAL bash provider instead of
//     pwsh, recording the options PowerShellTool handed it.
// Everything between — progress loop, foreground registration, backgrounding,
// result mapping — runs for real. Commands must therefore be valid bash; the
// tests are about the tool's wiring, not PowerShell semantics.
//
// `astFixtures: true` adds a third spy, for suites that are about PowerShell
// semantics: parsePowerShellCommand's spawn of pwsh (execa) is answered with
// what a real pwsh printed for that command, captured by
// scripts/codegen/capture-powershell-ast.ts into ../__fixtures__/ast/. Only an
// argv that decodes to the parse script production builds is answered, so the
// encoding and every transform after the spawn run for real. A command with no
// fixture is recorded in `parseMisses` and falls through to the real execa —
// which fails on the fake path, the same as without the option.
import { spyOn } from 'bun:test'
import * as execaModule from 'execa'
import type { AppState } from 'src/terminal/state/AppStateStore.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { parsePowerShellCommand } from 'src/platform/shell/powershell/parser.js'
import * as powershellDetection from 'src/platform/shell/powershellDetection.js'
import * as Shell from 'src/platform/shell/Shell.js'
import type { ExecOptions } from 'src/platform/shell/Shell.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { decodeParseInvocation, loadAstFixtures } from 'src/tools/PowerShellTool/__testutils__/astFixtures.js'

const realExec = Shell.exec
const realExeca = execaModule.execa

export type ExecCall = { command: string; shellType: string; options: ExecOptions | undefined }

export type FakePwsh = {
  calls: ExecCall[]
  /** Commands parsed with `astFixtures` on that had no captured fixture. */
  parseMisses: string[]
  restore: () => void
}

/** The fields of an execa result parsePowerShellCommandImpl reads. */
type ParseSpawnResult = { stdout: string; stderr: string; exitCode: number; failed: boolean; timedOut: boolean }

/**
 * Install the spies. `exec` overrides what the exec seam does (default:
 * run through bash); `pwshPath` null makes the pre-flight report no pwsh;
 * `astFixtures` answers the parser's pwsh spawn from the captured fixtures.
 */
export function installFakePwsh(
  opts: {
    pwshPath?: string | null
    exec?: (call: ExecCall) => ReturnType<typeof Shell.exec>
    astFixtures?: boolean
  } = {},
): FakePwsh {
  const calls: ExecCall[] = []
  const parseMisses: string[] = []
  const pwshPath = opts.pwshPath === undefined ? '/opt/fake/pwsh' : opts.pwshPath
  const pathSpy = spyOn(powershellDetection, 'getCachedPowerShellPath').mockImplementation(async () => pwshPath)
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
  const execaSpy = opts.astFixtures ? spyOnParseSpawn(pwshPath, parseMisses) : undefined
  return {
    calls,
    parseMisses,
    restore: () => {
      pathSpy.mockRestore()
      execSpy.mockRestore()
      if (execaSpy) {
        execaSpy.mockRestore()
        // A fixture-backed parse is a VALID result, which the parser memoizes
        // for the rest of the run; drop it so no later suite inherits an AST.
        parsePowerShellCommand.cache.clear()
      }
    },
  }
}

function spyOnParseSpawn(pwshPath: string | null, parseMisses: string[]): { mockRestore: () => void } {
  const fixtures = loadAstFixtures()
  // An earlier suite may have memoized a result for one of these commands.
  parsePowerShellCommand.cache.clear()
  return spyOn(execaModule, 'execa').mockImplementation(((file: unknown, args: unknown, options: unknown) => {
    if (file === pwshPath && Array.isArray(args)) {
      const command = decodeParseInvocation(args as string[])
      if (command !== null) {
        const fixture = fixtures.get(command)
        if (fixture) {
          const result: ParseSpawnResult = {
            stdout: JSON.stringify(fixture.output),
            stderr: '',
            exitCode: 0,
            failed: false,
            timedOut: false,
          }
          return Promise.resolve(result)
        }
        parseMisses.push(command)
      }
    }
    return (realExeca as (file: unknown, args: unknown, options: unknown) => unknown)(file, args, options)
  }) as unknown as typeof execaModule.execa)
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
