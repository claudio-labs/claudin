// Cover for useAutoModeUnavailableNotification.ts, written ahead of the
// remote-mode deletion, which removes the `if (getIsRemoteMode()) return` line
// from its effect: nothing ever sets remote mode. Nothing here sets, mocks or
// asserts on remote mode, so every test passes unchanged once that line is
// gone.
//
// Everything after the effect's first guard sits behind
// feature('TRANSCRIPT_CLASSIFIER'), which the shipped build turns on and a
// plain `bun test` reads as false. So the suite has two halves, picked by the
// flag the run was started with:
// - `bun test --feature=TRANSCRIPT_CLASSIFIER <this file>` runs the shipped
//   behaviour. The shift-tab carousel wrapping back to default from a mode
//   other than auto, while auto mode is unavailable and the user opted in,
//   shows the reason once per session as a medium-priority warning. Leaving
//   auto, moving anywhere but default, an available auto mode, or no opt-in
//   say nothing. The previous mode is tracked across every change, not just
//   the first.
// - A plain `bun test` runs the flag-off half: the same wrap says nothing.
//
// Settings are pinned in the per-source and merged caches (opt-in through
// skipAutoPermissionPrompt, the reason through permissions.disableAutoMode)
// and reset after each test; nothing is read from or written to disk. The
// circuit breaker is put back to what it was.
import { afterEach, describe, expect, test } from 'bun:test'
import { feature } from 'bun:bundle'

import type { PermissionMode } from 'src/permissions/PermissionMode.js'
import { isAutoModeCircuitBroken, setAutoModeCircuitBroken } from 'src/permissions/autoModeState.js'
import {
  drain,
  mountNotificationHook,
  type MountedNotificationHook,
} from 'src/platform/notifications/__testutils__/notificationHookHarness.js'
import { useAutoModeUnavailableNotification } from 'src/platform/notifications/useAutoModeUnavailableNotification.js'
import {
  resetSettingsCache,
  setCachedSettingsForSource,
  setSessionSettingsCache,
} from 'src/platform/settings/settingsCache.js'
import type { SettingsJson } from 'src/platform/settings/types.js'
import type { Notification } from 'src/terminal/contexts/notifications.js'

const CLASSIFIER = feature('TRANSCRIPT_CLASSIFIER') ? true : false

const SETTINGS_REASON: Notification = {
  key: 'auto-mode-unavailable',
  text: 'auto mode disabled by settings',
  color: 'warning',
  priority: 'medium',
}

const savedCircuitBroken = isAutoModeCircuitBroken()
let ui: MountedNotificationHook<null, void> | null = null

afterEach(async () => {
  await ui?.cleanup()
  ui = null
  setAutoModeCircuitBroken(savedCircuitBroken)
  resetSettingsCache()
})

/** Opt in (or not) and disable auto mode in settings (or not), in the caches only. */
function pinSettings({ optIn, disabled }: { optIn: boolean; disabled: boolean }): void {
  for (const source of ['userSettings', 'localSettings', 'flagSettings', 'policySettings'] as const) {
    setCachedSettingsForSource(source, {})
  }
  if (optIn) setCachedSettingsForSource('flagSettings', { skipAutoPermissionPrompt: true })
  const merged = disabled ? { permissions: { disableAutoMode: 'disable' } } : {}
  setSessionSettingsCache({ settings: merged as SettingsJson, errors: [] })
}

async function mount(
  settings: { optIn: boolean; disabled: boolean },
  isAutoModeAvailable = false,
): Promise<MountedNotificationHook<null, void>> {
  pinSettings(settings)
  ui = await mountNotificationHook(() => useAutoModeUnavailableNotification(), null)
  await setPermissions(ui, { mode: 'default', isAutoModeAvailable })
  return ui
}

function setPermissions(
  view: MountedNotificationHook<null, void>,
  change: { mode?: PermissionMode; isAutoModeAvailable?: boolean },
): Promise<void> {
  return view.setAppState(prev => ({
    ...prev,
    toolPermissionContext: { ...prev.toolPermissionContext, ...change },
  }))
}

/** Walk the carousel through `modes`, one commit per step. */
async function cycle(view: MountedNotificationHook<null, void>, ...modes: PermissionMode[]): Promise<void> {
  for (const mode of modes) await setPermissions(view, { mode })
}

function clearQueue(view: MountedNotificationHook<null, void>): void {
  view.store.setState(prev => ({ ...prev, notifications: { current: null, queue: [] } }))
}

describe.if(CLASSIFIER)('useAutoModeUnavailableNotification — the shipped build (TRANSCRIPT_CLASSIFIER on)', () => {
  test('wrapping back to default past the auto slot shows the reason, a medium-priority warning', async () => {
    const view = await mount({ optIn: true, disabled: true })
    await cycle(view, 'acceptEdits', 'plan', 'default')
    expect(view.shown()).toEqual([SETTINGS_REASON])
  })

  test('the text follows the reason: a tripped circuit breaker says the plan lacks it', async () => {
    setAutoModeCircuitBroken(true)
    const view = await mount({ optIn: true, disabled: false })
    await cycle(view, 'plan', 'default')
    expect(view.texts()).toEqual(['auto mode is unavailable for your plan'])
  })

  test('it is shown once per session, not on every wrap', async () => {
    const view = await mount({ optIn: true, disabled: true })
    await cycle(view, 'plan', 'default')
    expect(view.shown()).toHaveLength(1)
    clearQueue(view)
    await cycle(view, 'acceptEdits', 'plan', 'default')
    await drain()
    expect(view.shown()).toEqual([])
  })

  test('the previous mode is tracked across every change, so only the step into default counts', async () => {
    const view = await mount({ optIn: true, disabled: true })
    await cycle(view, 'acceptEdits')
    expect(view.shown()).toEqual([])
    await cycle(view, 'plan')
    expect(view.shown()).toEqual([])
    await cycle(view, 'default')
    expect(view.shown()).toEqual([SETTINGS_REASON])
  })

  test('leaving auto for default is not a wrap: nothing', async () => {
    const view = await mount({ optIn: true, disabled: true })
    await cycle(view, 'auto', 'default')
    await drain()
    expect(view.shown()).toEqual([])
  })

  test('auto mode becoming unavailable while already in default is not a wrap: nothing', async () => {
    const view = await mount({ optIn: true, disabled: true }, true)
    await setPermissions(view, { isAutoModeAvailable: false })
    await drain()
    expect(view.shown()).toEqual([])
  })

  test('with auto mode available the slot was not skipped: nothing', async () => {
    const view = await mount({ optIn: true, disabled: true }, true)
    await cycle(view, 'plan', 'default')
    await drain()
    expect(view.shown()).toEqual([])
  })

  test('without the opt-in the user never expected the slot: nothing', async () => {
    const view = await mount({ optIn: false, disabled: true })
    await cycle(view, 'plan', 'default')
    await drain()
    expect(view.shown()).toEqual([])
  })
})

describe.if(!CLASSIFIER)('useAutoModeUnavailableNotification — a build without the classifier', () => {
  test('the same wrap past the auto slot says nothing', async () => {
    const view = await mount({ optIn: true, disabled: true })
    await cycle(view, 'acceptEdits', 'plan', 'default')
    await drain()
    expect(view.shown()).toEqual([])
  })
})
