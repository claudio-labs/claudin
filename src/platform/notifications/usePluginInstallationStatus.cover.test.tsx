// Cover for usePluginInstallationStatus.tsx, written ahead of the deletion of
// the remote-mode flag (getIsRemoteMode() reads a STATE field nothing ever
// sets), which removes the early return at the top of the effect. Nothing
// here sets, mocks or asserts on remote mode; every test passes unchanged
// once that block is gone.
//
// The suite pins what the hook makes of plugins.installationStatus in
// AppState: a failed marketplace and a failed plugin both count toward one
// "N plugin(s) failed to install" toast (key, wording, singular and plural,
// priority); pending, installing and installed entries count for nothing; a
// status that turns failed later is reported when it does; a state with no
// installationStatus at all is tolerated. It also pins one quirk of the
// toast it shares a key with: a count that grows while the first toast is
// still on screen is folded into that toast by the notification queue, so
// the number shown stays the old one.
//
// The hook runs on a real Ink root inside a real AppStateProvider seeded
// with the status under test (__testutils__/notificationHookHarnessB.tsx).
import { describe, expect, test } from 'bun:test'

import { useNotificationHookHarness } from 'src/platform/notifications/__testutils__/notificationHookHarnessB.js'
import { usePluginInstallationStatus } from 'src/platform/notifications/usePluginInstallationStatus.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'

const harness = useNotificationHookHarness()

type InstallationStatus = AppState['plugins']['installationStatus']
type Status = 'pending' | 'installing' | 'installed' | 'failed'

const market = (name: string, status: Status) => ({ name, status })
const plugin = (name: string, status: Status) => ({ id: `${name}@official`, name, status })

function stateWith(installationStatus: InstallationStatus | undefined): AppState {
  const base = getDefaultAppState()
  return { ...base, plugins: { ...base.plugins, installationStatus: installationStatus as InstallationStatus } }
}

function mount(installationStatus: InstallationStatus | undefined) {
  return harness.mount(() => usePluginInstallationStatus(), undefined, {
    initialState: stateWith(installationStatus),
  })
}

function setStatus(installationStatus: InstallationStatus) {
  return (prev: AppState): AppState => ({ ...prev, plugins: { ...prev.plugins, installationStatus } })
}

describe('usePluginInstallationStatus — nothing failed', () => {
  test('the default empty status says nothing', async () => {
    const ui = await harness.mount(() => usePluginInstallationStatus(), undefined)
    expect(ui.keys()).toEqual([])
    await ui.until(f => f.includes('no notifications'), 'the empty list')
  })

  test('pending, installing and installed entries say nothing', async () => {
    const ui = await mount({
      marketplaces: [market('official', 'installed'), market('team', 'installing')],
      plugins: [plugin('a', 'pending'), plugin('b', 'installing'), plugin('c', 'installed')],
    })
    expect(ui.keys()).toEqual([])
  })

  test('a state with no installation status at all says nothing', async () => {
    const ui = await mount(undefined)
    expect(ui.keys()).toEqual([])
  })
})

describe('usePluginInstallationStatus — failures', () => {
  test('one failed plugin', async () => {
    const ui = await mount({
      marketplaces: [market('official', 'installed')],
      plugins: [plugin('a', 'failed'), plugin('b', 'installed')],
    })
    await ui.until(
      f => f.includes('plugin-install-failed » 1 plugin failed to install · /plugin for details'),
      'the singular toast',
    )
    expect(ui.keys()).toEqual(['plugin-install-failed'])
    expect(ui.get('plugin-install-failed')?.priority).toBe('medium')
  })

  test('a failed marketplace alone counts as a plugin that failed to install', async () => {
    const ui = await mount({ marketplaces: [market('team', 'failed')], plugins: [] })
    await ui.until(f => f.includes('plugin-install-failed » 1 plugin failed to install'), 'the marketplace toast')
  })

  test('failed marketplaces and failed plugins add up', async () => {
    const ui = await mount({
      marketplaces: [market('team', 'failed'), market('official', 'installed')],
      plugins: [plugin('a', 'failed'), plugin('b', 'failed'), plugin('c', 'pending')],
    })
    await ui.until(
      f => f.includes('plugin-install-failed » 3 plugins failed to install · /plugin for details'),
      'the plural toast',
    )
    expect(ui.keys()).toEqual(['plugin-install-failed'])
  })
})

describe('usePluginInstallationStatus — over time', () => {
  test('an install that fails after mount is reported when it fails', async () => {
    const ui = await mount({ marketplaces: [], plugins: [plugin('a', 'installing')] })
    expect(ui.keys()).toEqual([])
    await ui.setState(setStatus({ marketplaces: [], plugins: [plugin('a', 'failed')] }))
    expect(ui.keys()).toEqual(['plugin-install-failed'])
    await ui.until(f => f.includes('1 plugin failed to install'), 'the late toast')
  })

  test('a count that grows while the first toast is up keeps the old number (the queue folds by key)', async () => {
    const ui = await mount({ marketplaces: [], plugins: [plugin('a', 'failed')] })
    await ui.until(f => f.includes('1 plugin failed to install'), 'the first toast')
    await ui.setState(setStatus({ marketplaces: [], plugins: [plugin('a', 'failed'), plugin('b', 'failed')] }))
    expect(ui.keys()).toEqual(['plugin-install-failed'])
    expect(ui.frame()).toContain('1 plugin failed to install')
    expect(ui.frame()).not.toContain('2 plugins failed to install')
  })
})
