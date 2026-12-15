// Cover for useStartupNotification.ts, written ahead of the remote-mode
// deletion: that commit drops the `getIsRemoteMode() ||` half of the guard at
// the top of the effect, because nothing ever sets remote mode. Nothing here
// sets, mocks or asserts on remote mode, so every test passes unchanged once
// that half is gone.
//
// The suite pins what the startup notices built on this hook rely on. The
// compute runs once per mount: not again on a re-render with a new compute,
// and not again when the effect itself re-runs (a new store under the hook
// hands it a new addNotification, the one dependency it has). What the compute
// returns reaches the real queue: one notification, each of an array in
// order, nothing for null. An async compute is awaited. A compute that throws
// or rejects goes to logError and adds nothing. The queue is the real one,
// read off the AppState store the footer renders from.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'

import {
  drain,
  mountNotificationHook,
  type MountedNotificationHook,
} from 'src/platform/notifications/__testutils__/notificationHookHarness.js'
import { useStartupNotification } from 'src/platform/notifications/useStartupNotification.js'
import * as log from 'src/shared/log.js'
import type { Notification } from 'src/terminal/contexts/notifications.js'

type Result = Notification | Notification[] | null
type Compute = () => Result | Promise<Result>

const WELCOME: Notification = { key: 'cover-startup-welcome', text: 'welcome back', priority: 'low' }
const TIP: Notification = { key: 'cover-startup-tip', text: 'try /help', priority: 'low' }

let ui: MountedNotificationHook<Compute, void> | null = null

afterEach(async () => {
  await ui?.cleanup()
  ui = null
})

/** A compute that counts its calls and answers what `answer` returns. */
function counting(answer: Compute): Compute & { calls: number } {
  const compute = (() => {
    compute.calls++
    return answer()
  }) as Compute & { calls: number }
  compute.calls = 0
  return compute
}

async function mount(compute: Compute): Promise<MountedNotificationHook<Compute, void>> {
  ui = await mountNotificationHook((c: Compute) => useStartupNotification(c), compute)
  return ui
}

describe('useStartupNotification — what the compute returns', () => {
  test('one notification reaches the queue', async () => {
    const view = await mount(counting(() => WELCOME))
    await view.until(() => view.shown().length > 0, 'the welcome notice')
    expect(view.current()).toEqual(WELCOME)
    expect(view.shown()).toHaveLength(1)
  })

  test('each notification of an array reaches the queue, in order', async () => {
    const view = await mount(counting(() => [WELCOME, TIP]))
    await view.until(() => view.shown().length === 2, 'both notices')
    expect(view.shown().map(n => n.key)).toEqual([WELCOME.key, TIP.key])
  })

  test('null says nothing, and hands the queue nothing to choke on', async () => {
    const logged = spyOn(log, 'logError').mockImplementation(() => {})
    try {
      const compute = counting(() => null)
      const view = await mount(compute)
      await view.until(() => compute.calls === 1, 'the compute call')
      await drain()
      expect(view.shown()).toEqual([])
      expect(logged).not.toHaveBeenCalled()
    } finally {
      logged.mockRestore()
    }
  })

  test('an async compute is awaited before anything is added', async () => {
    let resolve: (value: Result) => void = () => {}
    const pending = new Promise<Result>(r => (resolve = r))
    const compute = counting(() => pending)
    const view = await mount(compute)
    await view.until(() => compute.calls === 1, 'the compute call')
    await drain()
    expect(view.shown()).toEqual([])
    resolve([TIP])
    await view.until(() => view.shown().length > 0, 'the notice after the compute resolved')
    expect(view.shown()).toEqual([TIP])
  })
})

describe('useStartupNotification — once per mount', () => {
  test('a re-render with a new compute runs neither one again', async () => {
    const first = counting(() => WELCOME)
    const view = await mount(first)
    await view.until(() => view.shown().length > 0, 'the first notice')
    const second = counting(() => TIP)
    await view.setProps(second)
    await drain()
    expect(first.calls).toBe(1)
    expect(second.calls).toBe(0)
    expect(view.shown()).toEqual([WELCOME])
  })

  test('the effect running again on a new queue does not run the compute again', async () => {
    const compute = counting(() => WELCOME)
    const view = await mount(compute)
    await view.until(() => view.shown().length > 0, 'the notice')
    const next = await view.replaceStore()
    await drain()
    expect(compute.calls).toBe(1)
    expect(next.getState().notifications).toEqual({ current: null, queue: [] })
    expect(view.shown()).toEqual([WELCOME])
  })
})

describe('useStartupNotification — a failing compute', () => {
  test('a compute that throws goes to logError and adds nothing', async () => {
    const logged = spyOn(log, 'logError').mockImplementation(() => {})
    try {
      const boom = new Error('compute blew up')
      const view = await mount(
        counting(() => {
          throw boom
        }),
      )
      await view.until(() => logged.mock.calls.length > 0, 'the logged error')
      expect(logged.mock.calls[0]?.[0]).toBe(boom)
      expect(view.shown()).toEqual([])
    } finally {
      logged.mockRestore()
    }
  })

  test('a compute that rejects goes to logError and adds nothing', async () => {
    const logged = spyOn(log, 'logError').mockImplementation(() => {})
    try {
      const boom = new Error('compute rejected')
      const view = await mount(counting(() => Promise.reject(boom)))
      await view.until(() => logged.mock.calls.length > 0, 'the logged error')
      expect(logged.mock.calls[0]?.[0]).toBe(boom)
      expect(view.shown()).toEqual([])
    } finally {
      logged.mockRestore()
    }
  })
})
