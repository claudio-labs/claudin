// Cover for useLspInitializationNotification.tsx, written ahead of the
// deletion of the remote-mode flag (getIsRemoteMode() reads a STATE field
// nothing ever sets), which removes the early return at the top of poll()
// and the `getIsRemoteMode() ||` half of the mount effect's guard; the
// `!shouldPoll` half stays, and is pinned here. Nothing here sets, mocks or
// asserts on remote mode; every test passes unchanged once those lines are
// gone.
//
// The suite pins the poll: it runs on mount and then every 5 s; a manager
// that failed to start is reported as source `lsp-manager` and stops the
// polling for good; a manager still pending or never started is skipped and
// polled again; once it is up, every server in the error state with a last
// error is reported, and no other. A report goes two ways: a generic-error in
// plugins.errors (for /doctor), unless one with the same source and message
// is already there, and an 8 s medium "LSP for <name> failed · /plugin for
// details" toast keyed by source, where a `plugin:<name>:<server>` source is
// shown as <name>. Each source+message is reported once per mount — a toast
// that has expired does not come back on the next tick. A poll that lands
// while the screen is scrolling does nothing.
//
// The LSP manager is the boundary: getInitializationStatus and
// getLspServerManager are spied on the module and restored after each test.
// The poll interval and the toast timeout are fired through the harness's
// timer recorder rather than waited out. The hook runs on a real Ink root
// inside a real AppStateProvider (__testutils__/notificationHookHarnessB.tsx).
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { getIsScrollDraining, markScrollActivity } from 'src/platform/bootstrap/state.js'
import type { LSPServerManager } from 'src/platform/lsp/LSPServerManager.js'
import * as lspManager from 'src/platform/lsp/manager.js'
import { useNotificationHookHarness } from 'src/platform/notifications/__testutils__/notificationHookHarnessB.js'
import { useLspInitializationNotification } from 'src/platform/notifications/useLspInitializationNotification.js'
import { waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { PluginError } from 'src/shared/types/plugin.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'

const harness = useNotificationHookHarness()

type Status = ReturnType<typeof lspManager.getInitializationStatus>
type FakeServer = { state: string; lastError?: Error }

let status: Status = { status: 'not-started' }
let servers = new Map<string, FakeServer>()
let statusSpy: ReturnType<typeof spyOn> | null = null
let managerSpy: ReturnType<typeof spyOn> | null = null

beforeEach(() => {
  status = { status: 'not-started' }
  servers = new Map()
  statusSpy = spyOn(lspManager, 'getInitializationStatus').mockImplementation(() => status)
  managerSpy = spyOn(lspManager, 'getLspServerManager').mockImplementation(
    () => ({ getAllServers: () => new Map(servers) }) as unknown as LSPServerManager,
  )
})

afterEach(() => {
  statusSpy?.mockRestore()
  managerSpy?.mockRestore()
  statusSpy = managerSpy = null
})

function mount(initialErrors?: PluginError[]) {
  const base = getDefaultAppState()
  const initialState: AppState | undefined = initialErrors
    ? { ...base, plugins: { ...base.plugins, errors: initialErrors } }
    : undefined
  return harness.mount(() => useLspInitializationNotification(), undefined, { initialState })
}

const POLL_MS = 5000

function pollInterval() {
  const armed = harness.timers.pending(POLL_MS).filter(t => t.kind === 'interval')
  expect(armed).toHaveLength(1)
  return armed[0]!
}

describe('useLspInitializationNotification — a manager that failed to start', () => {
  test('is reported once, to /doctor and as a toast, and polling stops', async () => {
    status = { status: 'failed', error: new Error('no LSP configs could be loaded') }
    const ui = await mount()

    await ui.until(
      f => f.includes('lsp-error-lsp-manager » LSP for lsp-manager failed · /plugin for details'),
      'the manager toast',
    )
    const toast = ui.get('lsp-error-lsp-manager')
    expect(toast?.priority).toBe('medium')
    expect(toast?.timeoutMs).toBe(8000)
    expect(ui.store.getState().plugins.errors).toEqual([
      { type: 'generic-error', source: 'lsp-manager', error: 'no LSP configs could be loaded' },
    ])

    // The interval armed on mount is gone once the failure is seen, and the
    // mount effect that re-runs on that change does not poll again.
    const armed = harness.timers.all().filter(t => t.kind === 'interval' && t.delay === POLL_MS)
    expect(armed).toHaveLength(1)
    await waitForCondition(() => armed[0]!.cleared, { label: 'the poll interval cleared', timeoutMs: 5000 })
    await ui.until(f => f.includes('1 notification(s)'), 'the settled frame')
    expect(harness.timers.pending(POLL_MS)).toEqual([])
    expect(statusSpy).toHaveBeenCalledTimes(1)
  })
})

describe('useLspInitializationNotification — polling', () => {
  test('not-started and pending are skipped and polled again; a server that broke is reported on a later tick', async () => {
    const ui = await mount()
    expect(statusSpy).toHaveBeenCalledTimes(1)
    expect(managerSpy).not.toHaveBeenCalled()
    const interval = pollInterval()

    status = { status: 'pending' }
    harness.timers.fire(interval)
    expect(statusSpy).toHaveBeenCalledTimes(2)
    expect(managerSpy).not.toHaveBeenCalled()
    expect(ui.keys()).toEqual([])

    status = { status: 'success' }
    servers.set('plugin:pyright:python', { state: 'error', lastError: new Error('spawn pyright ENOENT') })
    servers.set('gopls', { state: 'error', lastError: new Error('exit code 2') })
    servers.set('clangd', { state: 'error' })
    servers.set('tsserver', { state: 'running', lastError: new Error('crashed once, restarted') })
    harness.timers.fire(interval)

    await ui.until(
      f =>
        f.includes('lsp-error-plugin:pyright:python » LSP for pyright failed · /plugin for details') &&
        f.includes('lsp-error-gopls » LSP for gopls failed · /plugin for details'),
      'the two server toasts',
    )
    expect(ui.keys()).toEqual(['lsp-error-plugin:pyright:python', 'lsp-error-gopls'])
    expect(ui.store.getState().plugins.errors).toEqual([
      { type: 'generic-error', source: 'plugin:pyright:python', error: 'spawn pyright ENOENT' },
      { type: 'generic-error', source: 'gopls', error: 'exit code 2' },
    ])
    // A server error is not a manager failure: polling goes on.
    expect(pollInterval()).toBe(interval)
  })

  test('a manager that is up with no servers says nothing', async () => {
    status = { status: 'success' }
    const ui = await mount()
    expect(managerSpy).toHaveBeenCalledTimes(1)
    expect(ui.keys()).toEqual([])
    pollInterval()
  })

  test('an error is reported once per mount: after its toast expires the next tick does not bring it back', async () => {
    status = { status: 'success' }
    servers.set('gopls', { state: 'error', lastError: new Error('exit code 2') })
    const ui = await mount()
    await ui.until(f => f.includes('lsp-error-gopls » LSP for gopls failed'), 'the first toast')

    const expiry = harness.timers.pending(8000).filter(t => t.kind === 'timeout')
    expect(expiry).toHaveLength(1)
    harness.timers.fire(expiry[0]!)
    await ui.until(f => f.includes('no notifications'), 'the toast expired')

    harness.timers.fire(pollInterval())
    expect(statusSpy).toHaveBeenCalledTimes(2)
    expect(ui.keys()).toEqual([])
    expect(ui.store.getState().plugins.errors).toHaveLength(1)
  })

  test('an error /doctor already lists is not added again, but still toasts', async () => {
    status = { status: 'failed', error: new Error('boom') }
    const existing: PluginError[] = [
      { type: 'network-error', source: 'lsp-manager', url: 'https://example.invalid/lsp.json' },
      { type: 'generic-error', source: 'lsp-manager', error: 'boom' },
    ]
    const ui = await mount(existing)
    await ui.until(f => f.includes('lsp-error-lsp-manager » LSP for lsp-manager failed'), 'the toast')
    expect(ui.store.getState().plugins.errors).toEqual(existing)
  })

  test('a different message from the same source is a new error', async () => {
    status = { status: 'failed', error: new Error('boom again') }
    const existing: PluginError[] = [{ type: 'generic-error', source: 'lsp-manager', error: 'boom' }]
    const ui = await mount(existing)
    await ui.until(f => f.includes('lsp-error-lsp-manager »'), 'the toast')
    expect(ui.store.getState().plugins.errors).toEqual([
      ...existing,
      { type: 'generic-error', source: 'lsp-manager', error: 'boom again' },
    ])
  })
})

describe('useLspInitializationNotification — scrolling', () => {
  test('a poll that lands while the screen scrolls does nothing; the next one after it settles reports', async () => {
    status = { status: 'failed', error: new Error('no LSP configs could be loaded') }
    markScrollActivity()
    const keepScrolling = setInterval(markScrollActivity, 30)
    try {
      const ui = await mount()
      expect(getIsScrollDraining()).toBe(true)
      expect(statusSpy).not.toHaveBeenCalled()
      expect(ui.keys()).toEqual([])
      const interval = pollInterval()

      clearInterval(keepScrolling)
      await waitForCondition(() => !getIsScrollDraining(), { label: 'the scroll drain to end', timeoutMs: 5000 })
      harness.timers.fire(interval)
      expect(statusSpy).toHaveBeenCalledTimes(1)
      expect(ui.keys()).toEqual(['lsp-error-lsp-manager'])
    } finally {
      clearInterval(keepScrolling)
      await waitForCondition(() => !getIsScrollDraining(), { label: 'the scroll drain to end', timeoutMs: 5000 })
    }
  })
})
