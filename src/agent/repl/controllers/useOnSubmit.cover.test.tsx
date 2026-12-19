/**
 * Characterization of useOnSubmit, the prompt-submission controller REPL.tsx
 * wires in: the immediate local-jsx path (a command that runs beside a turn),
 * history and the bash ghost-text cache, the stash restore and when it is
 * deferred, the input clear and the processing placeholder, speculation
 * accept, and what is handed to handlePromptSubmit.
 *
 * The hook makes one useCallback; it is mounted once per case in a throwaway
 * component and the captured callback is driven directly. handlePromptSubmit,
 * history, the shell-history cache, speculation and the fullscreen gates are
 * spied (restored after each test); everything REPL would pass is a recording
 * fake.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as React from 'react'

import * as handlePromptSubmitModule from 'src/agent/handlePromptSubmit.js'
import * as history from 'src/agent/history.js'
import { QueryGuard } from 'src/agent/QueryGuard.js'
import {
  type OnSubmit,
  type StashedPrompt,
  type UseOnSubmitDeps,
  useOnSubmit,
} from 'src/agent/repl/controllers/useOnSubmit.js'
import type { Command } from 'src/commands/commands.js'
import type { PastedContent } from 'src/platform/config/config.js'
import type { Message } from 'src/shared/types/message.js'
import type { PromptInputMode } from 'src/shared/types/textInputTypes.js'
import { Text } from 'src/terminal/ink.js'
import * as speculation from 'src/terminal/prompt-suggestion/speculation.js'
import * as fullscreen from 'src/terminal/render/fullscreen.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import * as shellHistory from 'src/terminal/suggestions/shellHistoryCompletion.js'

// ── fakes ───────────────────────────────────────────────────────────────────

type Call = [string, ...unknown[]]

type Harness = {
  calls: Call[]
  deps: UseOnSubmitDeps
  helpers: { setCursorOffset: (n: number) => void; clearBuffer: () => void; resetHistory: () => void }
  messages: Message[]
  submitCount: number
  toolJSX: Array<Record<string, unknown> | null>
  notifications: Array<{ key: string; text?: string }>
  guard: QueryGuard
}

function makeHarness(overrides: Partial<UseOnSubmitDeps> = {}, inputValue = ''): Harness {
  const calls: Call[] = []
  const rec =
    (name: string) =>
    (...args: unknown[]): void => {
      calls.push([name, ...args])
    }
  const h: Harness = {
    calls,
    messages: [],
    submitCount: 0,
    toolJSX: [],
    notifications: [],
    guard: new QueryGuard(),
    helpers: {
      setCursorOffset: rec('helpers.setCursorOffset'),
      clearBuffer: rec('helpers.clearBuffer'),
      resetHistory: rec('helpers.resetHistory'),
    },
    deps: undefined as unknown as UseOnSubmitDeps,
  }
  h.deps = {
    onQuery: async (...args) => {
      calls.push(['onQuery', ...args])
    },
    getToolUseContext: (...args) => {
      calls.push(['getToolUseContext', ...args])
      return { marker: 'tool-use-context' } as unknown as ReturnType<UseOnSubmitDeps['getToolUseContext']>
    },
    canUseTool: (async () => ({ behavior: 'allow' })) as unknown as UseOnSubmitDeps['canUseTool'],
    onBeforeQuery: undefined,
    queryGuard: h.guard,
    awaitPendingHooks: (async () => {
      calls.push(['awaitPendingHooks'])
    }) as UseOnSubmitDeps['awaitPendingHooks'],
    commands: [],
    mainLoopModel: 'test-model',
    ideSelection: undefined,
    isLoading: false,
    isExternalLoading: false,
    abortController: null,
    inputMode: 'prompt',
    pastedContents: {},
    stashedPrompt: undefined,
    messagesRef: { current: h.messages },
    inputValueRef: { current: inputValue },
    readFileState: { current: {} } as unknown as UseOnSubmitDeps['readFileState'],
    streamModeRef: { current: 'responding' },
    tipPickedThisTurnRef: { current: true },
    hasInterruptibleToolInProgressRef: { current: true },
    setMessages: action => {
      h.messages = typeof action === 'function' ? action(h.messages) : action
      calls.push(['setMessages'])
    },
    setAppState: rec('setAppState') as unknown as UseOnSubmitDeps['setAppState'],
    setAbortController: rec('setAbortController') as UseOnSubmitDeps['setAbortController'],
    setInputValue: rec('setInputValue'),
    setInputMode: rec('setInputMode') as UseOnSubmitDeps['setInputMode'],
    setPastedContents: rec('setPastedContents') as UseOnSubmitDeps['setPastedContents'],
    setStashedPrompt: rec('setStashedPrompt') as UseOnSubmitDeps['setStashedPrompt'],
    setSubmitCount: (action => {
      h.submitCount = typeof action === 'function' ? action(h.submitCount) : action
      calls.push(['setSubmitCount'])
    }) as UseOnSubmitDeps['setSubmitCount'],
    setIDESelection: rec('setIDESelection') as UseOnSubmitDeps['setIDESelection'],
    setUserInputOnProcessing: rec('setUserInputOnProcessing'),
    setToolJSX: args => {
      h.toolJSX.push(args as Record<string, unknown> | null)
      calls.push(['setToolJSX'])
    },
    addNotification: (n => {
      h.notifications.push(n as { key: string; text?: string })
      calls.push(['addNotification'])
    }) as UseOnSubmitDeps['addNotification'],
    repinScroll: rec('repinScroll'),
    resetTimingRefs: rec('resetTimingRefs'),
    ...overrides,
  }
  return h
}

async function mountOnSubmit(h: Harness): Promise<OnSubmit> {
  let captured: OnSubmit | undefined
  function Capture(): null {
    captured = useOnSubmit(h.deps)
    return null
  }
  await renderToString(<Capture />)
  if (!captured) throw new Error('useOnSubmit did not run')
  return captured
}

function names(h: Harness): string[] {
  return h.calls.map(c => c[0])
}

function callsOf(h: Harness, name: string): unknown[][] {
  return h.calls.filter(c => c[0] === name).map(c => c.slice(1))
}

type CommandCapture = {
  onDone?: (result?: string, options?: { display?: 'skip' | 'system' | 'user'; metaMessages?: string[] }) => void
  args?: string
  context?: unknown
}

function jsxCommand(name: string, captured: CommandCapture, extra: Partial<Command> = {}, syncDone = false): Command {
  return {
    type: 'local-jsx',
    name,
    description: `${name} command`,
    load: async () => ({
      call: async (onDone: CommandCapture['onDone'], context: unknown, args: string) => {
        captured.onDone = onDone
        captured.context = context
        captured.args = args
        if (syncDone) onDone?.('done at once', { display: 'skip' })
        return <Text>{name} body</Text>
      },
    }),
    ...extra,
  } as unknown as Command
}

async function waitUntil(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3000
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
}

// ── spies ───────────────────────────────────────────────────────────────────

let submitted: Array<Record<string, unknown>>
let historyEntries: Array<{ display: string; pastedContents: Record<number, PastedContent> }>
let shellCache: string[]
let spies: Array<{ mockRestore: () => void }>

beforeEach(() => {
  submitted = []
  historyEntries = []
  shellCache = []
  spies = [
    spyOn(handlePromptSubmitModule, 'handlePromptSubmit').mockImplementation(async params => {
      submitted.push(params as unknown as Record<string, unknown>)
    }),
    spyOn(history, 'addToHistory').mockImplementation(entry => {
      historyEntries.push(entry as { display: string; pastedContents: Record<number, PastedContent> })
    }),
    spyOn(shellHistory, 'prependToShellHistoryCache').mockImplementation(command => {
      shellCache.push(command)
    }),
    spyOn(fullscreen, 'isFullscreenEnvEnabled').mockReturnValue(false),
    spyOn(fullscreen, 'canLeaseFullscreen').mockReturnValue(false),
  ]
})

afterEach(() => {
  for (const s of spies) s.mockRestore()
})

const STASH: StashedPrompt = {
  text: 'stashed draft',
  cursorOffset: 4,
  pastedContents: { 7: { id: 7, type: 'text', content: 'stashed paste' } },
}

// ── a plain prompt ──────────────────────────────────────────────────────────

describe('useOnSubmit — a prompt submitted while idle', () => {
  test('repins, records history, clears the input, shows the placeholder and hands off to handlePromptSubmit', async () => {
    const h = makeHarness()
    h.messages.push({ type: 'user', uuid: 'u0' } as unknown as Message)
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('hello there', h.helpers)

    expect(names(h)[0]).toBe('repinScroll')
    expect(historyEntries).toEqual([{ display: 'hello there', pastedContents: {} }])
    expect(callsOf(h, 'setInputValue')).toEqual([['']])
    expect(callsOf(h, 'helpers.setCursorOffset')).toEqual([[0]])
    expect(callsOf(h, 'setPastedContents')).toEqual([[{}]])
    expect(callsOf(h, 'setInputMode')).toEqual([['prompt']])
    expect(callsOf(h, 'setIDESelection')).toEqual([[undefined]])
    expect(h.submitCount).toBe(1)
    expect(callsOf(h, 'helpers.clearBuffer')).toHaveLength(1)
    expect(h.deps.tipPickedThisTurnRef.current).toBe(false)
    expect(callsOf(h, 'setUserInputOnProcessing')).toEqual([['hello there']])
    expect(callsOf(h, 'resetTimingRefs')).toHaveLength(1)
    // Hooks are awaited before the hand-off.
    expect(names(h).indexOf('awaitPendingHooks')).toBeGreaterThan(names(h).indexOf('setUserInputOnProcessing'))

    expect(submitted).toHaveLength(1)
    const params = submitted[0]!
    expect(params.input).toBe('hello there')
    expect(params.mode).toBe('prompt')
    expect(params.mainLoopModel).toBe('test-model')
    expect(params.messages).toBe(h.messages)
    expect(params.streamMode).toBe('responding')
    expect(params.hasInterruptibleToolInProgress).toBe(true)
    expect(params.isExternalLoading).toBe(false)
    expect(params.helpers).toBe(h.helpers)
    expect(params.queryGuard).toBe(h.guard)
  })

  test('a bash-mode command is recorded with its mode character and primes the shell ghost text', async () => {
    const h = makeHarness({ inputMode: 'bash' as PromptInputMode })
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('  ls -la  ', h.helpers)
    expect(historyEntries[0]!.display).toBe('!  ls -la  ')
    expect(shellCache).toEqual(['ls -la'])
    // Bash echoes itself: no placeholder.
    expect(callsOf(h, 'setUserInputOnProcessing')).toEqual([])
    expect(submitted[0]!.mode).toBe('bash')
  })

  test('a keybinding-triggered submit skips history and keeps what was typed', async () => {
    const h = makeHarness()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/compact', h.helpers, undefined, { fromKeybinding: true })
    expect(historyEntries).toEqual([])
    expect(callsOf(h, 'setInputValue')).toEqual([])
    expect(callsOf(h, 'helpers.setCursorOffset')).toEqual([])
    expect(callsOf(h, 'setPastedContents')).toEqual([[{}]])
    expect(h.submitCount).toBe(1)
    expect(submitted).toHaveLength(1)
  })
})

// ── the stash ───────────────────────────────────────────────────────────────

describe('useOnSubmit — a stashed prompt', () => {
  test('is restored at once for a plain prompt submitted while idle', async () => {
    const h = makeHarness({ stashedPrompt: STASH })
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('send this', h.helpers)
    expect(callsOf(h, 'setInputValue')).toEqual([['stashed draft']])
    expect(callsOf(h, 'helpers.setCursorOffset')).toEqual([[4]])
    expect(callsOf(h, 'setPastedContents')).toEqual([[STASH.pastedContents]])
    expect(callsOf(h, 'setStashedPrompt')).toEqual([[undefined]])
    // Restored before the hand-off, not after.
    expect(names(h).indexOf('setStashedPrompt')).toBeLessThan(names(h).indexOf('awaitPendingHooks'))
  })

  test('waits until a slash command has run, then comes back', async () => {
    const h = makeHarness({ stashedPrompt: STASH })
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/model', h.helpers)
    // No placeholder for a slash command.
    expect(callsOf(h, 'setUserInputOnProcessing')).toEqual([])
    expect(submitted).toHaveLength(1)
    expect(callsOf(h, 'setInputValue')).toEqual([[''], ['stashed draft']])
    expect(callsOf(h, 'setStashedPrompt')).toEqual([[undefined]])
  })

  test('while a turn runs, the prompt is queued untouched and the stash comes back after', async () => {
    const h = makeHarness({ stashedPrompt: STASH, isLoading: true })
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('queue me', h.helpers)
    // Not submitted now: nothing cleared, nothing counted.
    expect(h.submitCount).toBe(0)
    expect(callsOf(h, 'setInputMode')).toEqual([])
    expect(submitted).toHaveLength(1)
    expect(callsOf(h, 'setInputValue')).toEqual([['stashed draft']])
    expect(callsOf(h, 'setStashedPrompt')).toEqual([[undefined]])
  })

  test('while a turn runs without a stash, nothing is restored', async () => {
    const h = makeHarness({ isLoading: true })
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('queue me too', h.helpers)
    expect(callsOf(h, 'setInputValue')).toEqual([])
    expect(callsOf(h, 'setStashedPrompt')).toEqual([])
    expect(submitted).toHaveLength(1)
  })
})

// ── speculation accept ─────────────────────────────────────────────────────

describe('useOnSubmit — accepting a speculated answer', () => {
  function accept(queryRequired: boolean): { calls: unknown[][] } {
    const record = { calls: [] as unknown[][] }
    spies.push(
      spyOn(speculation, 'handleSpeculationAccept').mockImplementation(async (...args) => {
        record.calls.push(args)
        return { queryRequired } as Awaited<ReturnType<typeof speculation.handleSpeculationAccept>>
      }),
    )
    return record
  }
  const SPEC = {
    state: { status: 'done' } as unknown as speculation.ActiveSpeculationState,
    speculationSessionTimeSavedMs: 1200,
    setAppState: () => {},
  }

  test('records the raw input, skips handlePromptSubmit, and queries when the speculation needs it', async () => {
    const record = accept(true)
    const h = makeHarness({ pastedContents: { 1: { id: 1, type: 'text', content: 'x' } } })
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/not-a-command really', h.helpers, SPEC)
    expect(historyEntries).toEqual([{ display: '/not-a-command really', pastedContents: {} }])
    expect(record.calls).toHaveLength(1)
    expect(record.calls[0]![1]).toBe(1200)
    expect(record.calls[0]![3]).toBe('/not-a-command really')
    // Speculation renders its own messages: no placeholder.
    expect(callsOf(h, 'setUserInputOnProcessing')).toEqual([])
    expect(submitted).toEqual([])
    const query = callsOf(h, 'onQuery')
    expect(query).toHaveLength(1)
    expect(query[0]![0]).toEqual([])
    expect(query[0]![2]).toBe(true)
    expect(query[0]![4]).toBe('test-model')
    expect(callsOf(h, 'setAbortController')).toHaveLength(1)
  })

  test('does not query when the speculation already holds the answer', async () => {
    accept(false)
    const h = makeHarness()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('yes do it', h.helpers, SPEC)
    expect(callsOf(h, 'onQuery')).toEqual([])
    expect(submitted).toEqual([])
  })
})

// ── immediate local-jsx commands ────────────────────────────────────────────

describe('useOnSubmit — a local-jsx command while a turn runs', () => {
  test('an immediate command runs at once with pasted text expanded, then reports and restores the stash', async () => {
    const captured: CommandCapture = {}
    const input = '/btw note this [Pasted text #3]'
    const h = makeHarness(
      {
        commands: [jsxCommand('btw', captured, { immediate: true })],
        pastedContents: { 3: { id: 3, type: 'text', content: 'PASTED BODY' } },
        stashedPrompt: STASH,
      },
      input,
    )
    h.guard.reserve()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit(input, h.helpers)
    // Returned before history and the hand-off.
    expect(historyEntries).toEqual([])
    expect(submitted).toEqual([])
    // The typed text was the prompt's: cleared.
    expect(callsOf(h, 'setInputValue')).toEqual([['']])
    expect(callsOf(h, 'setPastedContents')).toEqual([[{}]])

    await waitUntil(() => h.toolJSX.length === 1, 'the dialog')
    expect(captured.args).toBe('note this PASTED BODY')
    expect(captured.context).toEqual({ marker: 'tool-use-context' })
    expect(callsOf(h, 'getToolUseContext')[0]![0]).toBe(h.messages)
    const shown = h.toolJSX[0]!
    expect(shown.isLocalJSXCommand).toBe(true)
    expect(shown.shouldHidePromptInput).toBe(false)
    expect(typeof shown.generation).toBe('number')
    expect(shown.fullscreenLease).toBeUndefined()

    captured.onDone!('noted', { metaMessages: ['for the model only'] })
    expect(h.toolJSX[1]).toEqual({ jsx: null, shouldHidePromptInput: false, clearLocalJSX: true })
    expect(h.notifications).toEqual([{ key: 'immediate-btw', text: 'noted', priority: 'immediate' } as never])
    expect(callsOf(h, 'setInputValue').at(-1)).toEqual(['stashed draft'])
    // The turn is still running: appended now, the lines would sit between
    // messages its requests already sent, and the next turn would re-write
    // the prompt cache from there. They wait for the turn to end.
    expect(h.messages).toEqual([])
    h.guard.cancelReservation()
    // Inline: the command and its output are in the transcript, plus the meta message.
    expect(h.messages).toHaveLength(3)
    const texts = h.messages.map(m => JSON.stringify((m as { message?: unknown }).message ?? m))
    expect(texts[0]).toContain('btw')
    expect(texts[1]).toContain('local-command-stdout')
    expect(texts[1]).toContain('noted')
    expect((h.messages[2] as { isMeta?: boolean }).isMeta).toBe(true)
    expect(callsOf(h, 'setInputValue').at(-1)).toEqual(['stashed draft'])
    expect(callsOf(h, 'setStashedPrompt')).toEqual([[undefined]])
  })

  test('a command that finishes after the turn ended appends its lines at once, in the order they came', async () => {
    const captured: CommandCapture = {}
    const h = makeHarness({ commands: [jsxCommand('btw', captured, { immediate: true })] }, '/btw')
    h.guard.reserve()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/btw', h.helpers)
    await waitUntil(() => h.toolJSX.length === 1, 'the dialog')
    h.guard.cancelReservation()
    captured.onDone!('first')
    captured.onDone!('second', { metaMessages: ['for the model only'] })
    const texts = h.messages.map(m => JSON.stringify((m as { message?: unknown }).message ?? m))
    expect(texts).toHaveLength(5)
    expect(texts[1]).toContain('first')
    expect(texts[3]).toContain('second')
  })

  test('lines held for a running turn keep their order, and land once, when it ends', async () => {
    const captured: CommandCapture = {}
    const h = makeHarness({ commands: [jsxCommand('btw', captured, { immediate: true })] }, '/btw')
    h.guard.reserve()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/btw', h.helpers)
    await waitUntil(() => h.toolJSX.length === 1, 'the dialog')
    captured.onDone!('first')
    captured.onDone!('second')
    // dispatching → running is not the end of the turn.
    h.guard.tryStart()
    expect(h.messages).toEqual([])
    h.guard.forceEnd()
    const texts = h.messages.map(m => JSON.stringify((m as { message?: unknown }).message ?? m))
    expect(texts).toHaveLength(4)
    expect(texts[1]).toContain('first')
    expect(texts[3]).toContain('second')
    h.guard.reserve()
    h.guard.cancelReservation()
    expect(h.messages).toHaveLength(4)
  })

  test('in fullscreen the result is a notification only, and a skipped display adds nothing', async () => {
    spies.push(spyOn(fullscreen, 'isFullscreenEnvEnabled').mockReturnValue(true))
    const captured: CommandCapture = {}
    const h = makeHarness({ commands: [jsxCommand('btw', captured, { immediate: true })] }, '/btw')
    h.guard.reserve()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/btw', h.helpers)
    await waitUntil(() => h.toolJSX.length === 1, 'the dialog')
    captured.onDone!('fullscreen result')
    expect(h.notifications.map(n => n.text)).toEqual(['fullscreen result'])
    expect(h.messages).toEqual([])
    captured.onDone!('hidden', { display: 'skip' })
    expect(h.notifications).toHaveLength(1)
  })

  test('a command that finishes inside call() never shows a dialog', async () => {
    const captured: CommandCapture = {}
    const h = makeHarness({ commands: [jsxCommand('quick', captured, { immediate: true }, true)] }, '/quick')
    h.guard.reserve()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/quick', h.helpers)
    await waitUntil(() => h.toolJSX.length === 1, 'the clear')
    await Bun.sleep(10)
    expect(h.toolJSX).toEqual([{ jsx: null, shouldHidePromptInput: false, clearLocalJSX: true }])
  })

  test('a keybinding runs a non-immediate command at once, keeping the different text in the prompt', async () => {
    const captured: CommandCapture = {}
    const h = makeHarness({ commands: [jsxCommand('model', captured)] }, 'my half-typed prompt')
    h.guard.reserve()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/model', h.helpers, undefined, { fromKeybinding: true })
    await waitUntil(() => h.toolJSX.length === 1, 'the dialog')
    expect(callsOf(h, 'setInputValue')).toEqual([])
    expect(submitted).toEqual([])
  })

  test('a side-panel command opens beside the turn when fullscreen can be leased, taking the lease for a fullscreen layout', async () => {
    spies.push(spyOn(fullscreen, 'canLeaseFullscreen').mockReturnValue(true))
    const captured: CommandCapture = {}
    const h = makeHarness(
      { commands: [jsxCommand('diff', captured, { fullscreenPanel: true, fullscreenLayout: true, aliases: ['d'] } as Partial<Command>)] },
      '/d',
    )
    h.guard.reserve()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/d', h.helpers)
    await waitUntil(() => h.toolJSX.length === 1, 'the panel')
    const lease = h.toolJSX[0]!.fullscreenLease
    expect(typeof lease).toBe('function')
    ;(lease as () => void)()
  })

  test('the same command with no turn running is not immediate: it goes through handlePromptSubmit', async () => {
    const captured: CommandCapture = {}
    const h = makeHarness({ commands: [jsxCommand('btw', captured, { immediate: true })] }, '/btw')
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/btw', h.helpers)
    expect(h.toolJSX).toEqual([])
    expect(submitted).toHaveLength(1)
    expect(historyEntries).toHaveLength(1)
  })

  test('a disabled command is not matched', async () => {
    const captured: CommandCapture = {}
    const h = makeHarness(
      { commands: [jsxCommand('btw', captured, { immediate: true, isEnabled: () => false } as Partial<Command>)] },
      '/btw',
    )
    h.guard.reserve()
    const onSubmit = await mountOnSubmit(h)
    await onSubmit('/btw', h.helpers)
    expect(h.toolJSX).toEqual([])
    expect(submitted).toHaveLength(1)
  })
})
