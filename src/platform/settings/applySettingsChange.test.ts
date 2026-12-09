import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { setFlagSettingsInline } from 'src/platform/bootstrap/state/sessionFlags.js'
import {
  getCurrentProjectConfig,
  saveCurrentProjectConfig,
} from 'src/platform/config/config.js'
import { applySettingsChange } from 'src/platform/settings/applySettingsChange.js'
import { getInitialSettings } from 'src/platform/settings/settings.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import {
  type AppState,
  getDefaultAppState,
} from 'src/terminal/state/AppStateStore.js'

function setSettings(settings: Record<string, unknown> | null): void {
  setFlagSettingsInline(settings)
  resetSettingsCache()
}

/** Runs one settings change against `prev`, the way the store applies it. */
function apply(prev: AppState): AppState {
  let state = prev
  applySettingsChange('flagSettings', updater => {
    state = updater(state)
  })
  return state
}

function withContext(
  overrides: Partial<AppState['toolPermissionContext']>,
): AppState {
  const state = getDefaultAppState()
  return {
    ...state,
    toolPermissionContext: { ...state.toolPermissionContext, ...overrides },
  }
}

const savedEffortPin = getCurrentProjectConfig().activeEffortForProject

function setEffortPin(pin: string | undefined): void {
  saveCurrentProjectConfig(current => ({
    ...current,
    activeEffortForProject: pin as never,
  }))
}

beforeEach(() => setEffortPin(undefined))

afterEach(() => {
  setSettings(null)
  setEffortPin(savedEffortPin)
})

describe('applySettingsChange', () => {
  test('pushes the settings read from disk into the state', () => {
    setSettings({ includeCoAuthoredBy: false })
    const next = apply(getDefaultAppState())
    expect(next.settings).toEqual(getInitialSettings())
    expect(next.settings.includeCoAuthoredBy).toBe(false)
  })

  test('re-reads the permission rules', () => {
    setSettings({ permissions: { allow: ['Bash(ls:*)'], deny: ['Bash(rm:*)'] } })
    const next = apply(getDefaultAppState())
    expect(next.toolPermissionContext.alwaysAllowRules.flagSettings).toEqual(['Bash(ls:*)'])
    expect(next.toolPermissionContext.alwaysDenyRules.flagSettings).toEqual(['Bash(rm:*)'])
  })

  test('revokes bypass mode once the settings disable it', () => {
    setSettings({ permissions: { disableBypassPermissionsMode: 'disable' } })
    const next = apply(
      withContext({ mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true }),
    )
    expect(next.toolPermissionContext.mode).toBe('default')
    expect(next.toolPermissionContext.isBypassPermissionsModeAvailable).toBe(false)
  })

  test('leaves bypass mode alone while the settings allow it', () => {
    setSettings({})
    const next = apply(
      withContext({ mode: 'bypassPermissions', isBypassPermissionsModeAvailable: true }),
    )
    expect(next.toolPermissionContext.mode).toBe('bypassPermissions')
    expect(next.toolPermissionContext.isBypassPermissionsModeAvailable).toBe(true)
  })

  test('a disabled bypass mode that was not available stays as it was', () => {
    setSettings({ permissions: { disableBypassPermissionsMode: 'disable' } })
    const next = apply(withContext({ mode: 'default', isBypassPermissionsModeAvailable: false }))
    expect(next.toolPermissionContext.mode).toBe('default')
    expect(next.toolPermissionContext.isBypassPermissionsModeAvailable).toBe(false)
  })

  describe('effortLevel', () => {
    const before = (): AppState => ({
      ...getDefaultAppState(),
      effortValue: 'low',
      settings: { ...getDefaultAppState().settings, effortLevel: 'low' },
    })

    test('a new level reaches the session effort', () => {
      setSettings({ effortLevel: 'high' })
      expect(apply(before()).effortValue).toBe('high')
    })

    test('an unchanged level leaves the session effort alone', () => {
      setSettings({ effortLevel: 'low' })
      const prev = { ...before(), effortValue: 'max' as const }
      expect(apply(prev).effortValue).toBe('max')
    })

    test('a removed level keeps the session effort', () => {
      setSettings({})
      expect(apply(before()).effortValue).toBe('low')
    })

    test('a project pin outranks the global level', () => {
      setEffortPin('max')
      setSettings({ effortLevel: 'high' })
      expect(apply(before()).effortValue).toBe('low')
    })
  })
})
