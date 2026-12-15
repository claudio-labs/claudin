// Cover for StatusLine.tsx, written ahead of the remote-mode deletion, which
// removes the `...(getIsRemoteMode() && { remote: … })` spread from the input
// the status-line command receives. That flag is never set, so the `remote`
// key is absent today and stays absent after the deletion: the exact-JSON
// assertion below holds on both sides. Nothing here sets or mocks
// getIsRemoteMode.
//
// The suite pins: statusLineShouldDisplay; the JSON the command is handed
// (base hook input, model id and display name, workspace dirs, version,
// output style, cost, context window, the 200k flag) and the optional parts —
// session name, rate-limit windows, vim mode, main-thread agent, worktree —
// present only when their source is set; when the command runs (at once on
// mount; debounced 300 ms on a new assistant reply, permission mode, vim mode
// or model, with rapid changes coalesced; at once on a changed command), which
// runs log their result (the first, and the first after a command change);
// that a superseded run is aborted and its late output dropped, an unchanged
// output leaves the state alone and a failing run keeps the last output; that
// unmount aborts the run in flight and cancels a pending refresh; the
// untrusted-workspace notice; and the render (dimmed output, padding, the row
// fullscreen reserves while loading).
//
// The command runner is a `spyOn` on hooks.js' executeStatusLineCommand,
// restored after each test, except in one end-to-end test that runs a temp
// shell script as the configured command (set through setFlagSettingsInline,
// never the developer's settings) and reads back the JSON it got on stdin.
// Timers are recorded and every one still pending is cleared after each test:
// the debounce, and the notification timeout the trust notice arms.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'

import { calculateContextPercentages, getContextWindowForModel } from 'src/agent/context/context.js'
import {
  getTotalAPIDuration,
  getTotalCost,
  getTotalInputTokens,
  getTotalLinesAdded,
  getTotalLinesRemoved,
  getTotalOutputTokens,
} from 'src/agent/cost-tracker.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import {
  getFlagSettingsInline,
  getIsInteractive,
  getMainThreadAgentType,
  getOriginalCwd,
  getSdkBetas,
  getSessionId,
  getSessionTrustAccepted,
  setFlagSettingsInline,
  setIsInteractive,
  setMainThreadAgentType,
  setSessionTrustAccepted,
} from 'src/platform/bootstrap/state.js'
import {
  checkHasTrustDialogAccepted,
  getGlobalConfig,
  resetTrustDialogAcceptedCacheForTesting,
  saveGlobalConfig,
} from 'src/platform/config/config.js'
import * as hooksModule from 'src/platform/lifecycleHooks/hooks.js'
import { createBaseHookInput } from 'src/platform/lifecycleHooks/hooks.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { getLastAssistantMessageId, StatusLine, statusLineShouldDisplay } from 'src/platform/status/StatusLine.js'
import * as limitsModule from 'src/providers/claudeAiLimits.js'
import { renderModelName } from 'src/providers/model/model.js'
import { createTestStreams, lastFrame, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import * as sessionStorageModule from 'src/sessions/sessionStorage.js'
import * as debugModule from 'src/shared/debug.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import type { AssistantMessage, Message } from 'src/shared/types/message.js'
import type { StatusLineCommandInput } from 'src/shared/types/statusLine.js'
import type { VimMode } from 'src/shared/types/textInputTypes.js'
import { Box, createRoot, Text } from 'src/terminal/ink.js'
import { type AppState, AppStateProvider, type AppStateStore, useAppStateStore } from 'src/terminal/state/AppState.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { getCurrentWorktreeSession, restoreWorktreeSession } from 'src/vcs/git/worktree.js'

const MODEL = 'claude-sonnet-4-5-20250929'
const OTHER_MODEL = 'claude-haiku-4-5-20251001'
const DEBOUNCE_MS = 300
// Rendered under the status line, so a reserved row shows as the line it is on.
const SENTINEL = '-- prompt --'

// MACRO is inlined by the build; under `bun test` it exists only if some
// earlier file defined it, and the input builder reads MACRO.VERSION.
const macroHolder = globalThis as { MACRO?: { VERSION: string } }
const definedMacro = macroHolder.MACRO === undefined
if (definedMacro) macroHolder.MACRO = { VERSION: '0.0.0-status-line-cover' }

const savedConfigDirEnv = process.env.CLAUDIN_CONFIG_DIR
const savedNoFlicker = process.env.CLAUDIN_NO_FLICKER
let configDir = ''
let saved: {
  agentType: string | undefined
  sessionTrust: boolean
  flagSettings: Record<string, unknown> | null
  interactive: boolean
  editorMode: ReturnType<typeof getGlobalConfig>['editorMode']
  worktree: ReturnType<typeof getCurrentWorktreeSession>
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

function setEditorMode(editorMode: ReturnType<typeof getGlobalConfig>['editorMode']): void {
  saveGlobalConfig(current => ({ ...current, editorMode }))
}

// --- timers --------------------------------------------------------------

type TimerEntry = { delay: number; debounce: boolean; state: 'pending' | 'fired' | 'cleared'; handle: unknown }
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
let timers: TimerEntry[] = []

function recordTimers(): void {
  timers = []
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    const entry: TimerEntry = {
      delay: delay ?? 0,
      // StatusLine's debounce hands its ref and doUpdate as timer arguments.
      debounce: delay === DEBOUNCE_MS && args.length === 2 && typeof args[1] === 'function',
      state: 'pending',
      handle: undefined,
    }
    entry.handle = realSetTimeout(() => {
      entry.state = 'fired'
      fn(...args)
    }, delay)
    timers.push(entry)
    return entry.handle
  }) as typeof setTimeout
  globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    const entry = timers.find(timer => timer.handle === handle)
    if (entry?.state === 'pending') entry.state = 'cleared'
    realClearTimeout(handle)
  }) as typeof clearTimeout
}

function clearRecordedTimers(): void {
  for (const timer of timers) {
    if (timer.state === 'pending') realClearTimeout(timer.handle as ReturnType<typeof setTimeout>)
  }
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
  timers = []
}

const debounces = (state?: TimerEntry['state']) =>
  timers.filter(timer => timer.debounce && (state === undefined || timer.state === state))

// --- the command runner ----------------------------------------------------

type RunnerCall = {
  input: StatusLineCommandInput
  signal: AbortSignal | undefined
  timeoutMs: number | undefined
  logResult: boolean | undefined
  reply: (text: string | undefined) => void
  fail: (error: Error) => void
  done: Promise<unknown>
}

/**
 * Stub executeStatusLineCommand. `answer` gives the output of the n-th run
 * (1-based); `null` leaves the run pending until the test replies.
 */
function stubRunner(answer: (n: number) => string | undefined | null = () => 'main ✓') {
  const calls: RunnerCall[] = []
  const spy = spyOn(hooksModule, 'executeStatusLineCommand').mockImplementation(
    (input, signal, timeoutMs, logResult) => {
      let reply!: (text: string | undefined) => void
      let fail!: (error: Error) => void
      const done = new Promise<string | undefined>((resolve, reject) => {
        reply = resolve
        fail = reject
      })
      calls.push({ input, signal, timeoutMs, logResult, reply, fail, done: done.catch(() => {}) })
      const text = answer(calls.length)
      if (text !== null) reply(text)
      return done
    },
  )
  spies.push(spy)
  return calls
}

const spies: Array<{ mockRestore: () => void }> = []
let rawUtilization: { mockReturnValue: (value: ReturnType<typeof limitsModule.getRawUtilization>) => unknown }
let sessionTitle: { mockReturnValue: (value: string | undefined) => unknown }

// --- mounting -------------------------------------------------------------

type Props = { lastAssistantMessageId: string | null; vimMode?: VimMode }
type Change = { newState: AppState; oldState: AppState }

type Mounted = {
  store: AppStateStore
  messagesRef: { current: Message[] }
  changes: Change[]
  frame: () => string
  rerender: (props: Props) => void
  cleanup: () => Promise<void>
}

const mounted: Mounted[] = []

function statusLineSettings(extra: Record<string, unknown> = {}): AppState['settings'] {
  const base = getDefaultAppState().settings
  return { ...base, statusLine: { type: 'command', command: 'status.sh', ...extra } } as AppState['settings']
}

function initialState(over: Partial<AppState> = {}): AppState {
  const base = getDefaultAppState()
  return {
    ...base,
    settings: statusLineSettings(),
    mainLoopModel: MODEL,
    mainLoopModelForSession: null,
    toolPermissionContext: {
      ...base.toolPermissionContext,
      mode: 'default',
      additionalWorkingDirectories: new Map([
        ['/work/extra-a', { path: '/work/extra-a', source: 'session' }],
        ['/work/extra-b', { path: '/work/extra-b', source: 'session' }],
      ]),
    } as AppState['toolPermissionContext'],
    ...over,
  }
}

async function mount(
  opts: { state?: Partial<AppState>; messages?: Message[]; props?: Props } = {},
): Promise<Mounted> {
  const messagesRef = { current: opts.messages ?? [] }
  const changes: Change[] = []
  const onChangeAppState = (change: Change) => {
    changes.push(change)
  }
  const state = initialState(opts.state)
  let store: AppStateStore | undefined
  function StoreTap(): null {
    store = useAppStateStore()
    return null
  }
  const node = (props: Props) => (
    <AppStateProvider initialState={state} onChangeAppState={onChangeAppState}>
      <StoreTap />
      <Box flexDirection="column">
        <StatusLine messagesRef={messagesRef} lastAssistantMessageId={props.lastAssistantMessageId} vimMode={props.vimMode} />
        <Text>{SENTINEL}</Text>
      </Box>
    </AppStateProvider>
  )

  const streams = createTestStreams(80)
  const root = await createRoot({
    stdout: streams.stdout as unknown as NodeJS.WriteStream,
    stdin: streams.stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  root.render(node(opts.props ?? { lastAssistantMessageId: null }))
  let unmounted = false
  const result: Mounted = {
    get store() {
      if (!store) throw new Error('the AppState store was not captured')
      return store
    },
    messagesRef,
    changes,
    frame: () => lastFrame(streams.getOutput()),
    rerender: props => root.render(node(props)),
    cleanup: async () => {
      if (unmounted) return
      unmounted = true
      root.unmount()
      streams.stdin.end()
      streams.stdout.end()
      await Bun.sleep(0)
    },
  }
  mounted.push(result)
  await waitForCondition(() => store !== undefined, { timeoutMs: 3000, label: 'the AppState store' })
  return result
}

async function waitForCalls(calls: RunnerCall[], n: number, label = `${n} status-line run(s)`): Promise<void> {
  await waitForCondition(() => calls.length >= n, { timeoutMs: 3000, label })
}

async function waitForText(view: Mounted, text: string): Promise<void> {
  await waitForCondition(() => view.frame().includes(text), {
    timeoutMs: 3000,
    label: `"${text}" in the frame:\n${view.frame()}`,
  })
}

/** No refresh is scheduled and every run has answered. */
async function settle(calls: RunnerCall[]): Promise<void> {
  await waitForCondition(() => debounces('pending').length === 0, { timeoutMs: 3000, label: 'the debounce to drain' })
  await Promise.all(calls.map(call => call.done))
}

function assistant(usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number }): AssistantMessage {
  const message = createAssistantMessage({ content: 'done', usage: usage as never })
  // A synthetic model carries no usage; a real one does.
  return { ...message, message: { ...message.message, model: MODEL } } as AssistantMessage
}

const asJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

// --- lifecycle ------------------------------------------------------------

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'status-line-cfg-')))
  saved = {
    agentType: getMainThreadAgentType(),
    sessionTrust: getSessionTrustAccepted(),
    flagSettings: getFlagSettingsInline(),
    interactive: getIsInteractive(),
    editorMode: getGlobalConfig().editorMode,
    worktree: getCurrentWorktreeSession(),
  }
})

beforeEach(() => {
  process.env.CLAUDIN_CONFIG_DIR = configDir
  process.env.CLAUDIN_NO_FLICKER = '0'
  setMainThreadAgentType(undefined)
  setEditorMode('normal')
  restoreWorktreeSession(null)
  recordTimers()
  // The optional parts of the input stay out unless a test sets their source.
  const utilizationSpy = spyOn(limitsModule, 'getRawUtilization').mockReturnValue({})
  const titleSpy = spyOn(sessionStorageModule, 'getCurrentSessionTitle').mockReturnValue(undefined)
  spies.push(utilizationSpy, titleSpy)
  rawUtilization = utilizationSpy
  sessionTitle = titleSpy
})

afterEach(async () => {
  for (const view of mounted.splice(0)) await view.cleanup()
  for (const spy of spies.splice(0).reverse()) spy.mockRestore()
  clearRecordedTimers()
  setMainThreadAgentType(saved.agentType)
  setSessionTrustAccepted(saved.sessionTrust)
  resetTrustDialogAcceptedCacheForTesting()
  setFlagSettingsInline(saved.flagSettings)
  resetSettingsCache()
  setIsInteractive(saved.interactive)
  setEditorMode(saved.editorMode)
  restoreWorktreeSession(saved.worktree)
  restoreEnv('CLAUDIN_NO_FLICKER', savedNoFlicker)
})

afterAll(() => {
  restoreEnv('CLAUDIN_CONFIG_DIR', savedConfigDirEnv)
  if (definedMacro) delete macroHolder.MACRO
  rmSync(configDir, { recursive: true, force: true })
})

// --- tests ----------------------------------------------------------------

describe('statusLineShouldDisplay', () => {
  test('is true once a status line is configured, whatever its command', () => {
    expect(statusLineShouldDisplay(statusLineSettings())).toBe(true)
    expect(statusLineShouldDisplay({ statusLine: { type: 'command', command: '' } } as never)).toBe(true)
  })

  test('is false with no status line, or no settings at all', () => {
    expect(statusLineShouldDisplay({} as never)).toBe(false)
    expect(statusLineShouldDisplay(undefined as never)).toBe(false)
  })
})

describe('StatusLine — the input the command receives', () => {
  test('is the hook base plus model, workspace, version, output style, cost and context window', async () => {
    const calls = stubRunner()
    const usage = { input_tokens: 12_000, output_tokens: 800, cache_creation_input_tokens: 3_000, cache_read_input_tokens: 5_000 }
    const reply = assistant(usage)
    await mount({
      messages: [createUserMessage({ content: 'hi' }), reply],
      props: { lastAssistantMessageId: reply.uuid },
    })
    await waitForCalls(calls, 1)

    const contextWindowSize = getContextWindowForModel(MODEL, getSdkBetas())
    const percentages = calculateContextPercentages(usage, contextWindowSize)
    expect(percentages.used).toBeGreaterThan(0)
    // Exact: a key added, renamed or dropped fails here. The remote-mode part
    // is absent because nothing sets remote mode.
    const expected = asJson({
      ...createBaseHookInput(),
      model: { id: MODEL, display_name: renderModelName(MODEL) },
      workspace: { current_dir: getCwd(), project_dir: getOriginalCwd(), added_dirs: ['/work/extra-a', '/work/extra-b'] },
      version: MACRO.VERSION,
      output_style: { name: 'default' },
      cost: {
        total_cost_usd: getTotalCost(),
        total_duration_ms: 0,
        total_api_duration_ms: getTotalAPIDuration(),
        total_lines_added: getTotalLinesAdded(),
        total_lines_removed: getTotalLinesRemoved(),
      },
      context_window: {
        total_input_tokens: getTotalInputTokens(),
        total_output_tokens: getTotalOutputTokens(),
        context_window_size: contextWindowSize,
        current_usage: usage,
        used_percentage: percentages.used,
        remaining_percentage: percentages.remaining,
      },
      exceeds_200k_tokens: false,
    }) as Record<string, unknown> & { cost: Record<string, unknown> }
    expect(asJson(calls[0]!.input)).toStrictEqual({
      ...expected,
      // The session's wall-clock duration moves between the run and here.
      cost: { ...expected.cost, total_duration_ms: expect.any(Number) },
    })
  })

  test('with no assistant reply yet the usage and percentages are null', async () => {
    const calls = stubRunner()
    await mount()
    await waitForCalls(calls, 1)
    expect(calls[0]!.input.context_window).toMatchObject({ current_usage: null, used_percentage: null, remaining_percentage: null })
    expect(calls[0]!.input.exceeds_200k_tokens).toBe(false)
  })

  test('the output style comes from the settings', async () => {
    const calls = stubRunner()
    await mount({ state: { settings: { ...statusLineSettings(), outputStyle: 'Explanatory' } as AppState['settings'] } })
    await waitForCalls(calls, 1)
    expect(calls[0]!.input.output_style).toEqual({ name: 'Explanatory' })
  })

  test('adds the session name, rate limits, vim mode, agent and worktree when each is set', async () => {
    sessionTitle.mockReturnValue('night refactor')
    rawUtilization.mockReturnValue({
      five_hour: { utilization: 0.25, resets_at: 1_765_000_000 },
      seven_day: { utilization: 0.5, resets_at: 1_765_500_000 },
    })
    setEditorMode('vim')
    setMainThreadAgentType('reviewer')
    restoreWorktreeSession({
      originalCwd: '/repo',
      worktreePath: '/repo/.claudin/worktrees/wt-a',
      worktreeName: 'wt-a',
      worktreeBranch: 'worktree-wt-a',
      originalBranch: 'main',
      sessionId: getSessionId(),
    })
    const calls = stubRunner()
    await mount({ props: { lastAssistantMessageId: null, vimMode: 'NORMAL' } })
    await waitForCalls(calls, 1)

    const input = calls[0]!.input as StatusLineCommandInput & Record<string, unknown>
    expect(input.session_name).toBe('night refactor')
    expect(input.rate_limits).toEqual({
      five_hour: { used_percentage: 25, resets_at: 1_765_000_000 },
      seven_day: { used_percentage: 50, resets_at: 1_765_500_000 },
    })
    expect(input.vim).toEqual({ mode: 'NORMAL' })
    expect(input.agent).toEqual({ name: 'reviewer' })
    expect(input.worktree).toEqual({
      name: 'wt-a',
      path: '/repo/.claudin/worktrees/wt-a',
      branch: 'worktree-wt-a',
      original_cwd: '/repo',
      original_branch: 'main',
    })
  })

  test('only the rate-limit windows that have data are sent', async () => {
    rawUtilization.mockReturnValue({ seven_day: { utilization: 0.5, resets_at: 1_765_500_000 } })
    const calls = stubRunner()
    await mount()
    await waitForCalls(calls, 1)
    expect(calls[0]!.input.rate_limits).toEqual({ seven_day: { used_percentage: 50, resets_at: 1_765_500_000 } })
  })

  test('the five-hour window alone is sent too', async () => {
    rawUtilization.mockReturnValue({ five_hour: { utilization: 0.25, resets_at: 1_765_000_000 } })
    const calls = stubRunner()
    await mount()
    await waitForCalls(calls, 1)
    expect(calls[0]!.input.rate_limits).toEqual({ five_hour: { used_percentage: 25, resets_at: 1_765_000_000 } })
  })

  test('vim mode reads INSERT before the prompt reports one', async () => {
    setEditorMode('vim')
    const calls = stubRunner()
    await mount()
    await waitForCalls(calls, 1)
    expect((calls[0]!.input as Record<string, unknown>).vim).toEqual({ mode: 'INSERT' })
  })

  test('vim mode is left out when vim is off, whatever the prompt reports', async () => {
    const calls = stubRunner()
    await mount({ props: { lastAssistantMessageId: null, vimMode: 'NORMAL' } })
    await waitForCalls(calls, 1)
    expect('vim' in calls[0]!.input).toBe(false)
  })
})

describe('StatusLine — when the command runs', () => {
  test('once on mount, logging its result, and its output is shown', async () => {
    const calls = stubRunner(() => 'main ✓ 42%')
    const view = await mount()
    await waitForText(view, 'main ✓ 42%')
    await settle(calls)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.logResult).toBe(true)
    expect(calls[0]!.timeoutMs).toBeUndefined()
    expect(calls[0]!.signal?.aborted).toBe(false)
    expect(view.store.getState().statusLineText).toBe('main ✓ 42%')
  })

  test('a new assistant reply re-runs it after the debounce, with the 200k flag recomputed', async () => {
    const calls = stubRunner(n => `run ${n}`)
    const small = assistant({ input_tokens: 1_000, output_tokens: 10 })
    const view = await mount({ messages: [small], props: { lastAssistantMessageId: small.uuid } })
    await settle(calls)
    const before = calls.length
    expect(calls.at(-1)!.input.exceeds_200k_tokens).toBe(false)

    const big = assistant({ input_tokens: 210_000, output_tokens: 10 })
    view.messagesRef.current = [small, createUserMessage({ content: 'more' }), big]
    const changedAt = Date.now()
    view.rerender({ lastAssistantMessageId: big.uuid })
    await waitForCalls(calls, before + 1)

    expect(Date.now() - changedAt).toBeGreaterThanOrEqual(DEBOUNCE_MS - 50)
    expect(debounces('fired').length).toBeGreaterThan(0)
    expect(calls.at(-1)!.input.exceeds_200k_tokens).toBe(true)
    expect(calls.at(-1)!.logResult).toBe(false)
    await waitForText(view, `run ${before + 1}`)
  })

  test('rapid changes coalesce into one run', async () => {
    const calls = stubRunner(n => `run ${n}`)
    const view = await mount()
    await settle(calls)
    expect(calls).toHaveLength(1)

    const first = assistant({ input_tokens: 1_000, output_tokens: 10 })
    const second = assistant({ input_tokens: 2_000, output_tokens: 10 })
    view.messagesRef.current = [first]
    view.rerender({ lastAssistantMessageId: first.uuid })
    await waitForCondition(() => debounces().length >= 1, { timeoutMs: 3000, label: 'the first debounce' })
    view.messagesRef.current = [first, second]
    view.rerender({ lastAssistantMessageId: second.uuid })
    await waitForCalls(calls, 2)
    await settle(calls)

    expect(calls).toHaveLength(2)
    expect(debounces('cleared')).toHaveLength(1)
    expect(calls[1]!.input.context_window.current_usage?.input_tokens).toBe(2_000)
  })

  test('a permission mode change re-runs it', async () => {
    const calls = stubRunner()
    const view = await mount()
    await settle(calls)
    view.store.setState(prev => ({
      ...prev,
      toolPermissionContext: { ...prev.toolPermissionContext, mode: 'acceptEdits' },
    }))
    await waitForCalls(calls, 2)
    expect(calls[1]!.logResult).toBe(false)
  })

  test('a vim mode change re-runs it with the new mode', async () => {
    setEditorMode('vim')
    const calls = stubRunner()
    const view = await mount({ props: { lastAssistantMessageId: null, vimMode: 'INSERT' } })
    await settle(calls)
    view.rerender({ lastAssistantMessageId: null, vimMode: 'NORMAL' })
    await waitForCalls(calls, 2)
    expect((calls[1]!.input as Record<string, unknown>).vim).toEqual({ mode: 'NORMAL' })
  })

  test('a model change re-runs it with the new model', async () => {
    const calls = stubRunner()
    const view = await mount()
    await settle(calls)
    view.store.setState(prev => ({ ...prev, mainLoopModel: OTHER_MODEL }))
    await waitForCalls(calls, 2)
    expect(calls[1]!.input.model.id).toBe(OTHER_MODEL)
  })

  test('a changed command re-runs it at once and logs that result again', async () => {
    const calls = stubRunner(n => `run ${n}`)
    const view = await mount()
    await settle(calls)
    expect(calls).toHaveLength(1)

    view.store.setState(prev => ({ ...prev, settings: statusLineSettings({ command: 'status-v2.sh' }) }))
    await waitForCalls(calls, 2)
    expect(debounces()).toHaveLength(0)
    expect(calls[1]!.logResult).toBe(true)
    await waitForText(view, 'run 2')

    view.store.setState(prev => ({
      ...prev,
      toolPermissionContext: { ...prev.toolPermissionContext, mode: 'plan' },
    }))
    await waitForCalls(calls, 3)
    expect(calls[2]!.logResult).toBe(false)
  })
})

describe('StatusLine — what happens to the output', () => {
  test('a superseded run is aborted and its late output dropped', async () => {
    const calls = stubRunner(n => (n === 3 ? 'final' : null))
    const view = await mount()
    await waitForCalls(calls, 1)

    view.store.setState(prev => ({ ...prev, settings: statusLineSettings({ command: 'status-v2.sh' }) }))
    await waitForCalls(calls, 2)
    expect(calls[0]!.signal?.aborted).toBe(true)
    expect(calls[1]!.signal?.aborted).toBe(false)

    calls[1]!.reply('fresh')
    await waitForText(view, 'fresh')
    calls[0]!.reply('stale')
    await calls[0]!.done
    // A later run answering proves the stale continuation has had its turn.
    view.store.setState(prev => ({ ...prev, settings: statusLineSettings({ command: 'status-v3.sh' }) }))
    await waitForText(view, 'final')
    expect(view.changes.map(change => change.newState.statusLineText)).not.toContain('stale')
  })

  test('output equal to what is shown leaves the state alone', async () => {
    const calls = stubRunner(n => (n <= 2 ? 'same' : 'different'))
    const view = await mount()
    await waitForText(view, 'same')
    view.store.setState(prev => ({ ...prev, toolPermissionContext: { ...prev.toolPermissionContext, mode: 'plan' } }))
    await waitForCalls(calls, 2)
    await calls[1]!.done
    view.store.setState(prev => ({ ...prev, mainLoopModel: OTHER_MODEL }))
    await waitForText(view, 'different')

    const noOps = view.changes.filter(({ newState, oldState }) =>
      (Object.keys(newState) as Array<keyof AppState>).every(key => newState[key] === oldState[key]),
    )
    expect(noOps).toHaveLength(0)
  })

  test('a failing run keeps the last output', async () => {
    const calls = stubRunner(n => (n === 1 ? 'healthy' : null))
    const view = await mount()
    await waitForText(view, 'healthy')
    view.store.setState(prev => ({ ...prev, mainLoopModel: OTHER_MODEL }))
    await waitForCalls(calls, 2)
    calls[1]!.fail(new Error('status script exited 1'))
    await calls[1]!.done
    await Promise.resolve()
    expect(view.store.getState().statusLineText).toBe('healthy')
    expect(view.frame()).toContain('healthy')
  })

  test('unmount aborts the run in flight and cancels a pending refresh', async () => {
    const calls = stubRunner(() => null)
    const view = await mount()
    await waitForCalls(calls, 1)
    const reply = assistant({ input_tokens: 1_000, output_tokens: 10 })
    view.messagesRef.current = [reply]
    view.rerender({ lastAssistantMessageId: reply.uuid })
    await waitForCondition(() => debounces('pending').length === 1, { timeoutMs: 3000, label: 'a pending refresh' })

    await view.cleanup()
    expect(calls[0]!.signal?.aborted).toBe(true)
    expect(debounces('pending')).toHaveLength(0)
    expect(debounces('cleared')).toHaveLength(1)
    expect(calls).toHaveLength(1)
  })
})

describe('StatusLine — the untrusted-workspace notice', () => {
  const notices = (view: Mounted) => {
    const { current, queue } = view.store.getState().notifications
    return [...(current ? [current] : []), ...queue].filter(notice => notice.key === 'statusline-trust-blocked')
  }

  test('a configured status line in an untrusted workspace says it was skipped', async () => {
    setSessionTrustAccepted(false)
    resetTrustDialogAcceptedCacheForTesting()
    expect(checkHasTrustDialogAccepted()).toBe(false)
    const calls = stubRunner()
    const view = await mount()
    await waitForCalls(calls, 1)
    expect(notices(view)).toMatchObject([
      { key: 'statusline-trust-blocked', text: 'statusline skipped · restart to fix', color: 'warning', priority: 'low' },
    ])
  })

  test('a trusted workspace gets no notice', async () => {
    setSessionTrustAccepted(true)
    resetTrustDialogAcceptedCacheForTesting()
    const calls = stubRunner()
    const view = await mount()
    await waitForCalls(calls, 1)
    expect(notices(view)).toHaveLength(0)
  })

  test('a status line switched off by disableAllHooks is logged as such', async () => {
    const logged: unknown[][] = []
    spies.push(
      spyOn(debugModule, 'logForDebugging').mockImplementation((...args: unknown[]) => {
        logged.push(args)
      }),
    )
    setSessionTrustAccepted(true)
    resetTrustDialogAcceptedCacheForTesting()
    const calls = stubRunner()
    await mount({ state: { settings: { ...statusLineSettings(), disableAllHooks: true } as AppState['settings'] } })
    await waitForCalls(calls, 1)
    expect(logged).toContainEqual(['Status line is configured but disableAllHooks is true', { level: 'warn' }])
  })

  test('nor does a workspace with no status line configured', async () => {
    setSessionTrustAccepted(false)
    resetTrustDialogAcceptedCacheForTesting()
    const calls = stubRunner()
    const view = await mount({ state: { settings: getDefaultAppState().settings } })
    await waitForCalls(calls, 1)
    expect(notices(view)).toHaveLength(0)
  })
})

describe('StatusLine — the render', () => {
  const textLine = (view: Mounted, text: string) => view.frame().split('\n').find(line => line.includes(text))

  test('the output sits at the left edge by default, and is indented by the configured padding', async () => {
    stubRunner(() => 'padded?')
    const flush = await mount()
    await waitForText(flush, 'padded?')
    expect(textLine(flush, 'padded?')!.startsWith('padded?')).toBe(true)
    await flush.cleanup()

    const padded = await mount({ state: { settings: statusLineSettings({ padding: 3 }) } })
    await waitForText(padded, 'padded?')
    expect(textLine(padded, 'padded?')!.startsWith('   padded?')).toBe(true)
  })

  test('while loading, fullscreen reserves the status row and the inline view leaves no gap', async () => {
    stubRunner(() => null)
    const sentinelRow = (view: Mounted) => view.frame().split('\n').findIndex(line => line.includes(SENTINEL))

    process.env.CLAUDIN_NO_FLICKER = '1'
    const fullscreen = await mount()
    await waitForText(fullscreen, SENTINEL)
    expect(sentinelRow(fullscreen)).toBe(1)
    await fullscreen.cleanup()

    process.env.CLAUDIN_NO_FLICKER = '0'
    const inline = await mount()
    await waitForText(inline, SENTINEL)
    expect(sentinelRow(inline)).toBe(0)
  })
})

describe('StatusLine — end to end with a real command', () => {
  let scriptDir = ''

  beforeAll(() => {
    scriptDir = realpathSync(mkdtempSync(join(tmpdir(), 'status-line-script-')))
  })

  afterAll(() => {
    rmSync(scriptDir, { recursive: true, force: true })
  })

  test('the configured command gets the input as JSON on stdin and its stdout is shown', async () => {
    const received = join(scriptDir, 'received.json')
    const script = join(scriptDir, 'status.sh')
    writeFileSync(script, `#!/bin/sh\ncat > '${received}'\nprintf '%s\\n' 'e2e status ok'\n`)
    chmodSync(script, 0o755)
    const statusLine = { type: 'command', command: `sh '${script}'` }
    setFlagSettingsInline({ statusLine })
    resetSettingsCache()
    // Print-mode trust: the hook runner skips the trust check, as in -p.
    setIsInteractive(false)

    const view = await mount({ state: { settings: { ...statusLineSettings(), statusLine } as AppState['settings'] } })
    await waitForCondition(() => view.frame().includes('e2e status ok'), {
      timeoutMs: 15_000,
      label: `the script's output in the frame:\n${view.frame()}`,
    })
    expect(existsSync(received)).toBe(true)
    const input = JSON.parse(readFileSync(received, 'utf8')) as Record<string, unknown>
    expect(Object.keys(input).sort()).toEqual(
      [
        'context_window',
        'cost',
        'cwd',
        'exceeds_200k_tokens',
        'model',
        'output_style',
        'session_id',
        'transcript_path',
        'version',
        'workspace',
      ].sort(),
    )
    expect(input).toMatchObject({
      session_id: getSessionId(),
      model: { id: MODEL },
      workspace: { project_dir: getOriginalCwd(), added_dirs: ['/work/extra-a', '/work/extra-b'] },
      version: MACRO.VERSION,
    })
  }, 20_000)
})

test('getLastAssistantMessageId keys the refresh on the last reply', () => {
  const reply = assistant({ input_tokens: 1, output_tokens: 1 })
  expect(getLastAssistantMessageId([createUserMessage({ content: 'q' }), reply])).toBe(reply.uuid)
})
