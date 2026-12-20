// `then` and the lifecycle hooks. Until 2026-12-20 thenSkipReason dropped the
// commands when "a PreToolUse or PostToolUse hook is configured, and it would
// not see them". The lookup behind it, hasHookForEvent, is true for ANY
// matcher of the event (matching.ts: "Intentionally over-approximates"), so
// the most common hook there is — a formatter on PostToolUse `Write` — turned
// `then` off for the whole session, although no hook would have seen a Bash
// call either way. Now each command meets the Bash hooks as the Bash call it
// stands for (thenHooks.ts), and the only hook that drops `then` is a
// PostToolUse one on the call's own tool: it runs after the call, so after
// the commands.
//
// Nothing is mocked but Bash itself: the hooks are real session hooks in the
// app state the context hands out, run by the real hook runner, and the hook
// lookup and the Bash permission check are the defaults. The config dir
// points at an empty directory for the file, so the developer's own
// settings.json hooks are not what the tests read.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  getInitJsonSchema,
  getRegisteredHooks,
  getSessionId,
  registerHookCallbacks,
  setInitJsonSchema,
} from 'src/platform/bootstrap/state.js'
import type { HookInput } from 'src/platform/entrypoints/agentSdkTypes.js'
import { resetHooksConfigSnapshot } from 'src/platform/lifecycleHooks/hooksConfigSnapshot.js'
import { getMatchingHooks, hasHookForEvent } from 'src/platform/lifecycleHooks/matching.js'
import { addSessionHook, type SessionHooksState } from 'src/platform/lifecycleHooks/sessionHooks.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import type { PermissionDecision, PermissionDecisionReason } from 'src/shared/types/permissions.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import { BashTool } from 'src/tools/BashTool/BashTool.js'
import { makePermissionContext, resetPermissionState } from 'src/tools/BashTool/__testutils__/permissionContext.js'
import {
  DEFAULT_EDIT_THEN_DEPS,
  type EditThenDeps,
  formatThen,
  runThen,
  THEN_HOOKS_ENV,
  thenSkipReason,
} from 'src/tools/shared/editThen/editThen.js'
import { thenFailed } from 'src/tools/shared/editThen/editThenShape.js'
import type { Tool, ToolUseContext } from 'src/tools/Tool.js'

const OLD_HOOK_REASON = 'a PreToolUse or PostToolUse hook is configured, and it would not see them'
const OWN_TOOL_REASON = 'a PostToolUse hook runs after this Edit call, and the commands would run before it'

type MacroGlobal = { MACRO?: { VERSION: string } }
const macroHolder = globalThis as unknown as MacroGlobal

let configDir = ''
const priorConfigDir = process.env.CLAUDIN_CONFIG_DIR
const priorMacro = macroHolder.MACRO
let priorInitSchema: ReturnType<typeof getInitJsonSchema> = null
let priorRegisteredHooks: ReturnType<typeof getRegisteredHooks> = null

/** Drop what the process read of settings and hooks, so the next read sees the current config dir. */
function forgetSettings(): void {
  resetSettingsCache()
  // Also clears the SDK init state (bootstrap STATE); put back in afterAll.
  resetHooksConfigSnapshot()
}

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'editThen-hooks-config-'))
  priorInitSchema = getInitJsonSchema()
  priorRegisteredHooks = getRegisteredHooks()
  process.env.CLAUDIN_CONFIG_DIR = configDir
  forgetSettings()
  // bashToolHasPermission reads MACRO.VERSION, absent under `bun test`.
  macroHolder.MACRO = { ...macroHolder.MACRO, VERSION: macroHolder.MACRO?.VERSION ?? 'test' }
})

afterEach(() => {
  resetPermissionState()
  delete process.env[THEN_HOOKS_ENV]
})

afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = priorConfigDir
  forgetSettings()
  if (priorInitSchema) setInitJsonSchema(priorInitSchema)
  if (priorRegisteredHooks) registerHookCallbacks(priorRegisteredHooks)
  if (priorMacro === undefined) delete macroHolder.MACRO
  else macroHolder.MACRO = priorMacro
  rmSync(configDir, { recursive: true, force: true })
})

type Event = 'PreToolUse' | 'PostToolUse'
type Session = { context: ToolUseContext; appState: () => AppState }

const FORMATTER = 'prettier --write .'

/** A hook command that prints `json` as its answer. */
const answers = (json: object): string => `printf '%s' '${JSON.stringify(json)}'`

/**
 * A main-thread context with Bash, in `mode`, whose rules allow `bun test` and
 * `tsc`, with the session hooks of `hooks` — each `[event, matcher, command]`
 * a command hook.
 */
function sessionWith(
  hooks: Array<[Event, string, string?]>,
  mode: 'default' | 'bypassPermissions' = 'default',
): Session {
  const sessionHooks: SessionHooksState = new Map()
  let state = {
    toolPermissionContext: { ...makePermissionContext({ allow: ['Bash(bun test:*)', 'Bash(tsc:*)'] }), mode },
    sessionHooks,
  } as unknown as AppState
  const setAppState = (update: (prev: AppState) => AppState): void => {
    state = update(state)
  }
  for (const [event, matcher, command = FORMATTER] of hooks) {
    addSessionHook(setAppState, getSessionId(), event, matcher, { type: 'command', command })
  }
  const context = {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(10),
    options: { isNonInteractiveSession: false, tools: [BashTool as unknown as Tool] },
    messages: [],
    toolUseId: 'toolu_then',
    getAppState: () => state,
    setAppState,
  } as unknown as ToolUseContext
  return { context, appState: () => state }
}

/** The hooks that would fire for a Bash call of `command`, as the hook runner asks. */
async function hooksSeeingBash(session: Session, event: Event, command: string) {
  const input = {
    hook_event_name: event,
    session_id: getSessionId(),
    transcript_path: '',
    cwd: process.cwd(),
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: 'toolu_then',
    ...(event === 'PostToolUse' ? { tool_response: {} } : {}),
  } as unknown as HookInput
  return getMatchingHooks(session.appState(), getSessionId(), event, input)
}

describe('which hooks drop `then`', () => {
  test('with no hook configured, an allowed `bun test` may run', async () => {
    const session = sessionWith([])
    expect(hasHookForEvent('PreToolUse', session.appState(), getSessionId())).toBe(false)
    expect(hasHookForEvent('PostToolUse', session.appState(), getSessionId())).toBe(false)
    expect(await thenSkipReason(['bun test'], session.context, undefined, 'Edit')).toBeNull()
  })

  test('a PostToolUse hook that only matches Write does not drop `then` on an Edit', async () => {
    const session = sessionWith([['PostToolUse', 'Write']])
    // The premise, on the real matching path: no hook fires for the Bash call
    // `then` stands in for, before or after it.
    expect(await hooksSeeingBash(session, 'PreToolUse', 'bun test')).toEqual([])
    expect(await hooksSeeingBash(session, 'PostToolUse', 'bun test')).toEqual([])
    expect(await thenSkipReason(['bun test'], session.context, undefined, 'Edit')).toBeNull()
  })

  test('a PreToolUse hook on the call itself does not drop `then`: it runs before the commands', async () => {
    const session = sessionWith([['PreToolUse', 'Edit|Write']])
    expect(await hooksSeeingBash(session, 'PreToolUse', 'bun test')).toEqual([])
    expect(await thenSkipReason(['bun test'], session.context, undefined, 'Edit')).toBeNull()
  })

  test('a hook that matches Bash does not drop `then`: each command meets it', async () => {
    const matchers: Array<[Event, string]> = [
      ['PreToolUse', 'Bash'],
      ['PostToolUse', 'Bash'],
      ['PostToolUse', 'Write|Bash'],
      ['PreToolUse', '*'],
      ['PreToolUse', ''],
      ['PostToolUse', '^Ba.*'],
    ]
    for (const [event, matcher] of matchers) {
      const session = sessionWith([[event, matcher]])
      expect(await hooksSeeingBash(session, event, 'bun test')).toHaveLength(1)
      expect(await thenSkipReason(['bun test'], session.context, undefined, 'Edit')).toBeNull()
    }
  })

  test("a PostToolUse hook that takes the call's own tool drops `then`, by any matcher form", async () => {
    for (const matcher of ['Edit', 'Write|Edit', '*', '', '^Ed.*']) {
      const session = sessionWith([['PostToolUse', matcher]])
      expect(await thenSkipReason(['bun test'], session.context, undefined, 'Edit')).toBe(OWN_TOOL_REASON)
    }
  })

  test(`${THEN_HOOKS_ENV}=0: any PreToolUse or PostToolUse hook drops \`then\`, as before`, async () => {
    process.env[THEN_HOOKS_ENV] = '0'
    for (const hook of [['PostToolUse', 'Write'], ['PreToolUse', 'Bash']] as Array<[Event, string]>) {
      expect(await thenSkipReason(['bun test'], sessionWith([hook]).context, undefined, 'Edit')).toBe(OLD_HOOK_REASON)
    }
  })

  test('without the allow rule the same command is dropped for its prompt, not for a hook', async () => {
    const session = sessionWith([])
    expect(await thenSkipReason(['bun run deploy'], session.context)).toBe(
      '`bun run deploy` would need a permission prompt',
    )
  })
})

/** The real lookups and verdicts, with Bash replaced by a recorder. */
function recordingDeps(overrides: Partial<EditThenDeps> = {}): EditThenDeps & { ran: string[] } {
  const ran: string[] = []
  return {
    ...DEFAULT_EDIT_THEN_DEPS,
    ran,
    runCommand: async command => {
      ran.push(command)
      return { exitCode: 0, output: `out of ${command}`, data: { stdout: `out of ${command}`, stderr: '' } }
    },
    ...overrides,
  }
}

const allowRewrite = async (): Promise<PermissionDecision> => ({ behavior: 'allow', updatedInput: {} })

describe('each command meets the Bash hooks', () => {
  test('a PreToolUse deny keeps it from running: a check that did not pass, and nothing after it runs', async () => {
    // Denies `bun test` only (the hook reads its input on stdin), so `tsc`
    // not running is the chain stopping, not the hook denying it too.
    const deny = `grep -q '"command":"bun test"' && ${answers({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'no tests on Fridays',
      },
    })} || true`
    const { context } = sessionWith([['PreToolUse', 'Bash', deny]])
    const deps = recordingDeps()
    const { runs } = await runThen(['bun test', 'tsc'], context, deps)
    expect(deps.ran).toEqual([])
    expect(runs[0]).toMatchObject({ command: 'bun test', ran: false, blocked: true })
    expect(runs[0]!.notRun).toContain('no tests on Fridays')
    expect(runs[1]).toEqual({ command: 'tsc', ran: false, exitCode: null, output: '' })
    expect(thenFailed({ then: runs })).toBe(true)
    expect(formatThen(runs, undefined)).toContain('Not run, a PreToolUse hook denied it (')

    // The control: the same hook lets `tsc` run when it comes first.
    const alone = recordingDeps()
    await runThen(['tsc'], context, alone)
    expect(alone.ran).toEqual(['tsc'])
  })

  test('a PreToolUse ask is not run: a chained command never opens a dialog', async () => {
    const ask = answers({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } })
    const { context } = sessionWith([['PreToolUse', 'Bash', ask]])
    const deps = recordingDeps()
    const { runs } = await runThen(['bun test'], context, deps)
    expect(deps.ran).toEqual([])
    expect(runs[0]).toMatchObject({ ran: false, blocked: true })
    expect(runs[0]!.notRun).toContain('never opens a dialog')
  })

  // The rtk hook of the 12-18 census: an input and a reason, no decision.
  const rtk = answers({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecisionReason: 'RTK auto-rewrite',
      updatedInput: { command: 'rtk bun test' },
    },
  })

  test('a rewrite runs once the verdict on the rewritten command allows it, and the result says who wrote it', async () => {
    const { context } = sessionWith([['PreToolUse', 'Bash', rtk]])
    const judged: Array<[string, string]> = []
    const deps = recordingDeps({
      judgeRewrite: async (command, original) => (judged.push([command, original]), allowRewrite()),
    })
    const { runs } = await runThen(['bun test'], context, deps)
    expect(judged).toEqual([['rtk bun test', 'bun test']])
    expect(deps.ran).toEqual(['rtk bun test'])
    expect(runs[0]).toMatchObject({ command: 'bun test', ran: true, exitCode: 0, rewrittenTo: 'rtk bun test' })
    expect(formatThen(runs, undefined)).toContain('$ rtk bun test  (a PreToolUse hook rewrote `bun test`)')
  })

  test('a rewrite the verdict does not allow is not run, and says why', async () => {
    const { context } = sessionWith([['PreToolUse', 'Bash', rtk]])
    const deps = recordingDeps({
      judgeRewrite: async () => ({ behavior: 'deny', message: 'auto mode blocked rtk', decisionReason: { type: 'other', reason: 'x' } }),
    })
    const { runs } = await runThen(['bun test', 'tsc'], context, deps)
    expect(deps.ran).toEqual([])
    expect(runs[0]).toMatchObject({ ran: false, blocked: true })
    expect(runs[0]!.notRun).toBe('a PreToolUse hook rewrote it to `rtk bun test`, which is not allowed here (auto mode blocked rtk)')
  })

  test('the default verdict on a rewrite is the engine: in default mode, a command no rule allows does not run', async () => {
    const { context } = sessionWith([['PreToolUse', 'Bash', rtk]])
    const deps = recordingDeps()
    const { runs } = await runThen(['bun test'], context, deps)
    expect(deps.ran).toEqual([])
    expect(runs[0]).toMatchObject({ ran: false, blocked: true })
    expect(runs[0]!.notRun).toContain('rewrote it to `rtk bun test`')
  })

  test('and in bypass mode it does', async () => {
    const { context } = sessionWith([['PreToolUse', 'Bash', rtk]], 'bypassPermissions')
    const deps = recordingDeps()
    const { runs } = await runThen(['bun test'], context, deps)
    expect(deps.ran).toEqual(['rtk bun test'])
    expect(runs[0]).toMatchObject({ ran: true, rewrittenTo: 'rtk bun test' })
  })

  test("a PostToolUse hook's context comes back as the call's messages", async () => {
    const context_ = answers({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'lint is clean' } })
    const { context } = sessionWith([['PostToolUse', 'Bash', context_]])
    const deps = recordingDeps()
    const { runs, messages } = await runThen(['bun test'], context, deps)
    expect(deps.ran).toEqual(['bun test'])
    expect(runs[0]).toMatchObject({ ran: true, exitCode: 0 })
    const added = messages.flatMap(m => (m.attachment.type === 'hook_additional_context' ? m.attachment.content : []))
    expect(added).toEqual(['lint is clean'])
  })

  test('a hook that stops the turn stops the chain after its command, and the stop reaches the loop', async () => {
    const stop = answers({ continue: false, stopReason: 'enough for today' })
    const { context } = sessionWith([['PostToolUse', 'Bash', stop]])
    const deps = recordingDeps()
    const { runs, messages, stopsTurn } = await runThen(['bun test', 'tsc'], context, deps)
    expect(deps.ran).toEqual(['bun test'])
    expect(runs[1]).toMatchObject({ command: 'tsc', ran: false, notRun: 'a hook stopped the turn' })
    expect(messages.some(m => m.attachment.type === 'hook_stopped_continuation')).toBe(true)
    // What Git's checks read to leave the commit unrun.
    expect(stopsTurn).toBe(true)
  })

  test('a hook on another tool is not dispatched: the commands run as they always did', async () => {
    const deny = answers({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } })
    const { context } = sessionWith([['PreToolUse', 'Write', deny]])
    const deps = recordingDeps()
    const { runs, messages } = await runThen(['bun test'], context, deps)
    expect(deps.ran).toEqual(['bun test'])
    expect(runs).toEqual([{ command: 'bun test', ran: true, exitCode: 0, output: 'out of bun test' }])
    expect(messages).toEqual([])
  })

  test(`${THEN_HOOKS_ENV}=0: no hook is dispatched`, async () => {
    process.env[THEN_HOOKS_ENV] = '0'
    const deny = answers({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } })
    const { context } = sessionWith([['PreToolUse', 'Bash', deny]])
    const deps = recordingDeps()
    await runThen(['bun test'], context, deps)
    expect(deps.ran).toEqual(['bun test'])
  })
})

describe("a command the call's own permission did not judge, where a hook sees it", () => {
  // A hook that answers nothing: no verdict, so the command needs one of its own.
  const silent = 'true'

  test('with no verdict from the hook, one no rule allows does not run', async () => {
    const { context } = sessionWith([['PreToolUse', 'Bash', silent]])
    const deps = recordingDeps()
    const { runs } = await runThen(['bun run deploy', 'bun test'], context, deps)
    expect(deps.ran).toEqual([])
    expect(runs[0]).toMatchObject({ command: 'bun run deploy', ran: false, blocked: true })
    expect(runs[0]!.notRun).toBe(
      'what allowed this call did not judge it, and as a Bash call of its own it needs a permission prompt',
    )
    expect(runs[1]).toMatchObject({ command: 'bun test', ran: false })
  })

  test("controls: a rule allows it, the hook's allow stands for the verdict, or a mode allowed the call", async () => {
    const { context } = sessionWith([['PreToolUse', 'Bash', silent]])
    const ruled = recordingDeps()
    await runThen(['bun test'], context, ruled)
    expect(ruled.ran).toEqual(['bun test'])

    const allow = answers({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } })
    const hooked = recordingDeps()
    await runThen(['bun run deploy'], sessionWith([['PreToolUse', 'Bash', allow]]).context, hooked)
    expect(hooked.ran).toEqual(['bun run deploy'])

    const byMode: PermissionDecisionReason = { type: 'mode', mode: 'bypassPermissions' }
    const moded = recordingDeps()
    await runThen(['bun run deploy'], { ...context, permissionDecisionReason: byMode }, moded)
    expect(moded.ran).toEqual(['bun run deploy'])
  })
})
