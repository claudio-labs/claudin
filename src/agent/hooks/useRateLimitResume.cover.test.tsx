// Cover for useRateLimitResume.ts, written ahead of the commit that deletes
// the remote-mode flag (getIsRemoteMode() has no setter, so it is always
// false). That commit drops the `|| getIsRemoteMode()` half of the two guards
// at the top of the announce and wait effects. Nothing here sets, mocks or
// asserts on it, and every test passes unchanged without it. The other half,
// `getIsNonInteractiveSession()`, survives and is pinned: a non-interactive
// session neither announces a limit nor waits one out.
//
// The decisions themselves (idle, horizon, delay, toast text) are pure and
// tested in rateLimitResume.test.ts. This suite pins the hook's wiring around
// them, in a real Ink root (AppStateProvider + KeybindingSetup):
//   - a new limit is announced once, as a high-priority toast. It is announced
//     again only for a new record (observedAtMs) or after the limit cleared;
//   - once the reset passes, it waits for the session to be idle (no query in
//     flight, no draft, nothing queued), re-checking while it is not;
//   - it then opens a cancellable window (an immediate toast, Esc to cancel),
//     and at the end of the window, if still idle, it drops the limit record,
//     appends the visible marker and enqueues the hidden RESUME_COMMAND;
//   - Esc only acts while the window is open. A new limit or a cleared one
//     closes the window. A limit with no reset, or one beyond the horizon,
//     is shown but never waited out. After MAX_AUTO_RESUMES resumes, no more
//     waits are armed. Unmounting clears whatever timer is armed.
//
// The hook's timers are real but long (the reset, 5 s re-checks, the 5 s
// window), so a passthrough spy on setTimeout records the hook's own ones (the
// `check` callback and the window timer) and the test fires them by hand.
// The notification timers the toasts arm are recorded too, and every recorded
// timer is cleared at teardown, after the unmount and before the spy is
// restored.
//
// Process-global state touched and put back: the interactive flag (false by
// default under `bun test`, which makes the hook a no-op), the provider rate
// limit record, the command queue, the config dir and the original cwd (the
// AppState store reads settings when it is created; both point at an empty
// temp dir).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Dispatch, SetStateAction } from 'react'
import * as React from 'react'
import { useEffect, useState } from 'react'

import {
  describeLimit,
  IDLE_RECHECK_MS,
  MAX_AUTO_RESUMES,
  RESUME_COMMAND,
  RESUME_GRACE_MS,
  RESUME_MARKER,
} from 'src/agent/hooks/rateLimitResume.js'
import { useRateLimitResume } from 'src/agent/hooks/useRateLimitResume.js'
import { enqueue, getCommandQueue, resetCommandQueue } from 'src/agent/messageQueueManager.js'
import { getIsInteractive, getOriginalCwd, setIsInteractive, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import {
  clearProviderRateLimit,
  getProviderRateLimit,
  type ProviderRateLimit,
  publishProviderRateLimit,
} from 'src/providers/rateLimitState.js'
import { useProviderRateLimit } from 'src/providers/rateLimitStateHook.js'
import { type MountedHook, mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { Message } from 'src/shared/types/message.js'
import { useInput } from 'src/terminal/ink.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider, type AppStateStore, useAppStateStore } from 'src/terminal/state/AppState.js'

const LIMIT_KEY = 'provider-rate-limit'
const RESUME_KEY = 'provider-rate-limit-resume'
const ESC = '\x1B'

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
const savedOriginalCwd = getOriginalCwd()
const savedInteractive = getIsInteractive()
let root = ''

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'rate-limit-resume-cover-')))
  process.env.CLAUDIN_CONFIG_DIR = root
  setOriginalCwd(root)
  resetSettingsCache()
})

afterAll(() => {
  setIsInteractive(savedInteractive)
  setOriginalCwd(savedOriginalCwd)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  resetSettingsCache()
  rmSync(root, { recursive: true, force: true })
})

// ── timers ──────────────────────────────────────────────────────────────────

const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
/** Handles are kept untyped: Bun's setTimeout returns a Timer, the global type says NodeJS.Timeout. */
const clearHandle = (handle: unknown): void => realClearTimeout(handle as Parameters<typeof realClearTimeout>[0])

type Armed = {
  fn: () => void
  ms: number
  handle: unknown
  cleared: boolean
  fired: boolean
}

/** The hook's own timers: the `check` callback, and the resume window. */
let armed: Armed[] = []
/** Every other timer armed with the store's setState (the toast timeouts). */
let toastTimers: unknown[] = []

const checkTimers = (): Armed[] => armed.filter(t => t.fn.name === 'check')
const windowTimers = (): Armed[] => armed.filter(t => t.fn.name !== 'check')
const live = (timers: Armed[]): Armed[] => timers.filter(t => !t.cleared && !t.fired)

/** Run a timer the hook armed, as if its delay had elapsed. */
function fire(timer: Armed | undefined): void {
  if (!timer || timer.cleared || timer.fired) throw new Error('that timer is not armed')
  timer.fired = true
  clearHandle(timer.handle)
  timer.fn()
}

// ── harness ─────────────────────────────────────────────────────────────────

type Ctl = {
  store: AppStateStore
  setLoading: (value: boolean) => void
  loading: boolean
  /** The limit the harness's own effect last saw. It is declared after the
   * hook, so once it has run for a limit, the hook's effects have too. */
  seen: ProviderRateLimit | null | undefined
  escapes: number
}

let ctl: Ctl
let draft: { current: string }
let messages: Message[]
let mounted: MountedHook | null = null

function Harness({
  ctl,
  draft,
  setMessages,
  initialLoading,
}: {
  ctl: Ctl
  draft: { current: string }
  setMessages: Dispatch<SetStateAction<Message[]>>
  initialLoading: boolean
}): React.ReactNode {
  const [isLoading, setLoading] = useState(initialLoading)
  useRateLimitResume({ isLoading, inputValueRef: draft, setMessages })
  const limit = useProviderRateLimit()
  ctl.store = useAppStateStore()
  ctl.setLoading = setLoading
  ctl.loading = isLoading
  useEffect(() => {
    ctl.seen = limit
  }, [ctl, limit])
  // Registered after the hook's Esc binding: an Esc the binding consumes
  // never reaches this one.
  useInput((_input, key) => {
    if (key.escape) ctl.escapes += 1
  })
  return null
}

async function mount(initialLoading = false): Promise<void> {
  const setMessages: Dispatch<SetStateAction<Message[]>> = action => {
    messages = typeof action === 'function' ? action(messages) : action
  }
  mounted = await mountHook(
    <AppStateProvider>
      <KeybindingSetup>
        <Harness ctl={ctl} draft={draft} setMessages={setMessages} initialLoading={initialLoading} />
      </KeybindingSetup>
    </AppStateProvider>,
  )
  await waitForCondition(() => ctl.seen !== undefined, { label: 'the first render' })
}

beforeEach(() => {
  armed = []
  toastTimers = []
  ctl = { seen: undefined, escapes: 0 } as Ctl
  draft = { current: '' }
  messages = []
  clearProviderRateLimit()
  resetCommandQueue()
  setIsInteractive(true)

  spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
    const handle = realSetTimeout(fn, ms, ...args)
    if (args.length === 0 && (fn.name === 'check' || ms === RESUME_GRACE_MS)) {
      armed.push({ fn, ms: ms ?? 0, handle, cleared: false, fired: false })
    } else if (args.length > 0 && ctl.store && args[0] === ctl.store.setState) {
      toastTimers.push(handle)
    }
    return handle
  }) as typeof setTimeout)
  spyOn(globalThis, 'clearTimeout').mockImplementation(((handle?: ReturnType<typeof setTimeout>) => {
    for (const timer of armed) if (timer.handle === handle) timer.cleared = true
    clearHandle(handle)
  }) as typeof clearTimeout)
})

afterEach(async () => {
  await mounted?.cleanup()
  mounted = null
  for (const timer of armed) clearHandle(timer.handle)
  for (const handle of toastTimers) clearHandle(handle)
  mock.restore()
  clearProviderRateLimit()
  resetCommandQueue()
  setIsInteractive(savedInteractive)
})

// ── fixtures ────────────────────────────────────────────────────────────────

let seq = 0
function makeLimit(overrides: Partial<ProviderRateLimit> = {}): ProviderRateLimit {
  seq += 1
  return {
    kind: 'window',
    source: 'openai-reset',
    resetsAtMs: Date.now() + 90_000,
    providerLabel: 'OpenAI',
    model: 'gpt-5',
    observedAtMs: 1_700_000_000_000 + seq,
    ...overrides,
  }
}

async function record(limit: ProviderRateLimit | null): Promise<void> {
  if (limit) publishProviderRateLimit(limit)
  else clearProviderRateLimit()
  await waitForCondition(() => ctl.seen === limit, { label: 'the hook to see the limit' })
}

function toasts(): Array<{ key: string; text?: string; priority?: string; timeoutMs?: number }> {
  const { current, queue } = ctl.store.getState().notifications
  return [...(current ? [current] : []), ...queue] as Array<{
    key: string
    text?: string
    priority?: string
    timeoutMs?: number
  }>
}

const toast = (key: string) => toasts().find(t => t.key === key)

function dismissToasts(): void {
  ctl.store.setState(prev => ({ ...prev, notifications: { current: null, queue: [] } }))
}

async function setLoading(value: boolean): Promise<void> {
  ctl.setLoading(value)
  await waitForCondition(() => ctl.loading === value, { label: `isLoading=${value}` })
}

/** Record a limit, let its reset pass and open the resume window. */
async function openWindow(limit = makeLimit()): Promise<ProviderRateLimit> {
  await record(limit)
  fire(live(checkTimers()).at(-1))
  await waitForCondition(() => live(windowTimers()).length === 1, { label: 'the resume window' })
  return limit
}

function nothingResumed(limit: ProviderRateLimit): void {
  expect(getProviderRateLimit()).toBe(limit)
  expect(messages).toEqual([])
  expect(getCommandQueue()).toEqual([])
}

// ── announce ────────────────────────────────────────────────────────────────

describe('announcing a limit', () => {
  test('a new limit is shown as a high-priority toast naming the provider and the wait', async () => {
    await mount()
    // 2h 13m 30s ahead rounds up to the same minute however long the test takes.
    const limit = makeLimit({ resetsAtMs: Date.now() + (133 * 60 + 30) * 1000 })

    await record(limit)

    expect(toast(LIMIT_KEY)).toMatchObject({
      key: LIMIT_KEY,
      text: 'OpenAI · rate limited · back in 2h 14m',
      priority: 'high',
    })
    expect(toast(LIMIT_KEY)!.text).toBe(describeLimit(limit, Date.now()))
  })

  test('the same record is not announced twice; a new record is', async () => {
    await mount()
    const first = makeLimit()
    await record(first)
    expect(toast(LIMIT_KEY)?.text).toStartWith('OpenAI · ')
    dismissToasts()

    // Same observedAtMs, so the same record however its other fields read.
    await record({ ...first, providerLabel: 'Other' })
    expect(toasts()).toEqual([])

    await record({ ...first, providerLabel: 'Third', observedAtMs: first.observedAtMs + 1_000 })
    expect(toast(LIMIT_KEY)?.text).toStartWith('Third · ')
  })

  test('after the limit clears, the same record is announced again', async () => {
    await mount()
    const limit = makeLimit()
    await record(limit)
    dismissToasts()

    await record(null)
    await record(limit)

    expect(toast(LIMIT_KEY)?.text).toStartWith('OpenAI · ')
  })
})

// ── wait, window, resume ────────────────────────────────────────────────────

describe('waiting out the reset', () => {
  test('arms one wait for the time left until the reset', async () => {
    await mount()
    await record(makeLimit({ resetsAtMs: Date.now() + 90_000 }))

    expect(checkTimers()).toHaveLength(1)
    expect(checkTimers()[0]!.ms).toBeGreaterThan(80_000)
    expect(checkTimers()[0]!.ms).toBeLessThanOrEqual(90_000)
  })

  test('idle when the reset passes: opens the window, then resumes at its end', async () => {
    await mount()
    const limit = await openWindow()

    expect(windowTimers()[0]!.ms).toBe(RESUME_GRACE_MS)
    expect(toast(RESUME_KEY)).toMatchObject({
      text: 'Limit reset · resuming… (esc to cancel)',
      priority: 'immediate',
      timeoutMs: RESUME_GRACE_MS,
    })
    // Nothing is sent before the window ends.
    nothingResumed(limit)

    fire(windowTimers()[0])

    expect(getProviderRateLimit()).toBeNull()
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ type: 'system', content: RESUME_MARKER, level: 'info' })
    expect(getCommandQueue()).toEqual([{ ...RESUME_COMMAND }])
  })

  const busy: Array<[string, () => Promise<void>, () => Promise<void>]> = [
    ['a query in flight', () => setLoading(true), () => setLoading(false)],
    [
      'a draft in the prompt',
      async () => {
        draft.current = 'half a thought'
      },
      async () => {
        draft.current = ''
      },
    ],
    [
      'a command already queued',
      async () => {
        enqueue({ value: 'next thing', mode: 'prompt' })
      },
      async () => {
        resetCommandQueue()
      },
    ],
  ]

  for (const [what, makeBusy, makeIdle] of busy) {
    test(`with ${what} when the reset passes, it re-checks until the session is idle`, async () => {
      await mount()
      await makeBusy()
      const limit = makeLimit()
      await record(limit)

      fire(checkTimers()[0])
      expect(checkTimers()).toHaveLength(2)
      expect(checkTimers()[1]!.ms).toBe(IDLE_RECHECK_MS)
      fire(checkTimers()[1])
      expect(live(checkTimers())).toHaveLength(1)
      expect(windowTimers()).toEqual([])
      expect(toast(RESUME_KEY)).toBeUndefined()

      await makeIdle()
      fire(live(checkTimers())[0])

      await waitForCondition(() => toast(RESUME_KEY) !== undefined, { label: 'the resume window' })
      expect(windowTimers()).toHaveLength(1)
      expect(getProviderRateLimit()).toBe(limit)
    })
  }

  test('busy again by the end of the window: nothing is sent', async () => {
    await mount()
    const limit = await openWindow()

    await setLoading(true)
    fire(windowTimers()[0])

    nothingResumed(limit)
  })

  test('a limit with no reported reset is shown but never waited out', async () => {
    await mount()
    await record(makeLimit({ resetsAtMs: undefined }))

    expect(toast(LIMIT_KEY)?.text).toBe('OpenAI · rate limited')
    expect(checkTimers()).toEqual([])
  })

  test('a reset beyond the horizon is shown but never waited out', async () => {
    await mount()
    await record(makeLimit({ resetsAtMs: Date.now() + 7 * 86_400_000 }))

    expect(toast(LIMIT_KEY)).toBeDefined()
    expect(checkTimers()).toEqual([])
  })

  test(`after ${MAX_AUTO_RESUMES} resumes, a new limit is shown but no wait is armed`, async () => {
    await mount()
    for (let i = 0; i < MAX_AUTO_RESUMES; i++) {
      await openWindow()
      fire(live(windowTimers())[0])
      expect(getProviderRateLimit()).toBeNull()
      // The resumed turn drained the queue.
      resetCommandQueue()
      await waitForCondition(() => ctl.seen === null, { label: `resume ${i + 1}` })
      dismissToasts()
    }
    expect(messages).toHaveLength(MAX_AUTO_RESUMES)
    const armedBefore = checkTimers().length

    await record(makeLimit())

    expect(toast(LIMIT_KEY)).toBeDefined()
    expect(checkTimers()).toHaveLength(armedBefore)
  })
})

describe('closing the window', () => {
  test('Esc during the window cancels the resume', async () => {
    await mount()
    const limit = await openWindow()

    mounted!.streams.stdin.write(ESC)
    await waitForCondition(() => windowTimers()[0]!.cleared, { label: 'the window to close' })

    // The binding consumed the key.
    expect(ctl.escapes).toBe(0)
    nothingResumed(limit)
  })

  test('after a cancel, a new limit is waited out again', async () => {
    await mount()
    await openWindow()
    mounted!.streams.stdin.write(ESC)
    await waitForCondition(() => windowTimers()[0]!.cleared, { label: 'the window to close' })

    await openWindow()

    expect(live(windowTimers())).toHaveLength(1)
  })

  test('after a cancel, the same record seen again is not waited out', async () => {
    await mount()
    const limit = await openWindow()
    mounted!.streams.stdin.write(ESC)
    await waitForCondition(() => windowTimers()[0]!.cleared, { label: 'the window to close' })
    const armedBefore = checkTimers().length

    // Same observedAtMs: the same record, so the cancel still stands.
    await record({ ...limit })

    expect(checkTimers()).toHaveLength(armedBefore)
    nothingResumed(getProviderRateLimit()!)
  })

  test('Esc before the window opens is left to other handlers and cancels nothing', async () => {
    await mount()
    const limit = makeLimit()
    await record(limit)

    mounted!.streams.stdin.write(ESC)
    await waitForCondition(() => ctl.escapes === 1, { label: 'the Esc to pass through' })
    fire(checkTimers()[0])

    await waitForCondition(() => toast(RESUME_KEY) !== undefined, { label: 'the resume window' })
    expect(live(windowTimers())).toHaveLength(1)
  })

  test('a limit recorded while the window is open supersedes it', async () => {
    await mount()
    const first = await openWindow()
    dismissToasts()

    const second = makeLimit({ providerLabel: 'Second' })
    await record(second)
    await waitForCondition(() => windowTimers()[0]!.cleared, { label: 'the window to close' })

    expect(getProviderRateLimit()).toBe(second)
    expect(first).not.toBe(second)
    expect(toast(LIMIT_KEY)?.text).toStartWith('Second · ')
    expect(live(checkTimers())).toHaveLength(1)
    expect(messages).toEqual([])
    expect(getCommandQueue()).toEqual([])
  })

  test('a limit that clears while the window is open closes it', async () => {
    await mount()
    await openWindow()

    await record(null)
    await waitForCondition(() => windowTimers()[0]!.cleared, { label: 'the window to close' })

    expect(messages).toEqual([])
    expect(getCommandQueue()).toEqual([])
  })
})

describe('teardown', () => {
  test('unmounting clears the armed wait', async () => {
    await mount()
    await record(makeLimit())
    expect(live(checkTimers())).toHaveLength(1)

    await mounted!.cleanup()

    expect(checkTimers()[0]!.cleared).toBe(true)
  })

  test('unmounting clears an open window', async () => {
    await mount()
    const limit = await openWindow()

    await mounted!.cleanup()

    expect(windowTimers()[0]!.cleared).toBe(true)
    nothingResumed(limit)
  })
})

describe('a non-interactive session', () => {
  test('neither announces a limit nor waits it out', async () => {
    setIsInteractive(false)
    await mount()

    await record(makeLimit())

    expect(toasts()).toEqual([])
    expect(checkTimers()).toEqual([])
  })
})
