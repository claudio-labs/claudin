// Cover for useFastModeNotification.tsx, written ahead of the remote-mode
// deletion, which removes the `if (getIsRemoteMode())` block at the top of each
// of its three effects: nothing ever sets remote mode. Nothing here sets, mocks
// or asserts on remote mode, so every test passes unchanged once those blocks
// are gone. The file is checked-in React-Compiler output and is tested as it is.
//
// The suite pins the four fast-mode notices and what each one does to
// AppState.fastMode:
// - the org turning fast mode on says it is available; turning it off while
//   it is on switches it off and says the org did it; off while off, nothing;
// - an overage rejection switches it off and shows the reason it came with;
// - with fast mode on, a cooldown says why and when it resets (rate limit or
//   overloaded), and its end says fast mode is back;
// - with fast mode off, no cooldown notice at all.
// The listeners follow fast mode turned on after mount, none are installed
// when fast mode is not enabled (CLAUDIN_DISABLE_FAST_MODE, or a third-party
// provider), and none survive an unmount.
//
// The overage and cooldown events come from fastMode.ts's own entry points
// (handleFastModeOverageRejection with an out-of-credits reason, which writes
// nothing; triggerFastModeCooldown and getFastModeRuntimeState). The org event
// has no entry point that stays off the network and off the user's settings,
// so onOrgFastModeChanged is spied to subscribe to a test signal of the same
// kind, restored after each test. The provider is a real Anthropic profile in
// the in-memory test config, the cooldown state is cleared after each test,
// and the env var is put back in afterAll.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'

import {
  drain,
  mountNotificationHook,
  type MountedNotificationHook,
  useNotificationProviders,
} from 'src/platform/notifications/__testutils__/notificationHookHarness.js'
import { useFastModeNotification } from 'src/platform/notifications/useFastModeNotification.js'
import * as fastMode from 'src/providers/fastMode.js'
import { createSignal, type Signal } from 'src/shared/signal.js'

const ORG_CHANGED = 'fast-mode-org-changed'
const OVERAGE_REJECTED = 'fast-mode-overage-rejected'
const COOLDOWN_STARTED = 'fast-mode-cooldown-started'
const COOLDOWN_EXPIRED = 'fast-mode-cooldown-expired'
const OUT_OF_CREDITS = 'Fast mode disabled · extra usage credits exhausted'
const FIVE_MINUTES = 5 * 60_000

const providers = useNotificationProviders()

const savedDisable = process.env.CLAUDIN_DISABLE_FAST_MODE

beforeAll(() => {
  delete process.env.CLAUDIN_DISABLE_FAST_MODE
})

afterAll(() => {
  if (savedDisable === undefined) delete process.env.CLAUDIN_DISABLE_FAST_MODE
  else process.env.CLAUDIN_DISABLE_FAST_MODE = savedDisable
})

let ui: MountedNotificationHook<null, void> | null = null
let org: Signal<[orgEnabled: boolean]> = createSignal()
let orgSpy: ReturnType<typeof spyOn> | null = null

afterEach(async () => {
  await ui?.cleanup()
  ui = null
  orgSpy?.mockRestore()
  orgSpy = null
  fastMode.clearFastModeCooldown()
  delete process.env.CLAUDIN_DISABLE_FAST_MODE
  providers.activate('anthropic')
})

async function mount(isFastMode: boolean): Promise<MountedNotificationHook<null, void>> {
  org = createSignal()
  orgSpy = spyOn(fastMode, 'onOrgFastModeChanged').mockImplementation(org.subscribe)
  ui = await mountNotificationHook(() => useFastModeNotification(), null, { state: { fastMode: isFastMode } })
  return ui
}

const isFastMode = (view: MountedNotificationHook<null, void>) => view.store.getState().fastMode

describe('useFastModeNotification — the org changes fast mode', () => {
  test('turned on: says fast mode is available, immediately', async () => {
    const view = await mount(false)
    org.emit(true)
    expect(view.shown()).toEqual([
      {
        key: ORG_CHANGED,
        color: 'fastMode',
        priority: 'immediate',
        text: 'Fast mode is now available · /fast to turn on',
      },
    ])
    expect(isFastMode(view)).toBe(false)
  })

  test('turned off while fast mode is on: switches it off and says the org did it', async () => {
    const view = await mount(true)
    org.emit(false)
    await view.until(() => !isFastMode(view), 'fast mode off')
    expect(view.shown()).toEqual([
      {
        key: ORG_CHANGED,
        color: 'warning',
        priority: 'immediate',
        text: 'Fast mode has been disabled by your organization',
      },
    ])
  })

  test('turned off while fast mode is already off: nothing', async () => {
    const view = await mount(false)
    org.emit(false)
    await drain()
    expect(view.shown()).toEqual([])
    expect(isFastMode(view)).toBe(false)
  })

  test('fast mode turned on after mount is what the next org change sees', async () => {
    const view = await mount(false)
    await view.setAppState(prev => ({ ...prev, fastMode: true }))
    org.emit(false)
    await view.until(() => !isFastMode(view), 'fast mode off')
    expect(view.texts()).toEqual(['Fast mode has been disabled by your organization'])
  })
})

describe('useFastModeNotification — an overage rejection', () => {
  test('switches fast mode off and shows the reason, immediately', async () => {
    const view = await mount(true)
    fastMode.handleFastModeOverageRejection('out_of_credits')
    await view.until(() => !isFastMode(view), 'fast mode off')
    expect(view.shown()).toEqual([
      { key: OVERAGE_REJECTED, color: 'warning', priority: 'immediate', text: OUT_OF_CREDITS },
    ])
  })
})

describe('useFastModeNotification — a cooldown', () => {
  test('a rate limit says fast mode is off and when it resets', async () => {
    const view = await mount(true)
    fastMode.triggerFastModeCooldown(Date.now() + FIVE_MINUTES, 'rate_limit')
    expect(view.shown()).toEqual([
      {
        key: COOLDOWN_STARTED,
        invalidates: [COOLDOWN_EXPIRED],
        text: 'Fast limit reached and temporarily disabled · resets in 5m',
        color: 'warning',
        priority: 'immediate',
      },
    ])
  })

  test('an overload says so instead', async () => {
    const view = await mount(true)
    fastMode.triggerFastModeCooldown(Date.now() + FIVE_MINUTES, 'overloaded')
    expect(view.texts()).toEqual(['Fast mode overloaded and is temporarily unavailable · resets in 5m'])
  })

  test('its end says fast mode is back, in place of the start notice', async () => {
    const view = await mount(true)
    const resetAt = Date.now() + 5
    fastMode.triggerFastModeCooldown(resetAt, 'rate_limit')
    expect(view.current()?.key).toBe(COOLDOWN_STARTED)
    await view.until(() => Date.now() >= resetAt, 'the reset time')
    expect(fastMode.getFastModeRuntimeState()).toEqual({ status: 'active' })
    expect(view.shown()).toEqual([
      {
        key: COOLDOWN_EXPIRED,
        invalidates: [COOLDOWN_STARTED],
        color: 'fastMode',
        text: 'Fast limit reset · now using fast mode',
        priority: 'immediate',
      },
    ])
  })

  test('with fast mode off, neither the start nor the end says anything', async () => {
    const view = await mount(false)
    const resetAt = Date.now() + 5
    fastMode.triggerFastModeCooldown(resetAt, 'rate_limit')
    await view.until(() => Date.now() >= resetAt, 'the reset time')
    fastMode.getFastModeRuntimeState()
    await drain()
    expect(view.shown()).toEqual([])
  })

  test('fast mode turned on after mount starts listening', async () => {
    const view = await mount(false)
    await view.setAppState(prev => ({ ...prev, fastMode: true }))
    fastMode.triggerFastModeCooldown(Date.now() + FIVE_MINUTES, 'rate_limit')
    expect(view.current()?.key).toBe(COOLDOWN_STARTED)
  })
})

describe('useFastModeNotification — when fast mode is not enabled', () => {
  test('CLAUDIN_DISABLE_FAST_MODE: no org or overage listener, and fast mode is left alone', async () => {
    process.env.CLAUDIN_DISABLE_FAST_MODE = '1'
    const view = await mount(true)
    expect(orgSpy).not.toHaveBeenCalled()
    org.emit(false)
    fastMode.handleFastModeOverageRejection('out_of_credits')
    await drain()
    expect(view.shown()).toEqual([])
    expect(isFastMode(view)).toBe(true)
  })

  test('a third-party provider: the same', async () => {
    providers.activate('openai')
    const view = await mount(true)
    expect(orgSpy).not.toHaveBeenCalled()
    fastMode.handleFastModeOverageRejection('out_of_credits')
    await drain()
    expect(view.shown()).toEqual([])
    expect(isFastMode(view)).toBe(true)
  })
})

describe('useFastModeNotification — after unmount', () => {
  test('no org, overage or cooldown event reaches the store', async () => {
    const view = await mount(true)
    await view.cleanup()
    org.emit(true)
    org.emit(false)
    fastMode.handleFastModeOverageRejection('out_of_credits')
    const resetAt = Date.now() + 5
    fastMode.triggerFastModeCooldown(resetAt, 'rate_limit')
    await view.until(() => Date.now() >= resetAt, 'the reset time')
    fastMode.getFastModeRuntimeState()
    await drain()
    expect(view.shown()).toEqual([])
    expect(isFastMode(view)).toBe(true)
  })
})
