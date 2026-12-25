// Cover for the /config submenus and gated rows (Config.tsx), the second half
// of the suite in Config.cover.test.tsx. Pins, for every row that opens a
// submenu, how it opens (tab row hidden), how Esc in it backs out with nothing
// written, and what a confirmed choice writes and summarises; then the rows
// that only exist behind a gate — fast mode, copy on select, the IDE rows,
// the swarm rows, external CLAUDE.md includes, the custom API key — and the
// disabled-auto-updater variants of the update-channel row.
//
// Same harness as the list suite (__testutils__/configScreenHarness.tsx): the
// submenu components are the real ones, rendered on a real Ink root.
//
// What this cannot reach: the BRIDGE_MODE row (feature() reads false under
// bun test), and the `showSubmenu !== null` guards at the top of
// handleSaveAndClose and handleEscape — the keybindings that call them are
// inactive while a submenu is open, so no key reaches those returns.
import { describe, expect, test } from 'bun:test'

import { getHardcodedTeammateModelFallback } from 'src/agent/coordinator/swarm/teammateModel.js'
import type { MemoryFileInfo } from 'src/memory/instructions/claudemd.js'
import { getCurrentProjectConfig, type ProviderProfile, saveCurrentProjectConfig } from 'src/platform/config/config.js'
import {
  type CloseCall,
  KEY,
  type MountedConfig,
  mountConfig,
  plainSummary,
  rowValue,
  TEST_VERSION,
  useConfigScreenEnv,
} from 'src/platform/settings/__testutils__/configScreenHarness.js'
import { getFastModeModel } from 'src/providers/fastMode.js'
import { modelDisplayString } from 'src/providers/model/model.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'

const env = useConfigScreenEnv()

/**
 * The output-style picker shows its title while it loads the styles, and keys
 * pressed before the list replaces "Loading output styles…" land on nothing.
 */
async function waitForStyleList(ui: MountedConfig): Promise<void> {
  await waitForCondition(() => ui.frame().includes('Preferred output style') && !ui.frame().includes('Loading output styles'), {
    label: 'the output-style list',
  })
}

const DISMISSED: CloseCall = { result: 'Config dialog dismissed', display: 'system' }
const API_KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'
const API_KEY_TAIL = API_KEY.slice(-20)
const ANTHROPIC_WITH_KEY: ProviderProfile = {
  id: 'cfg-anthropic',
  name: 'Anthropic',
  provider: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-opus-5-5',
  apiKey: API_KEY,
}

// Turns agent swarms on; the harness clears it before and restores it after
// every test.
const SWARM_ENV = 'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS'

describe('theme', () => {
  test('opens the theme picker with the tab row hidden; Esc backs out', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('theme')
      await ui.press(KEY.space)
      expect(ui.frame()).toContain('Choose the text style that looks best with your terminal')
      expect(ui.frame()).toContain('Enter to select · Esc to cancel')
      expect(ui.tabsHidden).toEqual([true])
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false])
      expect(rowValue(ui.frame(), 'Theme')).toBe('Dark mode')
      expect(env.globalConfigWrites()).toBe(0)
      expect(ui.closes).toEqual([])
    } finally {
      await ui.cleanup()
    }
  })

  test('a picked theme shows on the row, is saved through the theme provider and summarised on its own', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('theme')
      await ui.press(KEY.space)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      expect(ui.tabsHidden).toEqual([true, false])
      expect(rowValue(ui.frame(), 'Theme')).toBe('Light mode')
      expect(env.globalConfig().theme).toBe('light')
      await ui.press(KEY.enter)
      expect(ui.closes).toHaveLength(1)
      expect(ui.closes[0]!.display).toBeUndefined()
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Set theme to light'])
    } finally {
      await ui.cleanup()
    }
  })

  test('a theme pick followed by another change is in the summary', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('theme')
      await ui.press(KEY.space)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      await ui.focusRow('auto-compact')
      await ui.press(KEY.space)
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Set theme to light', 'Disabled auto-compact'])
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc on the list puts the mount-time theme back', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('theme')
      await ui.press(KEY.space)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      expect(rowValue(ui.frame(), 'Theme')).toBe('Light mode')
      await ui.pressEscape()
      expect(ui.closes).toEqual([DISMISSED])
      expect(env.globalConfig().theme).toBe('dark')
      expect(rowValue(ui.frame(), 'Theme')).toBe('Dark mode')
    } finally {
      await ui.cleanup()
    }
  })

  test('a theme with no friendly name shows its id', async () => {
    const ui = await mountConfig({ theme: 'auto' })
    try {
      expect(rowValue(ui.frame(), 'Theme')).toBe('Auto (match terminal)')
    } finally {
      await ui.cleanup()
    }
  })
})

describe('model', () => {
  test('opens the model picker; Esc backs out without touching the model', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('model')
      await ui.press(KEY.space)
      expect(ui.frame()).toContain('Select model')
      expect(ui.frame()).toContain('Enter to confirm · Esc to cancel')
      expect(ui.tabsHidden).toEqual([true])
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false])
      expect(ui.appState().mainLoopModel).toBeNull()
      expect(rowValue(ui.frame(), 'Model')).toBe('Default (recommended)')
    } finally {
      await ui.cleanup()
    }
  })

  test('a picked model goes to AppState for the session and the summary names it once', async () => {
    const ui = await mountConfig({ appState: { mainLoopModelForSession: 'haiku' } })
    try {
      await ui.press(KEY.down)
      await ui.focusRow('model')
      await ui.press(KEY.space)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      const first = ui.appState().mainLoopModel
      expect(first).not.toBeNull()
      expect(ui.appState().mainLoopModelForSession).toBeNull()
      expect(rowValue(ui.frame(), 'Model')).toBe(String(first))
      await ui.press(KEY.space)
      await ui.press(KEY.down)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      const second = ui.appState().mainLoopModel
      expect(second).not.toBe(first)
      await ui.press(KEY.enter)
      const summary = plainSummary(ui.closes[0]!.result)
      expect(summary).toHaveLength(1)
      expect(summary[0]!.startsWith(`Set model to ${modelDisplayString(second)}`)).toBe(true)
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc on the list puts the mount-time model back', async () => {
    const ui = await mountConfig({ appState: { mainLoopModel: 'haiku', mainLoopModelForSession: 'haiku' } })
    try {
      await ui.press(KEY.down)
      await ui.focusRow('model')
      await ui.press(KEY.space)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      expect(ui.appState().mainLoopModelForSession).toBeNull()
      await ui.pressEscape()
      expect(ui.appState().mainLoopModel).toBe('haiku')
      expect(ui.appState().mainLoopModelForSession).toBe('haiku')
    } finally {
      await ui.cleanup()
    }
  })
})

describe('output style and language', () => {
  test('a picked output style is saved to local settings and summarised', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('output style')
      await ui.press(KEY.space)
      await waitForStyleList(ui)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.localSettings()).toEqual({ outputStyle: 'Explanatory' })
      expect(rowValue(ui.frame(), 'Output style')).toBe('Explanatory')
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Set output style to Explanatory'])
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc in the output-style picker writes nothing; Esc on the list clears a saved style', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('output style')
      await ui.press(KEY.space)
      await waitForStyleList(ui)
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.localSettings()).toBeNull()
      await ui.press(KEY.space)
      await waitForStyleList(ui)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      expect(env.localSettings()).toEqual({ outputStyle: 'Explanatory' })
      await ui.pressEscape()
      expect(ui.closes).toEqual([DISMISSED])
      expect(env.localSettings()).toEqual({})
    } finally {
      await ui.cleanup()
    }
  })

  test('a typed language is saved to user settings and summarised', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('language')
      await ui.press(KEY.space)
      expect(ui.frame()).toContain('Enter your preferred response and voice language:')
      await ui.press('Deutsch')
      await ui.press(KEY.enter)
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.userSettings()).toEqual({ language: 'Deutsch' })
      expect(rowValue(ui.frame(), 'Language')).toBe('Deutsch')
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Set response language to Deutsch'])
    } finally {
      await ui.cleanup()
    }
  })

  test('clearing a saved language goes back to the default, and the summary says so', async () => {
    env.writeUserSettings(JSON.stringify({ language: 'Deutsch' }))
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Language')).toBe('Deutsch')
      await ui.press(KEY.down)
      await ui.focusRow('language')
      await ui.press(KEY.space)
      for (let i = 0; i < 'Deutsch'.length; i++) await ui.press('\x7f')
      await ui.press(KEY.enter)
      expect(env.userSettings()).toEqual({})
      expect(rowValue(ui.frame(), 'Language')).toBe('Default (English)')
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Set response language to Default (English)'])
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc in the language prompt writes nothing', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('language')
      await ui.press(KEY.space)
      await ui.press('Deutsch')
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.userSettings()).toBeNull()
      expect(rowValue(ui.frame(), 'Language')).toBe('Default (English)')
    } finally {
      await ui.cleanup()
    }
  })
})

describe('Anthropic account', () => {
  const WORK = { id: 'work', name: 'Anthropic · work' }
  const HOME = { id: 'home', name: 'Anthropic' }
  const names = () => env.globalConfig().providerProfiles?.map(({ name }) => name)

  test('without a claude.ai login the account and the connectors are disabled, and space does nothing', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      for (const [query, label] of [['nickname', 'Anthropic account'], ['connectors', 'claude.ai connectors']] as const) {
        await ui.focusRow(query)
        expect(rowValue(ui.frame(), label)).toBe('disabled (no claude.ai login, /provider signs in)')
        await ui.press(KEY.space)
        expect(rowValue(ui.frame(), label)).toStartWith('disabled')
      }
      expect(ui.tabsHidden).toEqual([])
      expect(env.globalConfigWrites()).toBe(0)
    } finally {
      await ui.cleanup()
    }
  })

  test('with several, it is the one this project uses', async () => {
    env.signInToClaudeAi(HOME, WORK)
    saveCurrentProjectConfig(current => ({ ...current, activeProviderProfileId: WORK.id }))
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Anthropic account')).toBe('Anthropic · work (work@example.test)')
      expect(rowValue(ui.frame(), 'claude.ai connectors')).toBe('true')
    } finally {
      await ui.cleanup()
    }
  })

  test('a project on another provider has none to name, and keeps the connectors switch', async () => {
    env.signInToClaudeAi(WORK)
    const other: ProviderProfile = { id: 'other', name: 'Other', provider: 'openai', baseUrl: 'https://other.test/v1', model: 'm' }
    env.seedGlobalConfig({
      providerProfiles: [...(env.globalConfig().providerProfiles ?? []), other],
      activeProviderProfileId: other.id,
    })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Anthropic account')).toBe('none (this project uses no claude.ai login)')
      expect(rowValue(ui.frame(), 'claude.ai connectors')).toBe('true')
      await ui.press(KEY.down)
      await ui.focusRow('nickname')
      await ui.press(KEY.space)
      expect(ui.tabsHidden).toEqual([])
    } finally {
      await ui.cleanup()
    }
  })

  test('a typed nickname renames the account and is summarised', async () => {
    env.signInToClaudeAi(HOME, WORK)
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('nickname')
      await ui.press(KEY.space)
      expect(ui.frame()).toContain('Anthropic — nickname')
      // The other account has it.
      await ui.press('work')
      await ui.press(KEY.enter)
      expect(ui.frame()).toContain('There is already a provider named "Anthropic · work".')
      for (let i = 0; i < 'work'.length; i++) await ui.press('\x7f')
      await ui.press('home')
      await ui.press(KEY.enter)
      expect(ui.tabsHidden).toEqual([true, false])
      expect(names()).toEqual(['Anthropic · home', 'Anthropic · work'])
      expect(rowValue(ui.frame(), 'Anthropic account')).toBe('Anthropic · home (home@example.test)')
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Renamed account Anthropic to Anthropic · home'])
    } finally {
      await ui.cleanup()
    }
  })

  test('an emptied nickname is taken off, and Esc on the list puts it back', async () => {
    env.signInToClaudeAi(WORK)
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('nickname')
      await ui.press(KEY.space)
      for (let i = 0; i < 'work'.length; i++) await ui.press('\x7f')
      await ui.press(KEY.enter)
      expect(names()).toEqual(['Anthropic'])
      await ui.pressEscape()
      expect(ui.closes).toEqual([DISMISSED])
      expect(names()).toEqual(['Anthropic · work'])
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc in the prompt, or Enter on the same nickname, writes nothing', async () => {
    // A name of the user's own has no nickname in it, and Enter must not replace it.
    env.signInToClaudeAi({ id: 'mine', name: 'My Claude' })
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('nickname')
      await ui.press(KEY.space)
      await ui.press(KEY.enter)
      await ui.press(KEY.space)
      await ui.press('work')
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false, true, false])
      expect(names()).toEqual(['My Claude'])
      expect(env.globalConfigWrites()).toBe(0)
    } finally {
      await ui.cleanup()
    }
  })
})

describe('collapse tools', () => {
  test('what is left out replaces the keys of the old setting and is summarised', async () => {
    env.seedGlobalConfig({ collapseEditTools: ['Write', 'Patch', 'Refactor'], collapseFileWritesEnabled: true })
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('collapse')
      await ui.press(KEY.space)
      expect(ui.frame()).toContain('Choose which tools fold into one line:')
      expect(ui.frame()).toContain('[ ] Edit') // as the old list had it
      await ui.press(KEY.space) // Read off
      await ui.press(KEY.enter)
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.globalConfig().uncollapsedTools).toEqual(['Read', 'Edit'])
      expect(env.globalConfig()).toHaveProperty('collapseEditTools', undefined)
      expect(env.globalConfig()).toHaveProperty('collapseFileWritesEnabled', undefined)
      expect(rowValue(ui.frame(), 'Collapse tools')).toBe('all but Read, Edit')
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Set collapse tools to all but Read, Edit'])
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc in the picker writes nothing', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('collapse')
      await ui.press(KEY.space)
      await ui.press(KEY.space)
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.globalConfigWrites()).toBe(0)
      expect(rowValue(ui.frame(), 'Collapse tools')).toBe('all')
    } finally {
      await ui.cleanup()
    }
  })
})

describe('auto-update channel', () => {
  test('on latest, the row opens the downgrade dialog; downgrading saves stable', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('auto-update')
      await ui.press(KEY.space)
      expect(ui.flat()).toContain(
        `The stable channel may have an older version than what you're currently running (${TEST_VERSION}).`,
      )
      expect(ui.frame()).toContain('Allow possible downgrade to stable version')
      expect(ui.frame()).toContain(`Stay on current version (${TEST_VERSION}) until stable catches up`)
      expect(ui.tabsHidden).toEqual([true])
      await ui.press(KEY.enter)
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.userSettings()).toEqual({ autoUpdatesChannel: 'stable' })
      expect(rowValue(ui.frame(), 'Auto-update channel')).toBe('stable')
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Set auto-update channel to stable'])
    } finally {
      await ui.cleanup()
    }
  })

  test('"stay" also pins the running version as the minimum', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('auto-update')
      await ui.press(KEY.space)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      expect(env.userSettings()).toEqual({ autoUpdatesChannel: 'stable', minimumVersion: TEST_VERSION })
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc in the downgrade dialog changes nothing', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('auto-update')
      await ui.press(KEY.space)
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.userSettings()).toBeNull()
      expect(rowValue(ui.frame(), 'Auto-update channel')).toBe('latest')
      await ui.press(KEY.enter)
      expect(ui.closes).toEqual([DISMISSED])
    } finally {
      await ui.cleanup()
    }
  })

  test('on stable, the row switches straight back to latest and drops the minimum version', async () => {
    env.writeUserSettings(JSON.stringify({ autoUpdatesChannel: 'stable', minimumVersion: '1.0.0' }))
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Auto-update channel')).toBe('stable')
      await ui.press(KEY.down)
      await ui.focusRow('auto-update')
      await ui.press(KEY.space)
      expect(ui.tabsHidden).toEqual([])
      expect(env.userSettings()).toEqual({ autoUpdatesChannel: 'latest' })
      expect(rowValue(ui.frame(), 'Auto-update channel')).toBe('latest')
      // A direct switch counts as a change: Esc writes the old channel back.
      await ui.pressEscape()
      expect(env.userSettings()).toEqual({ autoUpdatesChannel: 'stable', minimumVersion: '1.0.0' })
    } finally {
      await ui.cleanup()
    }
  })

  test('disabled by config: the row says why and opens an enable dialog that saves the channel', async () => {
    env.setGates({ autoUpdaterDisabledReason: { type: 'config' } })
    env.seedGlobalConfig({ autoUpdates: false })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Auto-update channel')).toBe('disabled (config)')
      await ui.press(KEY.down)
      await ui.focusRow('auto-update')
      await ui.press(KEY.space)
      expect(ui.frame()).toContain('Enable Auto-Updates')
      expect(ui.frame()).toContain('Enable with latest channel')
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.globalConfig().autoUpdates).toBe(true)
      expect(env.userSettings()).toEqual({ autoUpdatesChannel: 'stable' })
    } finally {
      await ui.cleanup()
    }
  })

  test('disabled by an env var: the dialog only explains how to re-enable', async () => {
    env.setGates({ autoUpdaterDisabledReason: { type: 'env', envVar: 'DISABLE_AUTOUPDATER' } })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Auto-update channel')).toBe('disabled (DISABLE_AUTOUPDATER set)')
      await ui.press(KEY.down)
      await ui.focusRow('auto-update')
      await ui.press(KEY.space)
      expect(ui.flat()).toContain(
        'Auto-updates are controlled by an environment variable and cannot be changed here.',
      )
      expect(ui.flat()).toContain('Unset DISABLE_AUTOUPDATER to re-enable auto-updates.')
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.userSettings()).toBeNull()
    } finally {
      await ui.cleanup()
    }
  })

  test('disabled in a development build: the dialog says so', async () => {
    env.setGates({ autoUpdaterDisabledReason: { type: 'development' } })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Auto-update channel')).toBe('disabled (development build)')
      await ui.press(KEY.down)
      await ui.focusRow('auto-update')
      await ui.press(KEY.space)
      expect(ui.flat()).toContain('Auto-updates are disabled in development builds.')
      expect(ui.flat()).not.toContain('to re-enable')
    } finally {
      await ui.cleanup()
    }
  })
})

describe('gated rows', () => {
  test('fast mode: on switches the model and saves the flag, off keeps the model', async () => {
    env.setGates({ fastMode: true })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Fast mode (Opus 5.6 only)')).toBe('false')
      await ui.press(KEY.down)
      await ui.focusRow('fast mode')
      await ui.press(KEY.space)
      expect(ui.appState().fastMode).toBe(true)
      expect(ui.appState().mainLoopModel).toBe(getFastModeModel())
      expect(ui.appState().mainLoopModelForSession).toBeNull()
      expect(env.userSettings()).toEqual({ fastMode: true })
      expect(rowValue(ui.frame(), 'Fast mode (Opus 5.6 only)')).toBe('true')
      await ui.press(KEY.space)
      expect(ui.appState().fastMode).toBe(false)
      expect(ui.appState().mainLoopModel).toBe(getFastModeModel())
      expect(env.userSettings()).toEqual({})
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual([
        `Set model to ${getFastModeModel()}`,
        'Set Fast mode to OFF',
      ])
    } finally {
      await ui.cleanup()
    }
  })

  test('fast mode: Esc restores the model and the flag', async () => {
    env.setGates({ fastMode: true })
    const ui = await mountConfig({ appState: { mainLoopModel: 'haiku' } })
    try {
      await ui.press(KEY.down)
      await ui.focusRow('fast mode')
      await ui.press(KEY.space)
      expect(ui.appState().fastMode).toBe(true)
      await ui.pressEscape()
      expect(ui.appState().fastMode).toBe(false)
      expect(ui.appState().mainLoopModel).toBe('haiku')
      expect(env.userSettings()).toEqual({})
    } finally {
      await ui.cleanup()
    }
  })

  test('copy on select is offered only when the dialog opened fullscreen', async () => {
    env.seedGlobalConfig({ flickerFreeMode: true })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Copy on select')).toBe('true')
      await ui.press(KEY.down)
      await ui.focusRow('copy on select')
      await ui.press(KEY.space)
      expect(env.globalConfig().copyOnSelect).toBe(false)
      // Switching the renderer off keeps the row: it was decided at mount.
      await ui.focusRow('renderer')
      await ui.press(KEY.space)
      expect(env.globalConfig().flickerFreeMode).toBe(false)
      await ui.press('/')
      expect(rowValue(ui.frame(), 'Copy on select')).toBe('false')
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual([
        'Disabled copy on select',
        'Set terminal UI renderer to default',
      ])
    } finally {
      await ui.cleanup()
    }
  })

  test('a connected IDE adds the diff-tool row', async () => {
    const ui = await mountConfig({ mcpClients: [{ type: 'connected', name: 'ide' }] })
    try {
      expect(rowValue(ui.frame(), 'Diff tool')).toBe('auto')
      await ui.press(KEY.down)
      await ui.focusRow('diff tool')
      await ui.press(KEY.space)
      expect(env.globalConfig().diffTool).toBe('terminal')
      expect(rowValue(ui.frame(), 'Diff tool')).toBe('terminal')
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Set diff tool to terminal'])
    } finally {
      await ui.cleanup()
    }
  })

  test('an IDE terminal swaps auto-connect for auto-install', async () => {
    env.setGates({ supportedTerminal: true })
    const ui = await mountConfig()
    try {
      expect(ui.frame()).not.toContain('Auto-connect to IDE')
      expect(rowValue(ui.frame(), 'Auto-install IDE extension')).toBe('true')
      await ui.press(KEY.down)
      await ui.focusRow('auto-install')
      await ui.press(KEY.space)
      expect(env.globalConfig().autoInstallIdeExtension).toBe(false)
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Disabled auto-install IDE extension'])
    } finally {
      await ui.cleanup()
    }
  })

  test('agent swarms add the teammate rows; a mode change clears the CLI override', async () => {
    process.env[SWARM_ENV] = '1'
    env.setGates({ cliTeammateModeOverride: 'tmux' })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Teammate mode [overridden: tmux]')).toBe('auto')
      expect(rowValue(ui.frame(), 'Default teammate model')).toBe(
        modelDisplayString(getHardcodedTeammateModelFallback()),
      )
      await ui.press(KEY.down)
      await ui.focusRow('teammate mode')
      await ui.press(KEY.space)
      expect(env.teammateOverrideClears()).toEqual(['tmux'])
      expect(env.globalConfig().teammateMode).toBe('tmux')
      await ui.press(KEY.space)
      expect(env.teammateOverrideClears()).toEqual(['tmux', 'in-process'])
      expect(env.globalConfig().teammateMode).toBe('in-process')
    } finally {
      await ui.cleanup()
    }
  })

  test('without a CLI override the teammate-mode label is plain', async () => {
    process.env[SWARM_ENV] = '1'
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Teammate mode')).toBe('auto')
    } finally {
      await ui.cleanup()
    }
  })

  test('the teammate model picker: Enter on the default while unset is a no-op', async () => {
    process.env[SWARM_ENV] = '1'
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('teammate model')
      await ui.press(KEY.space)
      expect(ui.flat()).toContain(
        "Default model for newly spawned teammates. The leader can override via the tool call's model parameter.",
      )
      expect(ui.tabsHidden).toEqual([true])
      await ui.press(KEY.enter)
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.globalConfig().teammateDefaultModel).toBeUndefined()
      expect(env.globalConfigWrites()).toBe(0)
      await ui.pressEscape()
      expect(env.globalConfigWrites()).toBe(0)
      expect(ui.closes).toEqual([DISMISSED])
    } finally {
      await ui.cleanup()
    }
  })

  test('the teammate model picker saves a picked model, and Default means the leader’s model', async () => {
    process.env[SWARM_ENV] = '1'
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('teammate model')
      await ui.press(KEY.space)
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      const picked = env.globalConfig().teammateDefaultModel
      expect(typeof picked).toBe('string')
      expect(rowValue(ui.frame(), 'Default teammate model')).toBe(modelDisplayString(picked as string))
      await ui.press(KEY.space)
      await ui.press(KEY.up)
      await ui.press(KEY.enter)
      expect(env.globalConfig().teammateDefaultModel).toBeNull()
      expect(rowValue(ui.frame(), 'Default teammate model')).toBe("Default (leader's model)")
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual([
        "Set teammateDefaultModel to Default (leader's model)",
      ])
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc in the teammate model picker writes nothing', async () => {
    process.env[SWARM_ENV] = '1'
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('teammate model')
      await ui.press(KEY.space)
      await ui.press(KEY.down)
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false])
      expect(env.globalConfigWrites()).toBe(0)
    } finally {
      await ui.cleanup()
    }
  })

  test('an external CLAUDE.md include adds a row that opens the approval dialog', async () => {
    const external: MemoryFileInfo = {
      path: '/elsewhere/shared-rules.md',
      type: 'Project',
      content: 'rules',
      parent: '/project/CLAUDE.md',
    }
    env.setGates({ memoryFiles: [external] })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'External CLAUDE.md includes')).toBe('false')
      await ui.press(KEY.down)
      await ui.focusRow('claude.md')
      await ui.press(KEY.space)
      expect(ui.frame()).toContain('Allow external CLAUDE.md file imports?')
      expect(ui.frame()).toContain('/elsewhere/shared-rules.md')
      expect(ui.frame()).toContain('Esc to disable external includes')
      expect(ui.tabsHidden).toEqual([true])
      await ui.press(KEY.enter)
      expect(ui.tabsHidden).toEqual([true, false])
      expect(getCurrentProjectConfig().hasClaudeMdExternalIncludesApproved).toBe(true)
      expect(rowValue(ui.frame(), 'External CLAUDE.md includes')).toBe('true')
      // Esc in the dialog is a "no", and it is saved.
      await ui.press(KEY.space)
      await ui.pressEscape()
      expect(ui.tabsHidden).toEqual([true, false, true, false])
      expect(getCurrentProjectConfig().hasClaudeMdExternalIncludesApproved).toBe(false)
      expect(rowValue(ui.frame(), 'External CLAUDE.md includes')).toBe('false')
    } finally {
      await ui.cleanup()
    }
  })

  test('the custom API key row: on approves the key, off rejects it', async () => {
    env.seedGlobalConfig({ providerProfiles: [ANTHROPIC_WITH_KEY], activeProviderProfileId: ANTHROPIC_WITH_KEY.id })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), `Use custom API key: ${API_KEY_TAIL}`)).toBe('false')
      await ui.press(KEY.down)
      await ui.focusRow('api key')
      await ui.press(KEY.space)
      expect(env.globalConfig().customApiKeyResponses).toEqual({ approved: [API_KEY_TAIL], rejected: [] })
      expect(rowValue(ui.frame(), `Use custom API key: ${API_KEY_TAIL}`)).toBe('true')
      await ui.press(KEY.space)
      expect(env.globalConfig().customApiKeyResponses).toEqual({ approved: [], rejected: [API_KEY_TAIL] })
      await ui.press(KEY.space)
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Enabled custom API key'])
    } finally {
      await ui.cleanup()
    }
  })

  test('the custom API key row fills in missing approved/rejected lists, and turning it off is summarised', async () => {
    env.seedGlobalConfig({
      providerProfiles: [ANTHROPIC_WITH_KEY],
      activeProviderProfileId: ANTHROPIC_WITH_KEY.id,
      customApiKeyResponses: { approved: [API_KEY_TAIL] } as { approved: string[]; rejected: string[] },
    })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), `Use custom API key: ${API_KEY_TAIL}`)).toBe('true')
      await ui.press(KEY.down)
      await ui.focusRow('api key')
      await ui.press(KEY.space)
      expect(env.globalConfig().customApiKeyResponses).toEqual({ approved: [], rejected: [API_KEY_TAIL] })
      await ui.press(KEY.enter)
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Disabled custom API key'])
    } finally {
      await ui.cleanup()
    }
  })

  for (const [name, stored] of [
    ['no responses object', undefined],
    ['a responses object with no lists', {}],
  ] as const) {
    test(`${name}: turning the key on creates both lists`, async () => {
      env.seedGlobalConfig({
        providerProfiles: [ANTHROPIC_WITH_KEY],
        activeProviderProfileId: ANTHROPIC_WITH_KEY.id,
        customApiKeyResponses: stored as { approved: string[]; rejected: string[] } | undefined,
      })
      const ui = await mountConfig()
      try {
        await ui.press(KEY.down)
        await ui.focusRow('api key')
        await ui.press(KEY.space)
        expect(env.globalConfig().customApiKeyResponses).toEqual({ approved: [API_KEY_TAIL], rejected: [] })
      } finally {
        await ui.cleanup()
      }
    })
  }

  test('a profile without a key, or not on the Anthropic transport, has no API key row', async () => {
    env.seedGlobalConfig({
      providerProfiles: [{ ...ANTHROPIC_WITH_KEY, apiKey: '   ' }],
      activeProviderProfileId: ANTHROPIC_WITH_KEY.id,
    })
    const ui = await mountConfig()
    try {
      expect(ui.frame()).not.toContain('Use custom API key')
    } finally {
      await ui.cleanup()
    }
  })
})
