// Cover for DesktopHandoff.tsx (the /desktop handoff), written ahead of its move
// to platform/teleport/. Pins the state machine the component walks on mount —
// checking → (prompt-download | flushing → opening → success | error) — the
// text each state shows, what the y/n prompt and the "any key" dismiss report
// through onDone, and the download URL per platform.
//
// The component runs on a real Ink root (`mountHook`): `useInput` puts stdin in
// raw mode, which `renderToString` would do to the process stdin. Every
// side effect it reaches is a spy restored after each test: the Desktop
// install probe and deep link, the session flush, the browser launch, and
// `gracefulShutdown`, which the success path calls 500 ms after it reports and
// which would otherwise end the test process. Each test that reaches success
// waits that timer out before the spies come off.
//
// Nothing here is unreachable: the swallow on a rejected `openBrowser` is
// pinned by a launch that rejects.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as React from 'react'

import type { CommandResultDisplay } from 'src/commands/commands.js'
import { DesktopHandoff, getDownloadUrl } from 'src/platform/teleport/DesktopHandoff.js'
import * as desktopDeepLink from 'src/platform/ide/desktopDeepLink.js'
import {
  lastFrame,
  mountHook,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import * as flush from 'src/sessions/persistence/flush.js'
import * as browser from 'src/shared/browser.js'
import * as shutdown from 'src/shared/proc/gracefulShutdown.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'

const WIN_URL = 'https://claude.ai/api/desktop/win32/x64/exe/latest/redirect'
const MAC_URL = 'https://claude.ai/api/desktop/darwin/universal/dmg/latest/redirect'
const DOCS = 'https://clau.de/desktop'
const ENTER = '\r'

type Done = { result?: string; options?: { display?: CommandResultDisplay } }

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

let installSpy: ReturnType<typeof spyOn<typeof desktopDeepLink, 'getDesktopInstallStatus'>>
let openSpy: ReturnType<typeof spyOn<typeof desktopDeepLink, 'openCurrentSessionInDesktop'>>
let flushSpy: ReturnType<typeof spyOn<typeof flush, 'flushSessionStorage'>>
let browserSpy: ReturnType<typeof spyOn<typeof browser, 'openBrowser'>>
let shutdownSpy: ReturnType<typeof spyOn<typeof shutdown, 'gracefulShutdown'>>

beforeEach(() => {
  installSpy = spyOn(desktopDeepLink, 'getDesktopInstallStatus').mockResolvedValue({
    status: 'ready',
    version: '1.2.0',
  })
  openSpy = spyOn(desktopDeepLink, 'openCurrentSessionInDesktop').mockResolvedValue({
    success: true,
  })
  flushSpy = spyOn(flush, 'flushSessionStorage').mockResolvedValue(undefined)
  browserSpy = spyOn(browser, 'openBrowser').mockResolvedValue(true)
  shutdownSpy = spyOn(shutdown, 'gracefulShutdown').mockResolvedValue(undefined as never)
})

afterEach(() => {
  installSpy.mockRestore()
  openSpy.mockRestore()
  flushSpy.mockRestore()
  browserSpy.mockRestore()
  shutdownSpy.mockRestore()
})

async function mount() {
  const done: Done[] = []
  // The loading spinner reads app state, so the root carries the providers the REPL gives it.
  const mounted = await mountHook(
    <AppStateProvider>
      <KeybindingSetup>
        <DesktopHandoff onDone={(result, options) => done.push({ result, options })} />
      </KeybindingSetup>
    </AppStateProvider>,
    { columns: 120 },
  )
  const frame = () => lastFrame(mounted.streams.getOutput())
  return {
    done,
    frame,
    waitFor: (text: string) =>
      waitForCondition(() => frame().includes(text), {
        timeoutMs: 2000,
        label: `frame with "${text}"`,
      }),
    press: async (keys: string) => {
      mounted.streams.stdin.write(keys)
      await Bun.sleep(40)
    },
    cleanup: mounted.cleanup,
  }
}

describe('getDownloadUrl', () => {
  const realPlatform = process.platform
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  })

  test('Windows gets the exe installer', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    expect(getDownloadUrl()).toBe(WIN_URL)
  })

  test('every other platform gets the universal dmg', () => {
    for (const platform of ['darwin', 'linux']) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
      expect(getDownloadUrl()).toBe(MAC_URL)
    }
  })
})

describe('DesktopHandoff — ready install', () => {
  test('walks checking → saving → opening → success, then reports and shuts down', async () => {
    const status = deferred<desktopDeepLink.DesktopInstallStatus>()
    const flushed = deferred<void>()
    const opened = deferred<{ success: boolean; error?: string }>()
    installSpy.mockImplementation(() => status.promise)
    flushSpy.mockImplementation(() => flushed.promise)
    openSpy.mockImplementation(() => opened.promise)

    const d = await mount()
    try {
      await d.waitFor('Checking for Claude Desktop…')
      expect(flushSpy).not.toHaveBeenCalled()

      status.resolve({ status: 'ready', version: '1.2.0' })
      await d.waitFor('Saving session…')
      expect(flushSpy).toHaveBeenCalledTimes(1)
      expect(openSpy).not.toHaveBeenCalled()

      flushed.resolve()
      await d.waitFor('Opening Claude Desktop…')
      expect(openSpy).toHaveBeenCalledTimes(1)

      opened.resolve({ success: true })
      await d.waitFor('Opening in Claude Desktop…')
      // The report and the shutdown wait 500 ms, so the success frame is seen first.
      expect(d.done).toEqual([])
      expect(shutdownSpy).not.toHaveBeenCalled()

      await waitForCondition(() => shutdownSpy.mock.calls.length > 0, {
        timeoutMs: 2000,
        label: 'the delayed shutdown',
      })
      expect(d.done).toEqual([
        { result: 'Session transferred to Claude Desktop', options: { display: 'system' } },
      ])
      expect(shutdownSpy).toHaveBeenCalledWith(0, 'other')
    } finally {
      await d.cleanup()
    }
  })

  test('a key pressed while the handoff runs reports nothing', async () => {
    const status = deferred<desktopDeepLink.DesktopInstallStatus>()
    installSpy.mockImplementation(() => status.promise)
    const d = await mount()
    try {
      await d.waitFor('Checking for Claude Desktop…')
      await d.press('y')
      await d.press(ENTER)
      expect(d.done).toEqual([])
      expect(browserSpy).not.toHaveBeenCalled()
    } finally {
      status.resolve({ status: 'not-installed' })
      await d.cleanup()
    }
  })
})

describe('DesktopHandoff — download prompt', () => {
  test('not installed: asks to download, and y opens the download page', async () => {
    installSpy.mockResolvedValue({ status: 'not-installed' })
    const d = await mount()
    try {
      await d.waitFor('Download now? (y/n)')
      expect(d.frame()).toContain('Claude Desktop is not installed.')
      expect(flushSpy).not.toHaveBeenCalled()
      expect(openSpy).not.toHaveBeenCalled()

      await d.press('y')
      expect(browserSpy).toHaveBeenCalledTimes(1)
      expect(browserSpy.mock.calls[0]?.[0]).toBe(getDownloadUrl())
      expect(d.done).toEqual([
        {
          result: `Starting download. Re-run /desktop once you’ve installed the app.\nLearn more at ${DOCS}`,
          options: { display: 'system' },
        },
      ])
    } finally {
      await d.cleanup()
    }
  })

  test('an upper-case Y downloads too, and a failed browser launch is swallowed', async () => {
    installSpy.mockResolvedValue({ status: 'not-installed' })
    browserSpy.mockRejectedValue(new Error('no browser'))
    const d = await mount()
    try {
      await d.waitFor('Download now? (y/n)')
      await d.press('Y')
      expect(browserSpy).toHaveBeenCalledTimes(1)
      expect(d.done).toHaveLength(1)
      expect(d.done[0]?.result).toStartWith('Starting download.')
    } finally {
      await d.cleanup()
    }
  })

  test('too old: names the version it found and the one it needs, and n declines', async () => {
    installSpy.mockResolvedValue({ status: 'version-too-old', version: '1.0.5' })
    const d = await mount()
    try {
      await d.waitFor('Download now? (y/n)')
      expect(d.frame()).toContain(
        'Claude Desktop needs to be updated (found v1.0.5, need v1.1.2396+).',
      )
      expect(flushSpy).not.toHaveBeenCalled()

      await d.press('n')
      expect(browserSpy).not.toHaveBeenCalled()
      expect(d.done).toEqual([
        {
          result: `The desktop app is required for /desktop. Learn more at ${DOCS}`,
          options: { display: 'system' },
        },
      ])
    } finally {
      await d.cleanup()
    }
  })

  test('an upper-case N declines, and any other key is ignored', async () => {
    installSpy.mockResolvedValue({ status: 'not-installed' })
    const d = await mount()
    try {
      await d.waitFor('Download now? (y/n)')
      await d.press('x')
      await d.press(ENTER)
      expect(d.done).toEqual([])
      expect(d.frame()).toContain('Download now? (y/n)')

      await d.press('N')
      expect(browserSpy).not.toHaveBeenCalled()
      expect(d.done).toHaveLength(1)
      expect(d.done[0]?.result).toStartWith('The desktop app is required for /desktop.')
    } finally {
      await d.cleanup()
    }
  })
})

describe('DesktopHandoff — errors', () => {
  test('a failed deep link shows its error, and any key reports it', async () => {
    openSpy.mockResolvedValue({ success: false, error: 'Deep link refused' })
    const d = await mount()
    try {
      await d.waitFor('Error: Deep link refused')
      expect(d.frame()).toContain('Press any key to continue…')
      expect(flushSpy).toHaveBeenCalledTimes(1)
      expect(d.done).toEqual([])

      await d.press('q')
      expect(d.done).toEqual([{ result: 'Deep link refused', options: { display: 'system' } }])
      expect(shutdownSpy).not.toHaveBeenCalled()
    } finally {
      await d.cleanup()
    }
  })

  test('a failure without a message falls back to a generic one', async () => {
    openSpy.mockResolvedValue({ success: false })
    const d = await mount()
    try {
      await d.waitFor('Error: Failed to open Claude Desktop')
      await d.press(ENTER)
      expect(d.done).toEqual([
        { result: 'Failed to open Claude Desktop', options: { display: 'system' } },
      ])
    } finally {
      await d.cleanup()
    }
  })

  test('a throw anywhere in the handoff lands in the error state', async () => {
    installSpy.mockRejectedValue(new Error('probe exploded'))
    const d = await mount()
    try {
      await d.waitFor('Error: probe exploded')
      expect(flushSpy).not.toHaveBeenCalled()
      await d.press(' ')
      expect(d.done).toEqual([{ result: 'probe exploded', options: { display: 'system' } }])
    } finally {
      await d.cleanup()
    }
  })

  test('a throw from the session flush lands there too', async () => {
    flushSpy.mockRejectedValue(new Error('disk full'))
    const d = await mount()
    try {
      await d.waitFor('Error: disk full')
      expect(openSpy).not.toHaveBeenCalled()
    } finally {
      await d.cleanup()
    }
  })
})
