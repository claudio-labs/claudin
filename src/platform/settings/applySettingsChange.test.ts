import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import { setFlagSettingsInline } from 'src/platform/bootstrap/state/sessionFlags.js'
import {
  getCurrentProjectConfig,
  saveCurrentProjectConfig,
} from 'src/platform/config/config.js'
import { makeGitProject } from 'src/platform/foreignConfig/__testutils__/gitProject.js'
import { clearForeignAgentCaches } from 'src/platform/foreignConfig/refresh.js'
import { applySettingsChange } from 'src/platform/settings/applySettingsChange.js'
import { getInitialSettings } from 'src/platform/settings/settings.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { skillChangeDetector } from 'src/skills/skillChangeDetector.js'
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

  describe('harness', () => {
    // The refresh a new harness starts reads the session's project and the
    // user's settings: a throwaway pair, never the checkout or ~/.claudin.
    const savedCwd = getOriginalCwd()
    const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
    let root = ''

    beforeEach(() => {
      root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'apply-harness-')))
      mkdirSync(join(root, 'config'))
      process.env.CLAUDIN_CONFIG_DIR = join(root, 'config')
      setOriginalCwd(makeGitProject(join(root, 'project')))
      resetSettingsCache()
    })

    afterEach(() => {
      clearForeignAgentCaches()
      setOriginalCwd(savedCwd)
      if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
      else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
      resetSettingsCache()
      rmSync(root, { recursive: true, force: true })
    })

    async function settle(predicate: () => boolean): Promise<void> {
      for (let i = 0; i < 200 && !predicate(); i++) await Bun.sleep(10)
    }

    function countReloads(): { count: number; off: () => void } {
      const box = { count: 0, off: () => {} }
      box.off = skillChangeDetector.subscribe(() => {
        box.count += 1
      })
      return box
    }

    test('another harness reads other agents\u2019 config again', async () => {
      const reloads = countReloads()
      try {
        const defaults = getDefaultAppState()
        let state: AppState = {
          ...defaults,
          settings: { ...defaults.settings, harness: undefined },
          agentDefinitions: { allAgents: [], activeAgents: [] },
        }
        setSettings({ harness: 'claude' })
        applySettingsChange('flagSettings', updater => {
          state = updater(state)
        })
        await settle(() => reloads.count > 0 && state.agentDefinitions.allAgents.length > 0)
        expect(reloads.count).toBe(1)
        // The built-in agents at least: the definitions were read again.
        expect(state.agentDefinitions.allAgents.length).toBeGreaterThan(0)
      } finally {
        reloads.off()
      }
    })

    test('the same harness reads nothing again', async () => {
      const reloads = countReloads()
      try {
        setSettings({ harness: 'claude' })
        const defaults = getDefaultAppState()
        let state: AppState = {
          ...defaults,
          settings: { ...defaults.settings, harness: 'claude' },
          agentDefinitions: { allAgents: [], activeAgents: [] },
        }
        const setState = (updater: (prev: AppState) => AppState): void => {
          state = updater(state)
        }
        applySettingsChange('flagSettings', setState)
        // A change that does refresh, run after: had the first refreshed too,
        // its reload would have been counted by the time this one is done.
        setSettings({ harness: 'gemini' })
        applySettingsChange('flagSettings', setState)
        await settle(() => state.agentDefinitions.allAgents.length > 0)
        expect(reloads.count).toBe(1)
      } finally {
        reloads.off()
      }
    })
  })
})
