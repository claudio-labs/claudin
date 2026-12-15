// Cover for useSettingsErrors.tsx, written ahead of the remote-mode deletion,
// which removes the `if (getIsRemoteMode()) return` block at the top of its
// notification effect: nothing ever sets remote mode. Nothing here sets, mocks
// or asserts on remote mode, so every test passes unchanged once that block is
// gone.
//
// The suite pins both things the hook does with the merged settings errors.
// It returns them, which /doctor renders. And it says how many there are:
// "Found 1 settings issue · /doctor for details" (plural from two on), a
// high-priority warning for a minute. No issues means no notice, and a
// settings change that clears them takes the notice down. Each change
// re-reads the files.
//
// The errors are real ones. A `--settings` file in a temp dir holds the
// content (flag settings are always loaded), and the allowed setting sources
// are emptied so the developer's user, project and local settings and their
// MCP configs stay out. The file is re-read through the real change notifier
// (notifyChange). The sources, the flag path, the config dir and the settings
// cache are all put back in afterAll.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  getAllowedSettingSources,
  getFlagSettingsPath,
  setAllowedSettingSources,
  setFlagSettingsPath,
} from 'src/platform/bootstrap/state.js'
import {
  drain,
  mountNotificationHook,
  type MountedNotificationHook,
} from 'src/platform/notifications/__testutils__/notificationHookHarness.js'
import { useSettingsErrors } from 'src/platform/notifications/useSettingsErrors.js'
import { settingsChangeDetector } from 'src/platform/settings/changeDetector.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import type { ValidationError } from 'src/platform/settings/validation.js'

const KEY = 'settings-errors'

const CLEAN = '{}'
const ONE_ISSUE = JSON.stringify({ cleanupPeriodDays: 'soon' })
const TWO_ISSUES = JSON.stringify({ cleanupPeriodDays: 'soon', respectGitignore: 'yes' })

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
const savedSources = getAllowedSettingSources()
const savedFlagPath = getFlagSettingsPath()
let dir = ''
let flagFile = ''

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'settings-errors-cover-')))
  flagFile = join(dir, 'flag-settings.json')
  process.env.CLAUDIN_CONFIG_DIR = join(dir, 'config')
  setAllowedSettingSources([])
  setFlagSettingsPath(flagFile)
  resetSettingsCache()
})

let ui: MountedNotificationHook<null, ValidationError[]> | null = null

afterEach(async () => {
  await ui?.cleanup()
  ui = null
})

afterAll(() => {
  setAllowedSettingSources(savedSources)
  setFlagSettingsPath(savedFlagPath)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  resetSettingsCache()
  rmSync(dir, { recursive: true, force: true })
})

function writeSettings(content: string): void {
  writeFileSync(flagFile, content)
}

async function mount(content: string): Promise<MountedNotificationHook<null, ValidationError[]>> {
  writeSettings(content)
  resetSettingsCache()
  ui = await mountNotificationHook(() => useSettingsErrors(), null)
  return ui
}

/** Rewrite the file and announce it the way the watcher does, then wait for the hook to re-read. */
async function change(view: MountedNotificationHook<null, ValidationError[]>, content: string, count: number): Promise<void> {
  writeSettings(content)
  settingsChangeDetector.notifyChange('flagSettings')
  await view.until(() => view.result().length === count, `${count} errors after the change`)
  await drain()
}

describe('useSettingsErrors — the notice', () => {
  test('clean settings: no notice, and no errors returned', async () => {
    const view = await mount(CLEAN)
    await drain()
    expect(view.result()).toEqual([])
    expect(view.shown()).toEqual([])
  })

  test('one issue: a singular notice, a high-priority warning for a minute', async () => {
    const view = await mount(ONE_ISSUE)
    expect(view.shown()).toEqual([
      {
        key: KEY,
        text: 'Found 1 settings issue · /doctor for details',
        color: 'warning',
        priority: 'high',
        timeoutMs: 60000,
      },
    ])
  })

  test('two issues: the count, plural', async () => {
    const view = await mount(TWO_ISSUES)
    expect(view.texts()).toEqual(['Found 2 settings issues · /doctor for details'])
  })
})

describe('useSettingsErrors — what it returns', () => {
  test('the merged errors, each naming the file and the setting', async () => {
    const view = await mount(TWO_ISSUES)
    const errors = view.result()
    expect(errors).toHaveLength(2)
    expect(errors.map(e => e.file)).toEqual([flagFile, flagFile])
    expect(errors.map(e => e.path).sort()).toEqual(['cleanupPeriodDays', 'respectGitignore'])
  })
})

describe('useSettingsErrors — a settings change', () => {
  test('fixing the file returns no errors and takes the notice down', async () => {
    const view = await mount(ONE_ISSUE)
    expect(view.texts()).toEqual(['Found 1 settings issue · /doctor for details'])
    await change(view, CLEAN, 0)
    expect(view.shown()).toEqual([])
  })

  test('breaking the file raises the notice', async () => {
    const view = await mount(CLEAN)
    await change(view, TWO_ISSUES, 2)
    expect(view.texts()).toEqual(['Found 2 settings issues · /doctor for details'])
  })

  test('taking the notice down leaves other notices alone', async () => {
    const view = await mount(ONE_ISSUE)
    const other = { key: 'cover-other-notice', text: 'still here', priority: 'low' as const }
    view.store.setState(prev => ({
      ...prev,
      notifications: { ...prev.notifications, queue: [...prev.notifications.queue, other] },
    }))
    await change(view, CLEAN, 0)
    expect(view.shown()).toEqual([other])
  })

  // A bug, pinned as it stands: while the notice is still on screen, a change
  // in the count does not reach it. The hook re-adds under the same key, and
  // the queue drops an add whose key is already showing, so the toast keeps
  // saying "2 issues" for the rest of its minute after one was fixed (and never
  // says the new count once it expires, since nothing re-adds it).
  test('a new count while the notice is up leaves the old text on screen', async () => {
    const view = await mount(TWO_ISSUES)
    await change(view, ONE_ISSUE, 1)
    expect(view.result()).toHaveLength(1)
    expect(view.texts()).toEqual(['Found 2 settings issues · /doctor for details'])
  })
})
