// Cover for the /config list (Config.tsx), written ahead of its split into
// configSettingsItems / configKeys / configLabels / NotifChannelLabel. Pins
// what a user sees and what each key writes: the grouped list, navigation and
// scrolling, search, every row's change (boolean flip, enum cycle, the write
// it lands in), the change summary Enter closes with, and the revert Esc runs.
// The submenus and the rows that only appear behind a gate are in
// Config.submenus.cover.test.tsx.
//
// The component is driven as a black box on a real Ink root, through
// __testutils__/configScreenHarness.tsx: global config is a fake store with
// production write semantics, settings files live in temp dirs, AppState is a
// real provider. No module is mocked.
//
// What this cannot reach: the five feature() calls read false under bun test.
// TRANSCRIPT_CLASSIFIER hides the "Use auto mode during plan" row, keeps
// `auto` out of the permission-mode options and drops useAutoModeDuringPlan
// from the revert; BRIDGE_MODE hides the "Enable Remote Control for all
// sessions" row. Those lines are listed in the cover report.
import { describe, expect, test } from 'bun:test'

import { getUserMsgOptIn, setUserMsgOptIn } from 'src/platform/bootstrap/state.js'
import {
  KEY,
  mountConfig,
  plainSummary,
  rowValue,
  selectedLabel,
  useConfigScreenEnv,
} from 'src/platform/settings/__testutils__/configScreenHarness.js'

const env = useConfigScreenEnv()

const SEARCH_FOOTER = 'Type to filter · Enter/↓ to select · ↑ to tabs · Esc to clear'
const LIST_FOOTER = 'Space to change · Enter to save · / to search · Esc to cancel'
const HEADER_FOOTER = '←/→ tab to switch · ↓ to return · Esc to close'
// The warning shares the thinking-mode row's single line and is cut at the
// pane's edge; this is the part that fits the harness's 110 columns.
const THINKING_WARNING = 'Changing thinking mode mid-conversation'

const SECTIONS = [
  'Model & thinking',
  'Agents & workflows',
  'Tools & permissions',
  'Interface',
  'Terminal',
  'Notifications',
  'Integrations',
  'Context & privacy',
  'Updates & account',
]

const NO_LOGIN = 'disabled (no claude.ai login, /provider signs in)'
/** Default rows, in display order, with the value each shows at mount. */
const DEFAULT_ROWS: Array<[label: string, value: string]> = [
  ['Model', 'Default (recommended)'],
  ['Thinking mode', 'true'],
  ['Output style', 'default'],
  ['Language', 'Default (English)'],
  ['Auto-compact', 'true'],
  ['Auto-background agents', 'false'],
  ['Workflows run in background', 'false'],
  ['Messages from other sessions', 'default'],
  ['Default permission mode', 'Default'],
  ['Bash output filter', 'true'],
  ['Bash output line cap', 'true'],
  ['Tool result compaction (Grep/Glob)', 'true'],
  ['Repeated-failure hint', 'true'],
  ['Rewind code (checkpoints)', 'true'],
  ['Respect .gitignore in file picker', 'true'],
  ['Theme', 'Dark mode'],
  ['Verbose output', 'false'],
  ['Show turn duration', 'true'],
  ['Collapse edits', 'all'],
  ['Cache stats display', 'compact'],
  ['Show tips', 'true'],
  ['Reduce motion', 'false'],
  ['Show PR/MR status footer', 'true'],
  ['Prompt suggestions', 'true'],
  ['Editor mode', 'normal'],
  ['Inline terminal images', 'auto'],
  ['Terminal UI renderer', 'default'],
  ['Frame rate (60fps)', 'auto'],
  ['Nerd Font icons (off)', 'auto'],
  ['Terminal progress bar', 'true'],
  ['Always copy full response (skip /copy)', 'false'],
  ['Notifications', 'Auto'],
  ['Auto-connect to IDE (external terminal)', 'false'],
  ['claude.ai connectors', NO_LOGIN],
  ['Thinking history redaction', 'true'],
  ['Narration history redaction', 'true'],
  ['Auto-update channel', 'latest'],
  ['Anthropic account', NO_LOGIN],
]

function expectInOrder(haystack: string, needles: string[]): void {
  let from = 0
  for (const needle of needles) {
    const at = haystack.indexOf(needle, from)
    expect({ needle, found: at >= 0 }).toEqual({ needle, found: true })
    from = at + needle.length
  }
}

describe('the list at mount', () => {
  test('opens in search mode with every default row grouped under its section', async () => {
    const ui = await mountConfig()
    try {
      const frame = ui.frame()
      expect(frame).toContain('⌕ Search settings…')
      expect(frame).toContain(SEARCH_FOOTER)
      expect(selectedLabel(frame)).toBeUndefined()
      expectInOrder(frame, SECTIONS)
      expectInOrder(
        frame,
        DEFAULT_ROWS.map(([label]) => label),
      )
      for (const [label, value] of DEFAULT_ROWS) {
        expect({ label, value: rowValue(frame, label) }).toEqual({ label, value })
      }
      // Rows that only appear behind a gate stay out of the default list.
      for (const absent of ['Fast mode', 'Copy on select', 'Diff tool', 'Teammate mode', 'API key']) {
        expect(frame).not.toContain(absent)
      }
      expect(ui.searchModeChanges).toEqual([true])
    } finally {
      await ui.cleanup()
    }
  })

  test('a stored legacy "emacs" editor mode shows as normal', async () => {
    env.seedGlobalConfig({ editorMode: 'emacs' })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Editor mode')).toBe('normal')
    } finally {
      await ui.cleanup()
    }
  })

  test('CLAUDIN_DISABLE_FILE_CHECKPOINTING drops the rewind row', async () => {
    process.env.CLAUDIN_DISABLE_FILE_CHECKPOINTING = '1'
    const ui = await mountConfig()
    try {
      expect(ui.frame()).not.toContain('Rewind code (checkpoints)')
      expect(rowValue(ui.frame(), 'Respect .gitignore in file picker')).toBe('true')
    } finally {
      await ui.cleanup()
    }
  })

  test('the renderer, frame-rate and Nerd Font labels say when an env var pins them', async () => {
    env.setGates({ fullscreenForcedByEnv: true })
    process.env.CLAUDIN_FPS = '120'
    process.env.CLAUDIN_NERD_FONT = '1'
    const ui = await mountConfig()
    try {
      const frame = ui.frame()
      expect(rowValue(frame, 'Terminal UI renderer (env)')).toBe('default')
      expect(rowValue(frame, 'Frame rate (env, 120fps)')).toBe('auto')
      expect(rowValue(frame, 'Nerd Font icons (env, off)')).toBe('auto')
    } finally {
      await ui.cleanup()
    }
  })

  test('the Nerd Font label shows what auto resolved to', async () => {
    env.setGates({ nerdFontGlyphs: true })
    const ui = await mountConfig()
    try {
      expect(rowValue(ui.frame(), 'Nerd Font icons (on)')).toBe('auto')
    } finally {
      await ui.cleanup()
    }
  })
})

describe('moving through the list', () => {
  test('↓ leaves search for the first setting and the footer switches to list keys', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      expect(selectedLabel(ui.frame())).toBe('Model')
      expect(ui.frame()).toContain(LIST_FOOTER)
      // Config keeps Esc in the list too (revert, then close): Settings is told
      // to cede only when the tab header takes the focus.
      expect(ui.searchModeChanges).toEqual([true])
    } finally {
      await ui.cleanup()
    }
  })

  test('↓/j and ↑/k step over section headers', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      for (let i = 0; i < 4; i++) await ui.press('j')
      expect(selectedLabel(ui.frame())).toBe('Auto-compact')
      await ui.press(KEY.down)
      expect(selectedLabel(ui.frame())).toBe('Auto-background agents')
      await ui.press('k')
      expect(selectedLabel(ui.frame())).toBe('Auto-compact')
      await ui.press(KEY.up)
      expect(selectedLabel(ui.frame())).toBe('Language')
    } finally {
      await ui.cleanup()
    }
  })

  test('↓ on the last setting stays put', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      for (let i = 0; i < DEFAULT_ROWS.length + 2; i++) await ui.press(KEY.down)
      expect(selectedLabel(ui.frame())).toBe('Anthropic account')
    } finally {
      await ui.cleanup()
    }
  }, 15_000)

  test('↑ on the first setting goes back to search mode', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.press(KEY.up)
      expect(selectedLabel(ui.frame())).toBeUndefined()
      expect(ui.frame()).toContain(SEARCH_FOOTER)
      expect(ui.searchModeChanges).toEqual([true])
    } finally {
      await ui.cleanup()
    }
  })

  test('a short pane shows a window and counts the settings above and below it', async () => {
    const ui = await mountConfig({ contentHeight: 16 })
    try {
      expect(ui.frame()).toContain('↓ 33 more below')
      expect(ui.frame()).not.toContain('more above')
      await ui.press(KEY.down)
      for (let i = 0; i < 7; i++) await ui.press(KEY.down)
      const frame = ui.frame()
      expect(selectedLabel(frame)).toBe('Messages from other sessions')
      expect(frame).toContain('↑ 4 more above')
      expect(frame).toContain('↓ 30 more below')
      expect(frame).not.toContain('Thinking mode')
      // Back up past the window's top edge: it follows the cursor.
      for (let i = 0; i < 6; i++) await ui.press(KEY.up)
      expect(selectedLabel(ui.frame())).toBe('Thinking mode')
      expect(ui.frame()).toContain('↑ 1 more above')
    } finally {
      await ui.cleanup()
    }
  })

  test('] and [ jump to the next and previous section', async () => {
    const ui = await mountConfig({ contentHeight: 16 })
    try {
      await ui.press(KEY.down)
      await ui.press(']')
      expect(selectedLabel(ui.frame())).toBe('Auto-background agents')
      await ui.press(']')
      expect(selectedLabel(ui.frame())).toBe('Default permission mode')
      await ui.press('[')
      expect(selectedLabel(ui.frame())).toBe('Auto-background agents')
      await ui.press('[')
      await ui.press('[')
      expect(selectedLabel(ui.frame())).toBe('Model')
    } finally {
      await ui.cleanup()
    }
  })

  test('inside the tab row, ↑ from search focuses the tabs and keys stop reaching the list', async () => {
    const ui = await mountConfig({ inTabs: true })
    try {
      await ui.press(KEY.up)
      expect(ui.frame()).toContain(HEADER_FOOTER)
      expect(ui.searchModeChanges.at(-1)).toBe(false)
      await ui.press('x')
      expect(ui.frame()).toContain('⌕ Search settings…')
      await ui.press(KEY.down)
      expect(ui.frame()).toContain(SEARCH_FOOTER)
    } finally {
      await ui.cleanup()
    }
  })
})

describe('search', () => {
  test('a query matches the label, the setting id or the hidden search text', async () => {
    const ui = await mountConfig()
    try {
      await ui.press('flick')
      expect(rowValue(ui.frame(), 'Terminal UI renderer')).toBe('default')
      expect(ui.frame()).not.toContain('Model & thinking')
      expect(ui.frame()).not.toContain('Theme')
      // A query shows a flat list: no section header above the match.
      expect(ui.frame().split('\n').some(line => line.trim() === 'Terminal')).toBe(false)
    } finally {
      await ui.cleanup()
    }
    const byId = await mountConfig()
    try {
      await byId.press('notifchannel')
      expect(rowValue(byId.frame(), 'Notifications')).toBe('Auto')
      expect(byId.frame()).not.toContain('Verbose output')
    } finally {
      await byId.cleanup()
    }
  })

  test('a query with no match says so', async () => {
    const ui = await mountConfig()
    try {
      await ui.press('zzzq')
      expect(ui.frame()).toContain('No settings match "zzzq"')
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc clears the query first, then leaves search mode without closing', async () => {
    const ui = await mountConfig()
    try {
      await ui.press('tips')
      expect(ui.frame()).toContain('⌕ tips')
      await ui.pressEscape()
      expect(ui.frame()).toContain('⌕ Search settings…')
      expect(ui.frame()).toContain(SEARCH_FOOTER)
      await ui.pressEscape()
      expect(ui.frame()).toContain(LIST_FOOTER)
      expect(ui.closes).toEqual([])
    } finally {
      await ui.cleanup()
    }
  })

  test('Enter moves from the query to its first match', async () => {
    const ui = await mountConfig()
    try {
      await ui.press('redaction')
      await ui.press(KEY.enter)
      expect(selectedLabel(ui.frame())).toBe('Thinking history redaction')
      expect(ui.frame()).toContain(LIST_FOOTER)
      expect(ui.closes).toEqual([])
    } finally {
      await ui.cleanup()
    }
  })

  test('the cursor stays on a match when the query shrinks the list under it', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      for (let i = 0; i < 12; i++) await ui.press(KEY.down)
      await ui.press('/')
      await ui.press('motion')
      await ui.press(KEY.enter)
      expect(selectedLabel(ui.frame())).toBe('Reduce motion')
    } finally {
      await ui.cleanup()
    }
  })

  test('in list mode a printable key starts a search with it; j, k, / and space do not', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.press('j')
      await ui.press('k')
      expect(ui.frame()).toContain(LIST_FOOTER)
      await ui.press(KEY.down)
      await ui.press(KEY.space)
      expect(ui.frame()).toContain(LIST_FOOTER)
      await ui.press('\x0f') // ctrl+o: a control key is not a search
      expect(ui.frame()).toContain(LIST_FOOTER)
      await ui.press('v')
      expect(ui.frame()).toContain('⌕ v')
      expect(ui.frame()).toContain(SEARCH_FOOTER)
    } finally {
      await ui.cleanup()
    }
  })

  test('/ opens a fresh search from the list', async () => {
    const ui = await mountConfig()
    try {
      await ui.press('tips')
      await ui.press(KEY.enter)
      expect(ui.frame()).toContain('⌕ tips')
      await ui.press('/')
      expect(ui.frame()).toContain('⌕ Search settings…')
      expect(ui.frame()).toContain(SEARCH_FOOTER)
    } finally {
      await ui.cleanup()
    }
  })
})

describe('changing a setting', () => {
  test('space flips each global-config boolean and the row shows the new value', async () => {
    env.signInToClaudeAi({ id: 'work', name: 'Anthropic' })
    const ui = await mountConfig()
    const flips: Array<[query: string, label: string, key: string, before: boolean]> = [
      ['auto-compact', 'Auto-compact', 'autoCompactEnabled', true],
      ['thinking history', 'Thinking history redaction', 'thinkingHistoryRedactionEnabled', true],
      ['narration', 'Narration history redaction', 'narrationHistoryRedactionEnabled', true],
      ['tool result', 'Tool result compaction (Grep/Glob)', 'toolResultSummarizerEnabled', true],
      ['bash output filter', 'Bash output filter', 'bashOutputFilterEnabled', true],
      ['line cap', 'Bash output line cap', 'bashOutputFilterCapEnabled', true],
      ['auto-background', 'Auto-background agents', 'autoBackgroundAgentsEnabled', false],
      ['repeated', 'Repeated-failure hint', 'repeatedFailureHintEnabled', true],
      ['workflows', 'Workflows run in background', 'workflowsDefaultBackground', false],
      ['rewind', 'Rewind code (checkpoints)', 'fileCheckpointingEnabled', true],
      ['progress bar', 'Terminal progress bar', 'terminalProgressBarEnabled', true],
      ['turn duration', 'Show turn duration', 'showTurnDuration', true],
      ['gitignore', 'Respect .gitignore in file picker', 'respectGitignore', true],
      ['copy full', 'Always copy full response (skip /copy)', 'copyFullResponse', false],
      ['pr/mr', 'Show PR/MR status footer', 'prStatusFooterEnabled', true],
      ['auto-connect', 'Auto-connect to IDE (external terminal)', 'autoConnectIde', false],
      ['connectors', 'claude.ai connectors', 'claudeAiConnectorsEnabled', true],
    ]
    try {
      await ui.press(KEY.down)
      for (const [query, label, key, before] of flips) {
        await ui.focusRow(query)
        expect({ label, shown: rowValue(ui.frame(), label) }).toEqual({ label, shown: String(before) })
        await ui.press(KEY.space)
        const stored = (env.globalConfig() as unknown as Record<string, unknown>)[key]
        expect({ key, stored }).toEqual({ key, stored: !before })
        expect({ label, shown: rowValue(ui.frame(), label) }).toEqual({ label, shown: String(!before) })
      }
    } finally {
      await ui.cleanup()
    }
  }, 30_000)

  test('a second flip writes the value back', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('pr/mr')
      await ui.press(KEY.space)
      await ui.press(KEY.space)
      expect(env.globalConfig().prStatusFooterEnabled).toBe(true)
      expect(env.globalConfigWrites()).toBe(2)
    } finally {
      await ui.cleanup()
    }
  })

  test('←, → and tab change the selected setting too', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('cache stats')
      await ui.press(KEY.right)
      expect(env.globalConfig().showCacheStats).toBe('full')
      await ui.press(KEY.left)
      expect(env.globalConfig().showCacheStats).toBe('off')
      await ui.press(KEY.tab)
      expect(env.globalConfig().showCacheStats).toBe('compact')
      expect(rowValue(ui.frame(), 'Cache stats display')).toBe('compact')
    } finally {
      await ui.cleanup()
    }
  })

  test('an enum steps through its options in order and wraps', async () => {
    const ui = await mountConfig()
    const cycles: Array<[query: string, label: string, read: () => unknown, values: unknown[]]> = [
      ['inline', 'Inline terminal images', () => env.globalConfig().inlineImagesMode, ['enable', 'disable', 'auto']],
      ['editor mode', 'Editor mode', () => env.globalConfig().editorMode, ['vim', 'normal']],
      ['renderer', 'Terminal UI renderer', () => env.globalConfig().flickerFreeMode, [true, false]],
      ['nerd', 'Nerd Font icons (off)', () => env.globalConfig().nerdFontIcons, ['on', 'off', 'auto']],
    ]
    try {
      await ui.press(KEY.down)
      for (const [query, label, read, values] of cycles) {
        await ui.focusRow(query)
        for (const value of values) {
          await ui.press(KEY.space)
          expect({ label, value: read() }).toEqual({ label, value })
        }
      }
      expect(rowValue(ui.frame(), 'Nerd Font icons (off)')).toBe('auto')
    } finally {
      await ui.cleanup()
    }
  }, 15_000)

  test('the renderer row shows the renderer the stored flag selects', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('renderer')
      await ui.press(KEY.space)
      expect(rowValue(ui.frame(), 'Terminal UI renderer')).toBe('fullscreen')
    } finally {
      await ui.cleanup()
    }
  })

  test('the frame-rate label follows the stored rate', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('frame rate')
      await ui.press(KEY.space)
      expect(env.globalConfig().renderFrameRate).toBe('60')
      await ui.press(KEY.space)
      expect(env.globalConfig().renderFrameRate).toBe('120')
      expect(rowValue(ui.frame(), 'Frame rate (120fps)')).toBe('120')
      await ui.press(KEY.space)
      await ui.press(KEY.space)
      await ui.press(KEY.space)
      expect(env.globalConfig().renderFrameRate).toBe('auto')
    } finally {
      await ui.cleanup()
    }
  })

  test('an out-of-range cache-stats value falls back to compact on the next step', async () => {
    env.seedGlobalConfig({ showCacheStats: 'bogus' as unknown as 'compact' })
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('cache stats')
      await ui.press(KEY.space)
      expect(env.globalConfig().showCacheStats).toBe('compact')
      expect(rowValue(ui.frame(), 'Cache stats display')).toBe('compact')
      // From there it steps through the options as usual.
      await ui.press(KEY.space)
      expect(env.globalConfig().showCacheStats).toBe('full')
    } finally {
      await ui.cleanup()
    }
  })

  test('each notification channel shows its own label', async () => {
    const ui = await mountConfig()
    const labels: Array<[stored: string, shown: string]> = [
      ['iterm2', 'iTerm2 (OSC 9)'],
      ['terminal_bell', 'Terminal Bell (\\a)'],
      ['iterm2_with_bell', 'iTerm2 w/ Bell'],
      ['kitty', 'Kitty (OSC 99)'],
      ['ghostty', 'Ghostty (OSC 777)'],
      ['os_native', 'os_native'],
      ['notifications_disabled', 'Disabled'],
      ['auto', 'Auto'],
    ]
    try {
      await ui.press(KEY.down)
      await ui.focusRow('notifications')
      for (const [stored, shown] of labels) {
        await ui.press(KEY.space)
        expect(env.globalConfig().preferredNotifChannel).toBe(stored as 'auto')
        expect({ stored, shown: rowValue(ui.frame(), 'Notifications') }).toEqual({ stored, shown })
      }
    } finally {
      await ui.cleanup()
    }
  })

  for (const [stored, shown] of [
    ['iterm2', 'iTerm2 (OSC 9)'],
    ['terminal_bell', 'Terminal Bell (\\a)'],
    ['kitty', 'Kitty (OSC 99)'],
    ['ghostty', 'Ghostty (OSC 777)'],
  ] as const) {
    test(`a stored ${stored} channel keeps its label across re-renders`, async () => {
      env.seedGlobalConfig({ preferredNotifChannel: stored })
      const ui = await mountConfig()
      try {
        expect(rowValue(ui.frame(), 'Notifications')).toBe(shown)
        // The cursor moves elsewhere: the row re-renders with the same value.
        await ui.press(KEY.down)
        await ui.press(KEY.down)
        expect(rowValue(ui.frame(), 'Notifications')).toBe(shown)
      } finally {
        await ui.cleanup()
      }
    })
  }

  test('the inbound-message policy is written to user settings, and default clears it', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('other sessions')
      for (const value of ['accept', 'hold', 'refuse']) {
        await ui.press(KEY.space)
        expect(env.userSettings()?.crossSessionInbound).toBe(value)
        expect(rowValue(ui.frame(), 'Messages from other sessions')).toBe(value)
      }
      await ui.press(KEY.space)
      expect(env.userSettings()).not.toHaveProperty('crossSessionInbound')
      expect(rowValue(ui.frame(), 'Messages from other sessions')).toBe('default')
    } finally {
      await ui.cleanup()
    }
  })

  test('the default permission mode cycles through the external modes and is saved', async () => {
    env.writeUserSettings(JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }))
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('permission mode')
      const steps: Array<[stored: string, shown: string]> = [
        ['plan', 'Plan Mode'],
        ['acceptEdits', 'Accept edits'],
        ['dontAsk', "Don't Ask"],
        ['default', 'Default'],
      ]
      for (const [stored, shown] of steps) {
        await ui.press(KEY.space)
        expect(env.userSettings()?.permissions).toEqual({ allow: ['Bash(ls)'], defaultMode: stored })
        expect(rowValue(ui.frame(), 'Default permission mode')).toBe(shown)
      }
    } finally {
      await ui.cleanup()
    }
  })

  test('a user settings file with broken JSON refuses the write and the row keeps its value', async () => {
    env.writeUserSettings('{ not json')
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('other sessions')
      await ui.press(KEY.space)
      expect(rowValue(ui.frame(), 'Messages from other sessions')).toBe('default')
      await ui.focusRow('permission mode')
      await ui.press(KEY.space)
      expect(rowValue(ui.frame(), 'Default permission mode')).toBe('Default')
      await ui.press(KEY.enter)
      expect(ui.closes).toEqual([{ result: 'Config dialog dismissed', display: 'system' }])
    } finally {
      await ui.cleanup()
    }
  })

  test('tips and reduced motion go to local settings; reduced motion also reaches AppState', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('tips')
      await ui.press(KEY.space)
      expect(env.localSettings()).toEqual({ spinnerTipsEnabled: false })
      expect(rowValue(ui.frame(), 'Show tips')).toBe('false')
      await ui.focusRow('motion')
      await ui.press(KEY.space)
      expect(env.localSettings()).toEqual({ spinnerTipsEnabled: false, prefersReducedMotion: true })
      expect(ui.appState().settings.prefersReducedMotion).toBe(true)
      expect(rowValue(ui.frame(), 'Reduce motion')).toBe('true')
    } finally {
      await ui.cleanup()
    }
  })

  test('thinking mode and prompt suggestions update AppState and store only the off state', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('thinking mode')
      await ui.press(KEY.space)
      expect(ui.appState().thinkingEnabled).toBe(false)
      expect(env.userSettings()).toEqual({ alwaysThinkingEnabled: false })
      await ui.press(KEY.space)
      expect(ui.appState().thinkingEnabled).toBe(true)
      expect(env.userSettings()).toEqual({})
      await ui.focusRow('prompt suggestions')
      await ui.press(KEY.space)
      expect(ui.appState().promptSuggestionEnabled).toBe(false)
      expect(env.userSettings()).toEqual({ promptSuggestionEnabled: false })
      await ui.press(KEY.space)
      expect(ui.appState().promptSuggestionEnabled).toBe(true)
      expect(env.userSettings()).toEqual({})
    } finally {
      await ui.cleanup()
    }
  })

  test('verbose writes global config and AppState', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('verbose')
      await ui.press(KEY.space)
      expect(env.globalConfig().verbose).toBe(true)
      expect(ui.appState().verbose).toBe(true)
      expect(rowValue(ui.frame(), 'Verbose output')).toBe('true')
    } finally {
      await ui.cleanup()
    }
  })

  test('flipping thinking mode after the model has answered warns, and flipping back clears it', async () => {
    const ui = await mountConfig({ messages: [{ type: 'user' }, { type: 'assistant' }] })
    try {
      await ui.press(KEY.down)
      await ui.press(KEY.down)
      expect(selectedLabel(ui.frame())).toBe('Thinking mode')
      await ui.press(KEY.space)
      expect(ui.flat()).toContain(THINKING_WARNING)
      await ui.press(KEY.space)
      expect(ui.flat()).not.toContain(THINKING_WARNING)
      await ui.press(KEY.space)
      expect(ui.flat()).toContain(THINKING_WARNING)
      await ui.press(KEY.down)
      expect(ui.flat()).not.toContain(THINKING_WARNING)
    } finally {
      await ui.cleanup()
    }
  })

  test('the warning keeps the thinking-mode row on one line, both times it shows', async () => {
    const ui = await mountConfig({ messages: [{ type: 'assistant' }] })
    try {
      await ui.press(KEY.down)
      await ui.press(KEY.down)
      const height = ui.frame().split('\n').length
      for (let shown = 0; shown < 2; shown++) {
        await ui.press(KEY.space)
        const lines = ui.frame().split('\n')
        const row = lines.findIndex(line => line.startsWith('❯ Thinking mode'))
        // The value is whole and the warning follows it on the same line.
        expect(rowValue(lines[row]!, 'Thinking mode') ?? '').toStartWith(`false ${THINKING_WARNING}`)
        // The next line is the next setting: no wrapped tail, no leftover label.
        expect(rowValue(lines[row + 1]!, 'Output style')).toBe('default')
        expect(lines.filter(line => line.includes('Output style'))).toHaveLength(1)
        expect(lines).toHaveLength(height)
        await ui.press(KEY.space)
      }
    } finally {
      await ui.cleanup()
    }
  })

  test('the warning also clears on ↑ into search and on a section jump', async () => {
    const ui = await mountConfig({ messages: [{ type: 'assistant' }] })
    try {
      await ui.press(KEY.down)
      await ui.press(KEY.down)
      await ui.press(KEY.space)
      expect(ui.flat()).toContain(THINKING_WARNING)
      await ui.press(']')
      expect(ui.flat()).not.toContain(THINKING_WARNING)
      await ui.press('[')
      await ui.press(KEY.down)
      await ui.press(KEY.space) // back on: the initial value, no warning
      await ui.press(KEY.space)
      expect(ui.flat()).toContain(THINKING_WARNING)
      await ui.press(KEY.up)
      await ui.press(KEY.up)
      expect(ui.frame()).toContain(SEARCH_FOOTER)
      expect(ui.flat()).not.toContain(THINKING_WARNING)
    } finally {
      await ui.cleanup()
    }
  })

  test('no warning before the model has answered', async () => {
    const ui = await mountConfig({ messages: [{ type: 'user' }] })
    try {
      await ui.press(KEY.down)
      await ui.press(KEY.down)
      await ui.press(KEY.space)
      expect(ui.appState().thinkingEnabled).toBe(false)
      expect(ui.flat()).not.toContain(THINKING_WARNING)
    } finally {
      await ui.cleanup()
    }
  })
})

describe('Enter saves and closes', () => {
  test('with nothing changed it reports the dialog as dismissed', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.press(KEY.enter)
      expect(ui.closes).toEqual([{ result: 'Config dialog dismissed', display: 'system' }])
    } finally {
      await ui.cleanup()
    }
  })

  test('the summary lists every change: tracked ones first, then each changed config key', async () => {
    env.writeUserSettings(JSON.stringify({}))
    env.signInToClaudeAi({ id: 'work', name: 'Anthropic' })
    const ui = await mountConfig()
    const presses: Array<[query: string, times: number]> = [
      ['verbose', 1],
      ['other sessions', 1],
      ['permission mode', 1],
      ['notifications', 1],
      ['editor mode', 1],
      ['auto-connect', 1],
      ['connectors', 1],
      ['auto-compact', 1],
      ['thinking history', 1],
      ['narration', 1],
      ['tool result', 1],
      ['auto-background', 1],
      ['workflows', 1],
      ['bash output filter', 1],
      ['line cap', 1],
      ['repeated', 1],
      ['gitignore', 1],
      ['copy full', 1],
      ['renderer', 1],
      ['frame rate', 1],
      ['nerd', 1],
      ['progress bar', 1],
      ['turn duration', 1],
    ]
    try {
      await ui.press(KEY.down)
      for (const [query, times] of presses) {
        await ui.focusRow(query)
        for (let i = 0; i < times; i++) await ui.press(KEY.space)
      }
      await ui.press(KEY.enter)
      expect(ui.closes).toHaveLength(1)
      expect(ui.closes[0]!.display).toBeUndefined()
      expect(plainSummary(ui.closes[0]!.result)).toEqual([
        'Set verbose to true',
        'Set crossSessionInbound to accept',
        'Set defaultPermissionMode to plan',
        'Set notifications to iterm2',
        'Set editor mode to vim',
        'Enabled auto-connect to IDE',
        'Disabled claude.ai connectors (applies on restart)',
        'Disabled auto-compact',
        'Disabled thinking history redaction',
        'Disabled narration history redaction',
        'Disabled tool result compaction',
        'Enabled auto-background agents',
        'Enabled workflows run in background',
        'Disabled bash output filter',
        'Disabled bash output line cap',
        'Disabled repeated-failure hint',
        'Disabled respect .gitignore in file picker',
        'Enabled always copy full response',
        'Set terminal UI renderer to fullscreen',
        'Set frame rate to 60 (applies on restart)',
        'Set Nerd Font icons to on',
        'Disabled terminal progress bar',
        'Disabled turn duration',
      ])
    } finally {
      await ui.cleanup()
    }
  }, 30_000)

  test('flipping verbose twice takes it back out of the summary', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('verbose')
      await ui.press(KEY.space)
      await ui.press(KEY.space)
      await ui.press(KEY.enter)
      expect(ui.closes).toEqual([{ result: 'Config dialog dismissed', display: 'system' }])
    } finally {
      await ui.cleanup()
    }
  })

  test('a key that started out unset reads as a change once written', async () => {
    env.seedGlobalConfig({ bashOutputFilterEnabled: undefined, repeatedFailureHintEnabled: undefined })
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('bash output filter')
      await ui.press(KEY.space)
      await ui.press(KEY.space)
      await ui.press(KEY.enter)
      // undefined → false → true: displayed the same, stored differently.
      expect(plainSummary(ui.closes[0]!.result)).toEqual(['Enabled bash output filter'])
    } finally {
      await ui.cleanup()
    }
  })

  // Its row is behind BRIDGE_MODE, so only a write from elsewhere can move the
  // key; the summary still reports it once a row change refreshes the copy.
  for (const [atMount, later, line] of [
    [undefined, true, 'Enabled Remote Control for all sessions'],
    [true, false, 'Disabled Remote Control for all sessions'],
    [true, undefined, 'Reset Remote Control to default'],
  ] as const) {
    test(`a Remote Control change made while open is summarised: ${line}`, async () => {
      env.seedGlobalConfig({ remoteControlAtStartup: atMount })
      const ui = await mountConfig()
      try {
        await ui.press(KEY.down)
        env.seedGlobalConfig({ remoteControlAtStartup: later })
        await ui.focusRow('auto-compact')
        await ui.press(KEY.space)
        await ui.press(KEY.enter)
        expect(plainSummary(ui.closes[0]!.result)).toEqual(['Disabled auto-compact', line])
      } finally {
        await ui.cleanup()
      }
    })
  }

  test('Enter inside search mode only moves to the list', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.enter)
      expect(ui.closes).toEqual([])
      expect(selectedLabel(ui.frame())).toBe('Model')
    } finally {
      await ui.cleanup()
    }
  })
})

describe('Esc reverts and closes', () => {
  // Settings closes the dialog on Esc from its tab row; Config's Esc reverts
  // first. In the list both listened and Settings answered, so a toggled row
  // stayed changed (live check, 2026-12-15; main did the same).
  test('inside the Settings dialog, Esc from the list reverts too', async () => {
    const atMount = env.globalConfig()
    const ui = await mountConfig({ inSettings: true })
    try {
      await ui.press(KEY.down)
      await ui.focusRow('auto-compact')
      await ui.press(KEY.space)
      expect(env.globalConfig()).not.toBe(atMount)
      await ui.pressEscape()
      expect(ui.closes).toEqual([{ result: 'Config dialog dismissed', display: 'system' }])
      expect(env.globalConfig()).toBe(atMount)
    } finally {
      await ui.cleanup()
    }
  })

  test('with nothing changed it closes without writing anything', async () => {
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.pressEscape()
      expect(ui.closes).toEqual([{ result: 'Config dialog dismissed', display: 'system' }])
      expect(env.globalConfigWrites()).toBe(0)
      expect(env.userSettings()).toBeNull()
      expect(env.localSettings()).toBeNull()
    } finally {
      await ui.cleanup()
    }
  })

  test('after changes it writes the mount-time state back to every store', async () => {
    env.writeUserSettings(JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, language: 'Deutsch' }))
    env.writeLocalSettings(JSON.stringify({ spinnerTipsEnabled: true }))
    const atMount = env.globalConfig()
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      for (const query of ['auto-compact', 'verbose', 'tips', 'motion', 'thinking mode', 'prompt suggestions', 'permission mode']) {
        await ui.focusRow(query)
        await ui.press(KEY.space)
      }
      expect(env.globalConfig()).not.toBe(atMount)
      expect(ui.appState().verbose).toBe(true)
      await ui.pressEscape()
      expect(ui.closes).toEqual([{ result: 'Config dialog dismissed', display: 'system' }])
      expect(env.globalConfig()).toBe(atMount)
      expect(env.localSettings()).toEqual({ spinnerTipsEnabled: true })
      expect(env.userSettings()).toEqual({ permissions: { allow: ['Bash(ls)'] }, language: 'Deutsch' })
      const state = ui.appState()
      expect(state.verbose).toBe(false)
      expect(state.thinkingEnabled).toBe(true)
      expect(state.promptSuggestionEnabled).toBe(true)
      expect(state.settings.prefersReducedMotion).toBeUndefined()
    } finally {
      await ui.cleanup()
    }
  }, 15_000)

  test('the inbound-message policy is put back, and cleared again when it started unset', async () => {
    env.writeUserSettings(JSON.stringify({ crossSessionInbound: 'hold' }))
    const held = await mountConfig()
    try {
      await held.press(KEY.down)
      await held.focusRow('other sessions')
      await held.press(KEY.space)
      expect(env.userSettings()?.crossSessionInbound).toBe('refuse')
      await held.pressEscape()
      expect(held.closes).toEqual([{ result: 'Config dialog dismissed', display: 'system' }])
      expect(env.userSettings()?.crossSessionInbound).toBe('hold')
    } finally {
      await held.cleanup()
    }
    env.writeUserSettings(JSON.stringify({}))
    const unset = await mountConfig()
    try {
      await unset.press(KEY.down)
      await unset.focusRow('other sessions')
      await unset.press(KEY.space)
      expect(env.userSettings()?.crossSessionInbound).toBe('accept')
      await unset.pressEscape()
      expect(env.userSettings()).not.toHaveProperty('crossSessionInbound')
    } finally {
      await unset.cleanup()
    }
  })

  test('the user-message opt-in is put back when something else moved it', async () => {
    const before = getUserMsgOptIn()
    const ui = await mountConfig()
    try {
      await ui.press(KEY.down)
      await ui.focusRow('auto-compact')
      await ui.press(KEY.space)
      setUserMsgOptIn(!before)
      await ui.pressEscape()
      expect(getUserMsgOptIn()).toBe(before)
    } finally {
      await ui.cleanup()
      setUserMsgOptIn(before)
    }
  })

  test('Esc with the tab row focused is left to the tabs', async () => {
    const ui = await mountConfig({ inTabs: true })
    try {
      await ui.press(KEY.up)
      expect(ui.frame()).toContain(HEADER_FOOTER)
      await ui.pressEscape()
      expect(ui.closes).toEqual([])
    } finally {
      await ui.cleanup()
    }
  })
})
