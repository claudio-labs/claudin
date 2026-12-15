// Cover for useIDEStatusIndicator.tsx, written ahead of the deletion of the
// remote-mode flag (getIsRemoteMode() reads a STATE field nothing ever sets),
// which removes the early return at the top of each of the hook's four
// effects. Nothing here sets, mocks or asserts on remote mode; every test
// passes unchanged once those blocks are gone.
//
// The suite pins the four toasts and what decides each one, from the MCP
// client list (the client named `ide` gives the connection state and, for an
// IDE transport, the IDE's name) and the extension installation status:
// - the /ide hint: armed for 3 s only outside an IDE's own terminal, with no
//   IDE connection, no JetBrains info showing and fewer than five showings
//   counted in ideHintShownCount; on firing it runs IDE detection over every
//   lockfile (valid for this cwd or not), names the first IDE found, counts
//   itself once, and is shown at most once per mount; an IDE connection
//   cancels a pending hint (the effect's cleanup clears the timer) and removes
//   a shown one;
// - "<IDE> disconnected", for a named IDE that dropped, unless an install
//   error or the JetBrains info is showing; gone when it reconnects;
// - the JetBrains "IDE plugin not connected" info, and the "IDE extension
//   install failed" error, each shown only while no IDE is connected, the
//   install error never for a JetBrains IDE.
//
// IDE detection is real: the suite writes a lockfile into the temp config
// dir the harness points CLAUDIN_CONFIG_DIR at, and a spy wraps detectIDEs
// only to keep the promise it returns, so a test can wait for the hint's
// detection to finish. Whether this is an IDE's terminal is pinned by
// clearing ide.ts's memoized terminal checks around a neutral env.terminal
// (and FORCE_CODE_TERMINAL for the one test that wants an IDE terminal),
// all restored after each test. The 3 s timer is fired through the harness's
// timer recorder rather than waited out. The hook runs on a real Ink root
// inside a real AppStateProvider (__testutils__/notificationHookHarnessB.tsx).
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { MCPServerConnection } from 'src/mcp/types.js'
import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { envDynamic } from 'src/platform/envDynamic.js'
import * as ide from 'src/platform/ide/ide.js'
import type { IDEExtensionInstallationStatus, IdeType } from 'src/platform/ide/ide.js'
import type { IDESelection } from 'src/platform/ide/useIdeSelection.js'
import { useNotificationHookHarness } from 'src/platform/notifications/__testutils__/notificationHookHarnessB.js'
import { useIDEStatusIndicator } from 'src/platform/notifications/useIDEStatusIndicator.js'
import { env } from 'src/shared/env.js'

const harness = useNotificationHookHarness()

type Props = Parameters<typeof useIDEStatusIndicator>[0]

const HINT_MS = 3000

// ---------------------------------------------------------------------------
// Terminal, config and detection, put back after every test

const memoizedTerminalChecks = [ide.isSupportedTerminal, ide.isSupportedVSCodeTerminal, ide.isSupportedJetBrainsTerminal]

function clearTerminalMemo(): void {
  for (const check of memoizedTerminalChecks) {
    ;(check as unknown as { cache: { clear: () => void } }).cache.clear()
  }
}

const realDetectIDEs = ide.detectIDEs
let detections: Array<{ includeInvalid: boolean; result: ReturnType<typeof ide.detectIDEs> }> = []
let detectSpy: ReturnType<typeof spyOn> | null = null
let saved: {
  force: string | undefined
  terminal: string | null
  dynamicTerminal: string | null
  hintCount: number | undefined
}

function setHintCount(count: number | undefined): void {
  saveGlobalConfig(c => {
    const { ideHintShownCount: _drop, ...rest } = c
    return count === undefined ? rest : { ...rest, ideHintShownCount: count }
  })
}

beforeEach(() => {
  saved = {
    force: process.env.FORCE_CODE_TERMINAL,
    terminal: env.terminal,
    dynamicTerminal: envDynamic.terminal,
    hintCount: getGlobalConfig().ideHintShownCount,
  }
  delete process.env.FORCE_CODE_TERMINAL
  env.terminal = null
  envDynamic.terminal = null
  clearTerminalMemo()
  setHintCount(undefined)
  detections = []
  detectSpy = spyOn(ide, 'detectIDEs').mockImplementation(includeInvalid => {
    const result = realDetectIDEs(includeInvalid)
    detections.push({ includeInvalid, result })
    return result
  })
})

afterEach(() => {
  detectSpy?.mockRestore()
  detectSpy = null
  if (saved.force === undefined) delete process.env.FORCE_CODE_TERMINAL
  else process.env.FORCE_CODE_TERMINAL = saved.force
  env.terminal = saved.terminal
  envDynamic.terminal = saved.dynamicTerminal
  clearTerminalMemo()
  setHintCount(saved.hintCount)
  rmSync(join(harness.configDir(), 'ide'), { recursive: true, force: true })
})

/**
 * A lockfile for an IDE whose workspace is not this cwd: detection only
 * returns it when asked to include invalid ones, which the hint does.
 */
function writeLockfile(ideName: string): void {
  const dir = join(harness.configDir(), 'ide')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, '45678.lock'),
    JSON.stringify({ workspaceFolders: ['/no/such/workspace'], ideName, transport: 'ws' }),
  )
}

async function detectionsDone(): Promise<void> {
  await Promise.all(detections.map(d => d.result))
}

// ---------------------------------------------------------------------------
// Props

function ideClient(type: MCPServerConnection['type'], ideName: string | null): MCPServerConnection {
  const config =
    ideName === null
      ? { type: 'stdio', command: 'ide-bridge', args: [], scope: 'dynamic' }
      : { type: 'ws-ide', url: 'ws://127.0.0.1:45678', ideName, scope: 'dynamic' }
  return { name: 'ide', type, config } as unknown as MCPServerConnection
}

function install(ideType: IdeType, error: string | null = null): IDEExtensionInstallationStatus {
  return { installed: error === null, error, installedVersion: null, ideType }
}

function props(overrides: Partial<Props> = {}): Props {
  return { ideInstallationStatus: null, ideSelection: undefined, mcpClients: [], ...overrides }
}

function mount(p: Props) {
  return harness.mount((q: Props) => useIDEStatusIndicator(q), p)
}

function hintTimers() {
  return harness.timers.pending(HINT_MS).filter(t => t.kind === 'timeout')
}

// ---------------------------------------------------------------------------

describe('useIDEStatusIndicator — the /ide hint', () => {
  test('outside an IDE terminal with no IDE connected, it waits 3 s, names the IDE found and counts itself', async () => {
    writeLockfile('Fake IDE')
    setHintCount(2)
    const ui = await mount(props())

    const armed = hintTimers()
    expect(armed).toHaveLength(1)
    expect(ui.keys()).toEqual([])
    expect(detections).toEqual([])

    harness.timers.fire(armed[0]!)
    await detectionsDone()
    await ui.until(f => f.includes('ide-status-hint » /ide for Fake IDE'), 'the hint')
    expect(detections.map(d => d.includeInvalid)).toEqual([true])
    expect(ui.get('ide-status-hint')?.priority).toBe('low')
    expect(getGlobalConfig().ideHintShownCount).toBe(3)
  })

  test('detection that finds no IDE shows nothing and counts nothing', async () => {
    setHintCount(1)
    const ui = await mount(props())
    harness.timers.fire(hintTimers()[0]!)
    await detectionsDone()
    expect(detections).toHaveLength(1)
    expect(ui.keys()).toEqual([])
    expect(getGlobalConfig().ideHintShownCount).toBe(1)
  })

  test('it is shown at most once per mount: a second detection does not count again', async () => {
    writeLockfile('Fake IDE')
    setHintCount(0)
    const ui = await mount(props())
    const timer = hintTimers()[0]!
    harness.timers.fire(timer)
    await detectionsDone()
    harness.timers.fire(timer)
    await detectionsDone()
    expect(detections).toHaveLength(2)
    await ui.until(f => f.includes('ide-status-hint » /ide for Fake IDE'), 'the hint')
    expect(ui.keys()).toEqual(['ide-status-hint'])
    expect(getGlobalConfig().ideHintShownCount).toBe(1)
  })

  test('four showings still arm it; five do not', async () => {
    setHintCount(4)
    const four = await mount(props())
    expect(hintTimers()).toHaveLength(1)
    await four.cleanup()
    expect(hintTimers()).toEqual([])

    setHintCount(5)
    await mount(props())
    expect(hintTimers()).toEqual([])
  })

  test("inside an IDE's own terminal it is not armed", async () => {
    process.env.FORCE_CODE_TERMINAL = '1'
    clearTerminalMemo()
    const ui = await mount(props())
    expect(hintTimers()).toEqual([])
    expect(ui.keys()).toEqual([])
  })

  test('an IDE connection, in any state, cancels the pending hint', async () => {
    const ui = await mount(props())
    const armed = hintTimers()
    expect(armed).toHaveLength(1)
    await ui.update(props({ mcpClients: [ideClient('pending', 'Cursor')] }))
    expect(armed[0]!.cleared).toBe(true)
    expect(hintTimers()).toEqual([])
  })

  test('a connection removes a shown hint, and losing it again does not re-arm the hint', async () => {
    writeLockfile('Fake IDE')
    const ui = await mount(props())
    harness.timers.fire(hintTimers()[0]!)
    await detectionsDone()
    await ui.until(f => f.includes('ide-status-hint »'), 'the hint')

    await ui.update(props({ mcpClients: [ideClient('connected', 'Cursor')] }))
    expect(ui.keys()).toEqual([])
    await ui.update(props())
    expect(hintTimers()).toEqual([])
    expect(ui.keys()).toEqual([])
  })

  test('the JetBrains info takes its place', async () => {
    const ui = await mount(props({ ideInstallationStatus: install('intellij') }))
    expect(hintTimers()).toEqual([])
    expect(ui.keys()).toEqual(['ide-status-jetbrains-disconnected'])
  })
})

describe('useIDEStatusIndicator — a dropped IDE', () => {
  test('a named IDE that drops says so, in error colour, and the toast goes when it reconnects', async () => {
    const ui = await mount(props({ mcpClients: [ideClient('failed', 'Cursor')] }))
    await ui.until(f => f.includes('ide-status-disconnected » Cursor disconnected'), 'the disconnected toast')
    expect(ui.keys()).toEqual(['ide-status-disconnected'])
    const toast = ui.get('ide-status-disconnected')
    expect(toast && 'color' in toast ? toast.color : undefined).toBe('error')
    expect(toast?.priority).toBe('medium')

    await ui.update(props({ mcpClients: [ideClient('connected', 'Cursor')] }))
    expect(ui.keys()).toEqual([])
  })

  test('an IDE connection without a name, or one still pending, says nothing', async () => {
    const ui = await mount(props({ mcpClients: [ideClient('failed', null)] }))
    expect(ui.keys()).toEqual([])
    await ui.update(props({ mcpClients: [ideClient('pending', 'Cursor')] }))
    expect(ui.keys()).toEqual([])
  })

  test('an install error takes the place of the disconnected toast', async () => {
    const ui = await mount(
      props({ mcpClients: [ideClient('failed', 'Cursor')], ideInstallationStatus: install('cursor', 'vsix missing') }),
    )
    expect(ui.keys()).toEqual(['ide-status-install-error'])
  })

  test('so does the JetBrains info', async () => {
    const ui = await mount(
      props({ mcpClients: [ideClient('failed', 'IntelliJ IDEA')], ideInstallationStatus: install('intellij') }),
    )
    expect(ui.keys()).toEqual(['ide-status-jetbrains-disconnected'])
  })
})

describe('useIDEStatusIndicator — JetBrains info and install errors', () => {
  test('a JetBrains IDE with no plugin connection gets the info, uncoloured, until it connects', async () => {
    const ui = await mount(props({ ideInstallationStatus: install('pycharm') }))
    await ui.until(
      f => f.includes('ide-status-jetbrains-disconnected » IDE plugin not connected · /status for info'),
      'the JetBrains info',
    )
    const toast = ui.get('ide-status-jetbrains-disconnected')
    expect(toast && 'color' in toast ? toast.color : undefined).toBeUndefined()
    expect(toast?.priority).toBe('medium')

    await ui.update(props({ ideInstallationStatus: install('pycharm'), mcpClients: [ideClient('connected', 'PyCharm')] }))
    expect(ui.keys()).toEqual([])
  })

  test('a failed extension install says so, in error colour, until the IDE connects', async () => {
    const ui = await mount(props({ ideInstallationStatus: install('vscode', 'extension host refused') }))
    await ui.until(
      f => f.includes('ide-status-install-error » IDE extension install failed (see /status for info)'),
      'the install error',
    )
    const toast = ui.get('ide-status-install-error')
    expect(toast && 'color' in toast ? toast.color : undefined).toBe('error')
    expect(toast?.priority).toBe('medium')
    expect(hintTimers()).toHaveLength(1)

    const selection: IDESelection = { lineCount: 3, text: 'abc', filePath: '/repo/a.ts' }
    await ui.update(
      props({
        ideInstallationStatus: install('vscode', 'extension host refused'),
        mcpClients: [ideClient('connected', 'VS Code')],
        ideSelection: selection,
      }),
    )
    expect(ui.keys()).toEqual([])
  })

  test('a JetBrains IDE with an install error shows the JetBrains info, never the install error', async () => {
    const ui = await mount(props({ ideInstallationStatus: install('goland', 'plugin download failed') }))
    expect(ui.keys()).toEqual(['ide-status-jetbrains-disconnected'])
  })
})
