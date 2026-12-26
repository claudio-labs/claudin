// Cover for BashTool.tsx: the tool's own surface (names, summaries, the
// read-only and search classification, the result mapping) and call()'s
// passing, interrupted and failed-before-it-ran paths. Shell.exec is a spy
// answering a run that has already ended (no mock.module, nothing spawned);
// what happens to a run ShellCommand stopped is BashTool.sizeKill.test.ts.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { TaskOutput } from 'src/agent/tasks/TaskOutput.js'
import { SandboxManager } from 'src/platform/sandbox/sandbox-adapter.js'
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
    status: 'completed',
    result: Promise.resolve(result),
    taskOutput: new TaskOutput(`bash-cover-${process.pid}-${++seq}`, null),
    background: () => false,
    kill: () => {},
    cleanup: () => {},
  }
  spies.push(spyOn(Shell, 'exec').mockImplementation((async () => command) as typeof Shell.exec))
}

function context(abortController = new AbortController()): ToolUseContext {
  let state = getDefaultAppState()
  return {
    abortController,
    getAppState: () => state,
    setAppState: (f: (prev: AppState) => AppState) => {
      state = f(state)
    },
    toolUseId: 'toolu_bash_cover',
    options: {},
  } as unknown as ToolUseContext
}

const ok = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '', interrupted: false })

describe('BashTool — its surface', () => {
  test('description and prompt', async () => {
    expect(await BashTool.description({ command: 'ls', description: 'List files' })).toBe('List files')
    expect(await BashTool.description({ command: 'ls' })).toBe('Run shell command')
    expect(await BashTool.prompt()).toContain('Executes a bash command')
  })

  test('a read-only command is read-only and concurrency-safe; a write is neither', () => {
    expect(BashTool.isReadOnly({ command: 'ls' })).toBe(true)
    expect(BashTool.isConcurrencySafe({ command: 'ls' })).toBe(true)
    expect(BashTool.isReadOnly({ command: 'rm -rf build' })).toBe(false)
    expect(BashTool.isConcurrencySafe({ command: 'rm -rf build' })).toBe(false)
  })

  test('the classifier reads the command, and every hook `if` matches', async () => {
    expect(BashTool.toAutoClassifierInput({ command: 'git status' })).toBe('git status')
    const matcher = await BashTool.preparePermissionMatcher!({ command: 'git push' })
    expect(matcher('Bash(npm test)')).toBe(true)
  })

  test('search/read classification, and an input the schema refuses is neither', () => {
    expect(BashTool.isSearchOrReadCommand!({ command: 'grep -r foo src' })).toMatchObject({ isSearch: true })
    expect(BashTool.isSearchOrReadCommand!({ nope: 1 } as never)).toEqual({ isSearch: false, isRead: false, isList: false })
  })

  test('user-facing name: Bash, or the file edit a sed -i stands for', () => {
    expect(BashTool.userFacingName(undefined as never)).toBe('Bash')
    expect(BashTool.userFacingName({ command: 'echo hi' })).toBe('Bash')
    expect(BashTool.userFacingName({ command: "sed -i 's/a/b/' notes.txt" })).not.toBe('Bash')
  })

  test('summary and activity line: the description first, else the command', () => {
    expect(BashTool.getToolUseSummary!(undefined)).toBeNull()
    expect(BashTool.getToolUseSummary!({ command: 'ls -la', description: 'List' })).toBe('List')
    expect(BashTool.getToolUseSummary!({ command: 'ls -la' })).toBe('ls -la')
    expect(BashTool.getActivityDescription!(undefined)).toBe('Running command')
    expect(BashTool.getActivityDescription!({ command: 'ls -la' })).toBe('Running ls -la')
    expect(BashTool.getActivityDescription!({ command: 'npm test', description: ' Running the test suite ' })).toBe('Running the test suite')
    expect(BashTool.getActivityDescription!({ command: 'npm test', description: ' ' })).toBe('Running npm test')
  })

  test('search text joins stdout and stderr, and truncation reads both', () => {
    expect(BashTool.extractSearchText!({ stdout: 'out', stderr: '' } as never)).toBe('out')
    expect(BashTool.extractSearchText!({ stdout: 'out', stderr: 'err' } as never)).toBe('out\nerr')
    expect(BashTool.isResultTruncated!({ stdout: 'a', stderr: 'b', interrupted: false } as never)).toBe(false)
  })

  test('structured content replaces the whole result block', () => {
    const structuredContent = [{ type: 'text' as const, text: 'structured' }]
    const block = BashTool.mapToolResultToToolResultBlockParam(
      { stdout: 'ignored', stderr: '', interrupted: false, structuredContent } as never,
      'toolu_1',
    )
    expect(block).toEqual({ tool_use_id: 'toolu_1', type: 'tool_result', content: structuredContent })
  })
})

describe('BashTool.call — runs that end', () => {
  test('a passing run returns its output, leading and trailing empty lines dropped', async () => {
    execEndsWith(ok('\nhello\nworld\n\n'))
    const { data } = await BashTool.call({ command: 'printf x' }, context())
    expect(data).toMatchObject({ stdout: 'hello\nworld', stderr: '', interrupted: false, isImage: false })
  })

  test('a run the user interrupted to send a new message returns, marked interrupted', async () => {
    const controller = new AbortController()
    controller.abort('interrupt')
    execEndsWith({ code: 137, stdout: 'partial\n', stderr: '', interrupted: true })
    const { data } = await BashTool.call({ command: 'sleep 30' }, context(controller))
    expect(data.interrupted).toBe(true)
    expect(data.stdout).toContain('partial')
  })

  test('a shell that failed before the command ran throws its message', async () => {
    execEndsWith({ code: 1, stdout: '', stderr: 'gone', interrupted: false, preSpawnError: 'Working directory is gone' })
    await expect(BashTool.call({ command: 'ls' }, context())).rejects.toThrow('Working directory is gone')
  })
})
