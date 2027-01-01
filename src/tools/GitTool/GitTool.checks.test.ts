// `checks` on Git (CLAUDIN_GIT_CHECKS): the test that must pass before a
// commit rides the commit's call and gates it. They run through the runner
// `then` uses (editThen.ts, its own suites); what is pinned here is the Git
// half — the schema field and its switches, the gate in resolveInput, the
// read-only verdict, the classifier input, the permission fold, call()
// leaving every git command unrun after a check that did not pass, and how
// the result and the tool-use line show them.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import { useIsolatedHooksConfig } from 'src/platform/lifecycleHooks/__testutils__/isolatedHooksConfig.js'
import { addSessionHook, type SessionHooksState } from 'src/platform/lifecycleHooks/sessionHooks.js'
import { zodToJsonSchema } from 'src/shared/data/zodToJsonSchema.js'
import type { AttachmentMessage } from 'src/shared/types/message.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { makePermissionContext, resetPermissionState } from 'src/tools/BashTool/__testutils__/permissionContext.js'
import { checkMark, checksLead } from 'src/tools/GitTool/display.js'
import { GIT_CHECKS_ENV, GitTool, type Output } from 'src/tools/GitTool/GitTool.js'
import * as runModule from 'src/tools/GitTool/run.js'
import { batchFailed, formatGitBatchResult } from 'src/tools/GitTool/run.js'
import { renderToolUseMessage } from 'src/tools/GitTool/UI.js'
import * as editThenModule from 'src/tools/shared/editThen/editThen.js'
import { EDIT_THEN_ENV, type ThenRun } from 'src/tools/shared/editThen/editThenShape.js'
import type { Tool, ToolUseContext } from 'src/tools/Tool.js'

useIsolatedHooksConfig()

type MacroGlobal = { MACRO?: { VERSION: string } }
const macroHolder = globalThis as unknown as MacroGlobal
const priorMacro = macroHolder.MACRO
beforeAll(() => {
  // bashToolHasPermission reads MACRO.VERSION, absent under `bun test`.
  macroHolder.MACRO = { ...macroHolder.MACRO, VERSION: macroHolder.MACRO?.VERSION ?? 'test' }
})
afterAll(() => {
  if (priorMacro === undefined) delete macroHolder.MACRO
  else macroHolder.MACRO = priorMacro
})

const restores: Array<() => void> = []
afterEach(() => {
  while (restores.length > 0) restores.pop()!()
  resetPermissionState()
})

type Mode = 'default' | 'bypassPermissions'

/** A context with Bash, in `mode`, whose rules allow `bun test` and git, deny `rm`, with the session hooks given. */
function contextIn(mode: Mode = 'default', hooks: Array<['PreToolUse' | 'PostToolUse', string]> = []): ToolUseContext {
  let state = {
    toolPermissionContext: {
      ...makePermissionContext({ allow: ['Bash(bun test:*)', 'Bash(git add:*)', 'Bash(git commit:*)'], deny: ['Bash(rm:*)'] }),
      mode,
    },
    sessionHooks: new Map() as SessionHooksState,
  } as unknown as AppState
  const setAppState = (update: (prev: AppState) => AppState): void => {
    state = update(state)
  }
  for (const [event, matcher] of hooks) {
    addSessionHook(setAppState, getSessionId(), event, matcher, { type: 'command', command: 'true' })
  }
  return {
    abortController: new AbortController(),
    toolUseId: 'toolu_git_checks',
    getAppState: () => state,
    setAppState,
    options: { tools: [BashTool as unknown as Tool] },
    messages: [],
  } as unknown as ToolUseContext
}

type Input = Parameters<typeof GitTool.call>[0]
const COMMIT = ['git add a.ts', 'git commit -m "feat: a"']

/** One of each shape a check takes, so a schema that drops a field fails the round trip. */
const EVERY_RUN_FIELD: ThenRun[] = [
  { command: 'bun test', ran: true, exitCode: 0, output: ' 3 pass\n' },
  { command: 'git status', ran: true, exitCode: 0, output: 'clean\n', rewrittenTo: 'rtk git status' },
  { command: 'make deploy', ran: false, exitCode: null, output: '', blocked: true, notRun: 'a PreToolUse hook denied it (no deploys)' },
  { command: 'tsc', ran: false, exitCode: null, output: '' },
  { command: 'lint', ran: false, exitCode: null, output: '', overLimit: true },
]

async function resolve(input: Record<string, unknown>, context = contextIn()) {
  return GitTool.resolveInput!(input as Input, context)
}

describe('the schema field', () => {
  type JsonRecord = Record<string, unknown>
  const propertiesOf = (schema: JsonRecord) => schema.properties as JsonRecord

  async function schemaWith(vars: Record<string, string>, seq: string): Promise<JsonRecord> {
    const saved = Object.fromEntries(Object.keys(vars).map(key => [key, process.env[key]]))
    Object.assign(process.env, vars)
    try {
      const fresh = (await import(`src/tools/GitTool/GitTool.js?git-checks=${seq}`)) as typeof import('src/tools/GitTool/GitTool.js')
      return zodToJsonSchema(fresh.GitTool.inputSchema) as JsonRecord
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  }

  test('on by default: a nullable list, described in the field itself', () => {
    const checks = propertiesOf(zodToJsonSchema(GitTool.inputSchema) as JsonRecord).checks as JsonRecord
    expect(checks.description).toContain('no git command runs')
    expect(GitTool.inputSchema.safeParse({ commands: COMMIT, checks: ['bun test'] }).success).toBe(true)
    expect(GitTool.inputSchema.safeParse({ commands: COMMIT, checks: null }).success).toBe(true)
  })

  test(`${GIT_CHECKS_ENV}=0, or ${EDIT_THEN_ENV}=0: the schema main sent, byte for byte`, async () => {
    // Recorded from main (32a0aaa0) before the field existed.
    const main = readFileSync(join(import.meta.dir, '__fixtures__', 'inputSchema.main.json'), 'utf8')
    for (const [vars, seq] of [[{ [GIT_CHECKS_ENV]: '0' }, 'off'], [{ [EDIT_THEN_ENV]: '0' }, 'then-off']] as const) {
      expect(`${JSON.stringify(await schemaWith(vars, seq), null, 2)}\n`).toBe(main)
    }
  })
})

describe('resolveInput — the gate', () => {
  test('checks come back trimmed; none at all, and the key is gone', async () => {
    expect(await resolve({ commands: COMMIT, checks: [' bun test ', ''] })).toEqual({
      ok: true,
      input: { commands: COMMIT, checks: ['bun test'] },
    })
    for (const checks of [null, [], ['  ']]) {
      expect(await resolve({ commands: COMMIT, checks })).toEqual({ ok: true, input: { commands: COMMIT } })
    }
  })

  test('a check that would need a prompt refuses the whole call: it never runs without its gate', async () => {
    const resolved = await resolve({ commands: COMMIT, checks: ['bun run e2e'] })
    expect(resolved).toEqual({
      ok: false,
      denied: true,
      message:
        '`checks` cannot run: `bun run e2e` would need a permission prompt. Nothing in this call ran: run the checks as their own Bash call, or send the git commands without them.',
    })
  })

  test('so does one a rule denies, more than three, or a `cwd`', async () => {
    const denied = await resolve({ commands: COMMIT, checks: ['rm -rf dist'] }, contextIn('bypassPermissions'))
    expect(denied.ok === false && denied.message).toContain('`rm -rf dist` is denied by a permission rule')
    const many = await resolve({ commands: COMMIT, checks: ['bun test', 'bun test a', 'bun test b', 'bun test c'] })
    expect(many.ok === false && many.message).toStartWith('`checks` takes at most 3 commands.')
    // A mistake of the call, where the others were not let run.
    expect([denied, many].map(r => r.ok === false && r.denied)).toEqual([true, undefined])
    const elsewhere = await resolve({ commands: COMMIT, checks: ['bun test'], cwd: '/tmp' })
    expect(elsewhere.ok === false && elsewhere.message).toStartWith('`checks` run in the working directory')
  })

  test('a PostToolUse hook on Git does not refuse them: they run before the git commands', async () => {
    expect((await resolve({ commands: COMMIT, checks: ['bun test'] }, contextIn('default', [['PostToolUse', 'Git']]))).ok).toBe(true)
  })
})

describe('what the permission step and the classifier see', () => {
  test('a call with checks is never read-only, whatever its git commands', () => {
    expect(GitTool.isReadOnly({ commands: ['git status'] })).toBe(true)
    expect(GitTool.isReadOnly({ commands: ['git status'], checks: ['bun test'] })).toBe(false)
    expect(GitTool.isReadOnly({ commands: ['git status'], checks: [] })).toBe(true)
  })

  test('the classifier reads the checks first, then the commands they gate', () => {
    expect(GitTool.toAutoClassifierInput({ commands: COMMIT, checks: ['bun test'] })).toBe(
      'checks, in order:\n$ bun test\n\nthen, if they pass:\ngit add a.ts\ngit commit -m "feat: a"',
    )
    expect(GitTool.toAutoClassifierInput({ commands: COMMIT })).toBe(COMMIT.join('\n'))
  })

  test("a check folds into the batch's verdict, and the call's own input is what is echoed", async () => {
    const input = { commands: COMMIT, checks: ['bun test'] }
    const allowed = await GitTool.checkPermissions(input, contextIn())
    expect(allowed.behavior === 'allow' && allowed.updatedInput).toEqual(input)
    const denied = await GitTool.checkPermissions({ commands: COMMIT, checks: ['rm -rf dist'] }, contextIn())
    expect(denied.behavior).toBe('deny')
  })
})

describe('call', () => {
  const GREEN: ThenRun = { command: 'bun test', ran: true, exitCode: 0, output: '3 pass' }
  const RED: ThenRun = { command: 'bun test', ran: true, exitCode: 1, output: '1 fail' }
  const BATCH: Output = {
    outcomes: COMMIT.map(command => ({ command, effectiveCommand: command, exitCode: 0, output: '', interrupted: false })),
    notRun: [],
  }

  function stub(runs: ThenRun[], extra: { stopsTurn?: boolean; messages?: AttachmentMessage[] } = {}) {
    const ran: string[][] = []
    const thenSpy = spyOn(editThenModule, 'runThen').mockImplementation(async () => ({
      runs,
      messages: extra.messages ?? [],
      stopsTurn: extra.stopsTurn ?? false,
    }))
    const gitSpy = spyOn(runModule, 'runGitBatch').mockImplementation(async options => {
      ran.push([...options.commands])
      return BATCH
    })
    restores.push(() => thenSpy.mockRestore(), () => gitSpy.mockRestore())
    return { ran }
  }

  const call = (input: Input) => GitTool.call(input, contextIn(), (() => {}) as never, {} as never)

  test('a green check: the batch runs, and the result shows the check before it', async () => {
    const { ran } = stub([GREEN])
    const { data } = await call({ commands: COMMIT, checks: ['bun test'] })
    expect(ran).toEqual([COMMIT])
    expect(data.checks).toEqual([GREEN])
    expect(batchFailed(data)).toBe(false)
    expect(formatGitBatchResult(data)).toBe(`$ bun test\n3 pass\n\n$ ${COMMIT[0]}\n\n$ ${COMMIT[1]}`)
  })

  test('a red check: no git command runs, and the result says which check stopped them', async () => {
    const { ran } = stub([RED])
    const { data } = await call({ commands: COMMIT, checks: ['bun test'] })
    expect(ran).toEqual([])
    expect(data).toEqual({ checks: [RED], outcomes: [], notRun: COMMIT })
    expect(batchFailed(data)).toBe(true)
    expect(formatGitBatchResult(data)).toBe(
      '$ bun test\n1 fail\nExit code 1\n\nStopped because the check `bun test` failed — not run: `git add a.ts`, `git commit -m "feat: a"`.',
    )
  })

  test('a check a hook blocked, or a hook that stopped the turn, stops them too', async () => {
    const blocked: ThenRun = { command: 'bun test', ran: false, exitCode: null, output: '', blocked: true, notRun: 'a PreToolUse hook denied it (no)' }
    stub([blocked])
    const { data } = await call({ commands: COMMIT, checks: ['bun test'] })
    expect(data.notRun).toEqual(COMMIT)
    expect(formatGitBatchResult(data)).toContain('Stopped because a hook blocked the check `bun test`')
    restores.pop()!()
    restores.pop()!()

    const stop = { type: 'attachment', attachment: { type: 'hook_stopped_continuation' } } as unknown as AttachmentMessage
    const { ran } = stub([GREEN], { stopsTurn: true, messages: [stop] })
    const stopped = await call({ commands: COMMIT, checks: ['bun test'] })
    expect(ran).toEqual([])
    expect(stopped.newMessages).toEqual([stop])
    expect(formatGitBatchResult(stopped.data)).toContain('Stopped because a hook stopped the turn')
  })

  test('with no checks the call is what it always was', async () => {
    const { ran } = stub([])
    const { data, newMessages } = await call({ commands: COMMIT })
    expect(ran).toEqual([COMMIT])
    expect(data).toBe(BATCH)
    expect(newMessages).toBeUndefined()
  })
})

describe('how a call with checks is shown', () => {
  test('the tool-use line leads with them, as they run first', () => {
    const render = (input: Record<string, unknown>, verbose = false) => renderToolUseMessage(input, { verbose })
    expect(render({ commands: COMMIT, checks: ['bun test'] })).toBe(`bun test → git add a.ts · +1 more`)
    expect(render({ commands: ['git status'], checks: ['bun test', 'tsc'] })).toBe('bun test → tsc → git status')
    expect(render({ commands: COMMIT }, true)).toBe(COMMIT.join(' · '))
    expect(checksLead(null)).toBe('')
  })

  test('each check row wears its mark', () => {
    expect(checkMark({ ran: true, exitCode: 0 })).toEqual({ mark: '✓', color: 'success' })
    expect(checkMark({ ran: true, exitCode: 2 })).toEqual({ mark: '✗', color: 'error' })
    expect(checkMark({ ran: false, exitCode: null, blocked: true })).toEqual({ mark: '✗', color: 'error' })
    expect(checkMark({ ran: false, exitCode: null })).toEqual({ mark: '⊘' })
  })

  test('the result rows use that mark', () => {
    const src = readFileSync(join(import.meta.dir, 'UI.tsx'), 'utf8')
    expect(src).toContain('const { mark, color } = checkMark(run)')
  })

  test('the output schema keeps every field the rows read, so a resumed transcript still shows them', () => {
    // The TUI renders a result through outputSchema.safeParse (UserToolSuccessMessage.tsx), which drops
    // what the schema does not list.
    const result: Output = { checks: EVERY_RUN_FIELD, outcomes: [], notRun: COMMIT }
    expect(GitTool.outputSchema!.parse(result)).toEqual(result)
  })
})
