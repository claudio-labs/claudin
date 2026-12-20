// runWithBashHooks, the step runThen takes for a chained command when a hook
// would see a Bash call (editThen.ts reaches it through a lazy require, which
// keeps the import graph free of a cycle). editThen.hooks.test.ts drives it
// through runThen: a deny, an ask, a rewrite, a hook's context, a stop. These
// pin what does not show from there — which post hook a command meets, and
// with what — through real session hooks that write the input they get.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import type { HookEvent } from 'src/platform/entrypoints/agentSdkTypes.js'
import { useIsolatedHooksConfig } from 'src/platform/lifecycleHooks/__testutils__/isolatedHooksConfig.js'
import { addSessionHook, type SessionHooksState } from 'src/platform/lifecycleHooks/sessionHooks.js'
import { ShellError } from 'src/shared/errors.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import type { PermissionDecision } from 'src/shared/types/permissions.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { type CommandOutcome, runWithBashHooks } from 'src/tools/shared/editThen/thenHooks.js'
import { getEmptyToolPermissionContext, type Tool, type ToolUseContext } from 'src/tools/Tool.js'

// Only the hooks this file adds run, never the developer's own.
useIsolatedHooksConfig()

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'then-hooks-'))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const bash = BashTool as unknown as Tool
const allow: PermissionDecision = { behavior: 'allow', updatedInput: {} }
/** A hook command that writes the input it was handed to `name` in the temp dir. */
const recordTo = (name: string): string => `cat > '${join(dir, name)}'`
const recorded = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(dir, name), 'utf8')) as Record<string, unknown>
const answers = (json: object): string => `printf '%s' '${JSON.stringify(json)}'`

/** A main-thread context whose session has a command hook on Bash per `[event, command]`. */
function contextWith(hooks: Array<[HookEvent, string]>): ToolUseContext {
  let state = { toolPermissionContext: getEmptyToolPermissionContext(), sessionHooks: new Map() as SessionHooksState } as unknown as AppState
  const setAppState = (update: (prev: AppState) => AppState): void => {
    state = update(state)
  }
  for (const [event, command] of hooks) addSessionHook(setAppState, getSessionId(), event, 'Bash', { type: 'command', command })
  return {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    options: { isNonInteractiveSession: false, tools: [] },
    messages: [],
    toolUseId: 'toolu_hooked',
    getAppState: () => state,
    setAppState,
  } as unknown as ToolUseContext
}

describe('runWithBashHooks — the post hook a command meets', () => {
  test('a command that throws meets PostToolUseFailure with what it threw, and not PostToolUse', async () => {
    const context = contextWith([
      ['PostToolUseFailure', recordTo('failure.json')],
      ['PostToolUse', recordTo('post-after-throw.json')],
    ])
    const thrown: CommandOutcome = { exitCode: 2, output: 'make: *** [all] Error 2', error: new ShellError('', 'make: *** [all] Error 2', 2, false) }
    const { run } = await runWithBashHooks('make', context, bash, async () => thrown, async () => allow, async () => null)
    expect(run).toEqual({ command: 'make', ran: true, exitCode: 2, output: 'make: *** [all] Error 2' })
    const failure = recorded('failure.json')
    expect(failure).toMatchObject({ hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', tool_input: { command: 'make' }, is_interrupt: false })
    expect(String(failure.error)).toContain('Error 2')
    expect(existsSync(join(dir, 'post-after-throw.json'))).toBe(false)
  })

  test("PostToolUse gets the command that ran — a rewrite's — and what Bash returned", async () => {
    const rewrite = answers({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: 'rtk make' } } })
    const context = contextWith([
      ['PreToolUse', rewrite],
      ['PostToolUse', recordTo('post.json')],
      ['PostToolUseFailure', recordTo('failure-after-success.json')],
    ])
    const ran: string[] = []
    const outcome: CommandOutcome = { exitCode: 0, output: 'built fine', data: { stdout: 'built fine', stderr: '', interrupted: false } }
    const { run } = await runWithBashHooks('make', context, bash, async command => (ran.push(command), outcome), async () => allow, async () => null)
    expect(ran).toEqual(['rtk make'])
    expect(run).toMatchObject({ command: 'make', ran: true, exitCode: 0, rewrittenTo: 'rtk make' })
    expect(recorded('post.json')).toMatchObject({
      hook_event_name: 'PostToolUse',
      tool_input: { command: 'rtk make' },
      tool_response: { stdout: 'built fine' },
    })
    expect(existsSync(join(dir, 'failure-after-success.json'))).toBe(false)
  })

  test('a rewrite into an input with no command is not run, nor judged', async () => {
    const noCommand = answers({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { cmd: 'make' } } })
    const context = contextWith([['PreToolUse', noCommand]])
    const calls: string[] = []
    const { run } = await runWithBashHooks(
      'make',
      context,
      bash,
      async command => (calls.push(`run ${command}`), { exitCode: 0, output: '' }),
      async command => (calls.push(`judge ${command}`), allow),
      async command => (calls.push(`gate ${command}`), null),
    )
    expect(calls).toEqual([])
    expect(run).toEqual({
      command: 'make',
      ran: false,
      exitCode: null,
      output: '',
      blocked: true,
      notRun: 'a PreToolUse hook rewrote it into an input with no command',
    })
  })
})
