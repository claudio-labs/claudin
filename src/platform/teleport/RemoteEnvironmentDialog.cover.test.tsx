// Cover for RemoteEnvironmentDialog.tsx (/remote-env), written ahead of its
// move to platform/teleport/. Pins the five things the dialog can show — the
// loading state, a fetch error, no environments, a single environment, and the
// picker over several — with the source suffix the picker's subtitle carries,
// and what each choice reports: the default written to local settings and the
// message naming it, or a bare onDone on cancel.
//
// `getEnvironmentSelectionInfo` (which reaches the network) and
// `updateSettingsForSource` (which would write the project's
// .claude/settings.local.json) are spies restored after each test; `logError`
// is spied so the fetch-error path is observed rather than logged.
//
// Not reached: the "Selected environment not found" arm of handleSelect. Its
// values come from the picker's own options, which are built from the same
// list, so no key press can produce an id the list lacks.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as React from 'react'
import stripAnsi from 'strip-ansi'

import type { SettingSource } from 'src/platform/settings/constants.js'
import * as settings from 'src/platform/settings/settings.js'
import { RemoteEnvironmentDialog } from 'src/platform/teleport/RemoteEnvironmentDialog.js'
import * as environmentSelection from 'src/platform/teleport/environmentSelection.js'
import type { EnvironmentResource } from 'src/platform/teleport/environments.js'
import {
  lastFrame,
  mountHook,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import * as log from 'src/shared/log.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'

const TITLE = 'Select Remote Environment'
const HINT = 'Configure environments at: https://claude.ai/code'
const DOWN = '\x1B[B'
const ENTER = '\r'

function env(id: string, name: string): EnvironmentResource {
  return {
    kind: 'anthropic_cloud',
    environment_id: id,
    name,
    created_at: '2026-12-01T00:00:00Z',
    state: 'active',
  }
}

const ALPHA = env('env_alpha', 'Alpha Cloud')
const BETA = env('env_beta', 'Beta Cloud')

type Info = Awaited<ReturnType<typeof environmentSelection.getEnvironmentSelectionInfo>>

function info(
  availableEnvironments: EnvironmentResource[],
  selectedEnvironment: EnvironmentResource | null,
  selectedEnvironmentSource: SettingSource | null = null,
): Info {
  return { availableEnvironments, selectedEnvironment, selectedEnvironmentSource }
}

let infoSpy: ReturnType<typeof spyOn<typeof environmentSelection, 'getEnvironmentSelectionInfo'>>
let saveSpy: ReturnType<typeof spyOn<typeof settings, 'updateSettingsForSource'>>
let logSpy: ReturnType<typeof spyOn<typeof log, 'logError'>>

beforeEach(() => {
  infoSpy = spyOn(environmentSelection, 'getEnvironmentSelectionInfo').mockResolvedValue(
    info([], null),
  )
  saveSpy = spyOn(settings, 'updateSettingsForSource').mockReturnValue({ error: null })
  logSpy = spyOn(log, 'logError').mockImplementation(() => {})
})

afterEach(() => {
  infoSpy.mockRestore()
  saveSpy.mockRestore()
  logSpy.mockRestore()
})

type Done = { message: string | undefined }

async function mount(waitText: string | null) {
  const done: Done[] = []
  const mounted = await mountHook(
    <AppStateProvider>
      <KeybindingSetup>
        <RemoteEnvironmentDialog onDone={message => done.push({ message })} />
      </KeybindingSetup>
    </AppStateProvider>,
    { columns: 120 },
  )
  const frame = () => lastFrame(mounted.streams.getOutput())
  const waitFor = (text: string) =>
    waitForCondition(() => frame().includes(text), {
      timeoutMs: 2000,
      label: `frame with "${text}"`,
    })
  if (waitText) {
    await waitFor(waitText)
    // The frame can land before the picker's input handler is live.
    await Bun.sleep(40)
  }
  return {
    done,
    frame,
    waitFor,
    press: async (keys: string) => {
      mounted.streams.stdin.write(keys)
      await Bun.sleep(40)
    },
    pressEscape: async () => {
      mounted.streams.stdin.write('\x1B')
      await Bun.sleep(300)
    },
    cleanup: mounted.cleanup,
  }
}

describe('RemoteEnvironmentDialog — before the list', () => {
  test('shows the loading state while the environments are fetched', async () => {
    let resolve!: (v: Info) => void
    infoSpy.mockImplementation(() => new Promise<Info>(r => (resolve = r)))
    const d = await mount('Loading environments…')
    try {
      expect(d.frame()).toContain(TITLE)
      expect(d.frame()).not.toContain(HINT)
      resolve(info([ALPHA], ALPHA))
      await d.waitFor('Using Alpha Cloud')
    } finally {
      await d.cleanup()
    }
  })

  test('Esc while loading cancels', async () => {
    let resolve!: (v: Info) => void
    infoSpy.mockImplementation(() => new Promise<Info>(r => (resolve = r)))
    const d = await mount('Loading environments…')
    try {
      await d.pressEscape()
      expect(d.done).toEqual([{ message: undefined }])
    } finally {
      await d.cleanup()
      resolve(info([], null))
    }
  })

  test('a fetch error is logged and shown', async () => {
    const boom = new Error('environments endpoint said 503')
    infoSpy.mockRejectedValue(boom)
    const d = await mount('Error: environments endpoint said 503')
    try {
      expect(d.frame()).toContain(TITLE)
      expect(d.frame()).not.toContain('Loading environments…')
      expect(logSpy).toHaveBeenCalledTimes(1)
      expect(logSpy.mock.calls[0]?.[0]).toBe(boom)
      expect(saveSpy).not.toHaveBeenCalled()
    } finally {
      await d.cleanup()
    }
  })

  test('a non-Error rejection is shown through toError', async () => {
    infoSpy.mockRejectedValue('plain string failure')
    const d = await mount('Error: plain string failure')
    try {
      expect(logSpy).toHaveBeenCalledTimes(1)
      expect(logSpy.mock.calls[0]?.[0]).toBeInstanceOf(Error)
    } finally {
      await d.cleanup()
    }
  })

  test('no environment says so and points at the setup page', async () => {
    const d = await mount('No remote environments available.')
    try {
      expect(d.frame()).toContain(TITLE)
      expect(d.frame()).toContain(HINT)
    } finally {
      await d.cleanup()
    }
  })

  test('a fetch that settles after unmount touches nothing', async () => {
    let resolve!: (v: Info) => void
    let reject!: (e: unknown) => void
    infoSpy.mockImplementation(
      () =>
        new Promise<Info>((res, rej) => {
          resolve = res
          reject = rej
        }),
    )
    const d = await mount('Loading environments…')
    await d.cleanup()
    resolve(info([ALPHA], ALPHA))
    await Bun.sleep(20)
    expect(d.done).toEqual([])

    const e = await mount('Loading environments…')
    await e.cleanup()
    reject(new Error('late failure'))
    await Bun.sleep(20)
    expect(logSpy).not.toHaveBeenCalled()
  })
})

describe('RemoteEnvironmentDialog — one environment', () => {
  test('names the one in use, with its id and the setup hint', async () => {
    infoSpy.mockResolvedValue(info([ALPHA], ALPHA, 'localSettings'))
    const d = await mount('Using Alpha Cloud')
    try {
      const text = d.frame()
      expect(text).toContain(TITLE)
      expect(text).toContain(HINT)
      expect(text).toContain('✔ Using Alpha Cloud (env_alpha)')
      expect(text).not.toContain('Currently using:')
    } finally {
      await d.cleanup()
    }
  })

  test('Enter closes without writing anything', async () => {
    infoSpy.mockResolvedValue(info([ALPHA], ALPHA))
    const d = await mount('Using Alpha Cloud')
    try {
      await d.press(ENTER)
      expect(d.done).toHaveLength(1)
      expect(d.done[0]?.message).toBeUndefined()
      expect(saveSpy).not.toHaveBeenCalled()
    } finally {
      await d.cleanup()
    }
  })

  test('Esc closes without writing anything', async () => {
    infoSpy.mockResolvedValue(info([ALPHA], ALPHA))
    const d = await mount('Using Alpha Cloud')
    try {
      await d.pressEscape()
      expect(d.done).toEqual([{ message: undefined }])
      expect(saveSpy).not.toHaveBeenCalled()
    } finally {
      await d.cleanup()
    }
  })
})

describe('RemoteEnvironmentDialog — several environments', () => {
  test('lists every environment and names the current one', async () => {
    infoSpy.mockResolvedValue(info([ALPHA, BETA], ALPHA, 'localSettings'))
    const d = await mount('Currently using:')
    try {
      const text = d.frame()
      expect(text).toContain(TITLE)
      expect(text).toContain('Currently using: Alpha Cloud')
      expect(text).not.toContain('(from ')
      expect(text).toContain(HINT)
      expect(text).toContain('Alpha Cloud (env_alpha)')
      expect(text).toContain('Beta Cloud (env_beta)')
      expect(text.indexOf('Alpha Cloud (env_alpha)')).toBeLessThan(
        text.indexOf('Beta Cloud (env_beta)'),
      )
      expect(text).toContain('Enter to select')
      expect(text).toContain('Esc to cancel')
    } finally {
      await d.cleanup()
    }
  })

  test('a default from another settings source is named in the subtitle', async () => {
    const cases: [SettingSource, string][] = [
      ['userSettings', '(from user settings)'],
      ['projectSettings', '(from project settings)'],
      ['policySettings', '(from managed settings)'],
    ]
    for (const [source, suffix] of cases) {
      infoSpy.mockResolvedValue(info([ALPHA, BETA], BETA, source))
      const d = await mount('Currently using:')
      try {
        expect(d.frame()).toContain(`Currently using: Beta Cloud ${suffix}`)
      } finally {
        await d.cleanup()
      }
    }
  })

  test('no source means no suffix', async () => {
    infoSpy.mockResolvedValue(info([ALPHA, BETA], BETA, null))
    const d = await mount('Currently using:')
    try {
      expect(d.frame()).toContain('Currently using: Beta Cloud')
      expect(d.frame()).not.toContain('(from ')
    } finally {
      await d.cleanup()
    }
  })

  test('picking another one writes it to local settings and names it', async () => {
    infoSpy.mockResolvedValue(info([ALPHA, BETA], ALPHA, 'localSettings'))
    const d = await mount('Currently using:')
    try {
      await d.press(DOWN)
      await d.press(ENTER)
      expect(saveSpy).toHaveBeenCalledTimes(1)
      expect(saveSpy.mock.calls[0]).toEqual([
        'localSettings',
        { remote: { defaultEnvironmentId: 'env_beta' } },
      ])
      expect(d.done).toHaveLength(1)
      expect(stripAnsi(d.done[0]?.message ?? '')).toBe(
        'Set default remote environment to Beta Cloud (env_beta)',
      )
      await d.waitFor('Updating…')
    } finally {
      await d.cleanup()
    }
  })

  test('the cursor opens on the current default, so Enter right away keeps it', async () => {
    infoSpy.mockResolvedValue(info([ALPHA, BETA], BETA, 'userSettings'))
    const d = await mount('Currently using:')
    try {
      expect(d.frame()).toContain('❯ 2. Beta Cloud (env_beta) ✔')
      expect(d.frame()).not.toContain('❯ 1. Alpha Cloud (env_alpha)')
      await d.press(ENTER)
      expect(saveSpy.mock.calls).toEqual([
        ['localSettings', { remote: { defaultEnvironmentId: 'env_beta' } }],
      ])
      expect(stripAnsi(d.done[0]?.message ?? '')).toBe(
        'Set default remote environment to Beta Cloud (env_beta)',
      )
    } finally {
      await d.cleanup()
    }
  })

  test("Esc goes through the picker's own cancel and reports a bare onDone", async () => {
    infoSpy.mockResolvedValue(info([ALPHA, BETA], ALPHA))
    const d = await mount('Currently using:')
    try {
      await d.pressEscape()
      expect(saveSpy).not.toHaveBeenCalled()
      expect(d.done).toEqual([{ message: undefined }])
    } finally {
      await d.cleanup()
    }
  })
})
