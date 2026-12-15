// Cover for usePluginAutoupdateNotification.tsx, written ahead of the
// deletion of the remote-mode flag (getIsRemoteMode() reads a STATE field
// nothing ever sets), which removes the early returns at the top of both
// effects. Nothing here sets, mocks or asserts on remote mode; every test
// passes unchanged once those blocks are gone.
//
// The suite pins the hook's two halves. Subscription: it registers with
// pluginAutoupdate's onPluginsAutoUpdated once on mount and hands back the
// unsubscribe, which runs on unmount. Display: an update shows one low
// priority "Plugin(s) updated: … · Run /reload-plugins to apply" toast that
// lasts 10 s — the plugin ids cut at the marketplace `@` (an id with no `@`,
// or one that starts with it, is kept whole), one or two names joined with
// "and", three or more collapsed to a count — and an empty update says
// nothing.
//
// The subscription is the real one: a spy wraps onPluginsAutoUpdated only to
// keep the callback it was handed and to count the unsubscribe, then passes
// both through to the module, and is restored after each test. The hook runs
// on a real Ink root inside a real AppStateProvider
// (__testutils__/notificationHookHarnessB.tsx).
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { useNotificationHookHarness } from 'src/platform/notifications/__testutils__/notificationHookHarnessB.js'
import { usePluginAutoupdateNotification } from 'src/platform/notifications/usePluginAutoupdateNotification.js'
import * as autoupdate from 'src/plugins/pluginAutoupdate.js'

const harness = useNotificationHookHarness()

const realOnPluginsAutoUpdated = autoupdate.onPluginsAutoUpdated

let callbacks: Array<(ids: string[]) => void> = []
let unsubscribes = 0
let spy: ReturnType<typeof spyOn> | null = null

beforeEach(() => {
  callbacks = []
  unsubscribes = 0
  spy = spyOn(autoupdate, 'onPluginsAutoUpdated').mockImplementation(callback => {
    callbacks.push(callback)
    const off = realOnPluginsAutoUpdated(callback)
    return () => {
      unsubscribes++
      off()
    }
  })
})

afterEach(() => {
  spy?.mockRestore()
  spy = null
})

function mount() {
  return harness.mount(() => usePluginAutoupdateNotification(), undefined)
}

/** Deliver an update the way the background job does, to the registered callback. */
async function deliver(ui: Awaited<ReturnType<typeof mount>>, ids: string[]): Promise<void> {
  expect(callbacks).toHaveLength(1)
  await ui.act(() => callbacks[0]!(ids))
}

describe('usePluginAutoupdateNotification — subscription', () => {
  test('subscribes once on mount and says nothing until an update arrives', async () => {
    const ui = await mount()
    expect(callbacks).toHaveLength(1)
    expect(ui.keys()).toEqual([])
    await ui.until(f => f.includes('no notifications'), 'the empty list')
  })

  test('unsubscribes on unmount', async () => {
    const ui = await mount()
    expect(unsubscribes).toBe(0)
    await ui.cleanup()
    expect(unsubscribes).toBe(1)
  })

  test('an empty update says nothing', async () => {
    const ui = await mount()
    await deliver(ui, [])
    expect(ui.keys()).toEqual([])
  })
})

describe('usePluginAutoupdateNotification — the toast', () => {
  test('one plugin: its name without the marketplace, low priority, 10 s', async () => {
    const ui = await mount()
    await deliver(ui, ['formatter@official'])
    await ui.until(
      f => f.includes('plugin-autoupdate-restart » Plugin updated: formatter · Run /reload-plugins to apply'),
      'the singular toast',
    )
    const toast = ui.get('plugin-autoupdate-restart')
    expect(toast?.priority).toBe('low')
    expect(toast?.timeoutMs).toBe(10000)
  })

  test('two plugins are joined with "and"', async () => {
    const ui = await mount()
    await deliver(ui, ['formatter@official', 'linter@team'])
    await ui.until(
      f => f.includes('plugin-autoupdate-restart » Plugins updated: formatter and linter · Run /reload-plugins to apply'),
      'the two-name toast',
    )
  })

  test('three or more collapse to a count', async () => {
    const ui = await mount()
    await deliver(ui, ['a@official', 'b@official', 'c@team'])
    await ui.until(f => f.includes('Plugins updated: 3 plugins · Run /reload-plugins to apply'), 'the counted toast')
    expect(ui.frame()).not.toContain(' and ')
  })

  test('an id with no marketplace, or one that starts with @, is kept whole', async () => {
    const ui = await mount()
    await deliver(ui, ['local-plugin', '@scoped'])
    await ui.until(f => f.includes('Plugins updated: local-plugin and @scoped ·'), 'the whole ids')
  })
})
