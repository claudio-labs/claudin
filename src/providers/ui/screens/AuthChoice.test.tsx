import { afterAll, describe, expect, mock, test } from 'bun:test'
import * as React from 'react'

import type { ProviderProfile } from 'src/platform/config/config.js'
import { lastFrame, mountHook } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { Screen } from 'src/providers/ui/ProviderManager.types.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'
import type { ProviderPreset } from 'src/providers/presets/providerProfiles.js'
import {
  AnthropicAuthChoiceScreen,
  AnthropicOAuthScreen,
  GoogleAuthChoiceScreen,
  KimiAuthChoiceScreen,
} from 'src/providers/ui/screens/AuthChoice.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'

const ENTER = '\r'
const DOWN = 'j'

// Snapshot the real as a PLAIN OBJECT before anything mocks it. A live
// `import *` namespace re-applies whatever stub is installed, so restoring
// from one would hand the next file this file's mock (testing.md).
const realConsoleOAuthFlow = {
  ...(await import('src/providers/ui/ConsoleOAuthFlow.js')),
}

function wrap(node: React.ReactNode): React.ReactNode {
  return (
    <AppStateProvider>
      <KeybindingSetup>{node}</KeybindingSetup>
    </AppStateProvider>
  )
}

/**
 * A real root rather than `renderToString`: these screens mount a `Select`,
 * which puts stdin in raw mode, and the process stdin under `bun test` does
 * not support it.
 */
async function mountScreen(node: React.ReactNode): Promise<{
  press: (keys: string) => Promise<void>
  pressEscape: () => Promise<void>
  frame: () => string
  cleanup: () => Promise<void>
}> {
  const mounted = await mountHook(wrap(node), { columns: 100 })
  await Bun.sleep(40)
  return {
    press: async (keys: string) => {
      mounted.streams.stdin.write(keys)
      await Bun.sleep(40)
    },
    pressEscape: async () => {
      mounted.streams.stdin.write('\x1B')
      await Bun.sleep(300)
    },
    frame: () => lastFrame(mounted.streams.getOutput()),
    cleanup: mounted.cleanup,
  }
}

function makeAnthropicChoiceDeps() {
  return { setScreen: mock((_screen: Screen) => {}) }
}

function makeKimiChoiceDeps() {
  return {
    setScreen: mock((_screen: Screen) => {}),
    startCreateFromPreset: mock((_preset: ProviderPreset) => {}),
  }
}

describe('AnthropicAuthChoiceScreen', () => {
  test('routes each row to its own screen', async () => {
    const targets: Screen[] = ['anthropic-oauth', 'form', 'select-preset']

    for (let row = 0; row < targets.length; row++) {
      const deps = makeAnthropicChoiceDeps()
      const ui = await mountScreen(<AnthropicAuthChoiceScreen {...deps} />)
      try {
        for (let i = 0; i < row; i++) await ui.press(DOWN)
        await ui.press(ENTER)
      } finally {
        await ui.cleanup()
      }

      expect(deps.setScreen.mock.calls).toEqual([[targets[row]]])
    }
  })

  test('the API key row goes straight to the form, never through the OAuth screen', async () => {
    const deps = makeAnthropicChoiceDeps()
    const ui = await mountScreen(<AnthropicAuthChoiceScreen {...deps} />)
    try {
      await ui.press(DOWN)
      await ui.press(ENTER)
    } finally {
      await ui.cleanup()
    }

    // Anthropic's key path has no preset step of its own — this is the only
    // thing that distinguishes it from Kimi's.
    expect(deps.setScreen.mock.calls).toEqual([['form']])
  })

  test('Esc backs out to the preset list', async () => {
    const deps = makeAnthropicChoiceDeps()
    const ui = await mountScreen(<AnthropicAuthChoiceScreen {...deps} />)
    try {
      await ui.pressEscape()
    } finally {
      await ui.cleanup()
    }

    expect(deps.setScreen.mock.calls).toEqual([['select-preset']])
  })
})

describe('KimiAuthChoiceScreen', () => {
  test('the OAuth row opens the device flow', async () => {
    const deps = makeKimiChoiceDeps()
    const ui = await mountScreen(<KimiAuthChoiceScreen {...deps} />)
    try {
      await ui.press(ENTER)
    } finally {
      await ui.cleanup()
    }

    expect(deps.setScreen.mock.calls).toEqual([['kimi-oauth']])
    expect(deps.startCreateFromPreset).not.toHaveBeenCalled()
  })

  test('the API key row creates the preset draft instead of switching screen', async () => {
    const deps = makeKimiChoiceDeps()
    const ui = await mountScreen(<KimiAuthChoiceScreen {...deps} />)
    try {
      await ui.press(DOWN)
      await ui.press(ENTER)
    } finally {
      await ui.cleanup()
    }

    // Unlike Anthropic, Kimi's key path seeds the draft from the preset, so
    // the form arrives pre-filled; setScreen is startCreateFromPreset's job.
    expect(deps.startCreateFromPreset.mock.calls).toEqual([['moonshotai']])
    expect(deps.setScreen).not.toHaveBeenCalled()
  })

  test('the back row returns to the preset list', async () => {
    const deps = makeKimiChoiceDeps()
    const ui = await mountScreen(<KimiAuthChoiceScreen {...deps} />)
    try {
      await ui.press(DOWN)
      await ui.press(DOWN)
      await ui.press(ENTER)
    } finally {
      await ui.cleanup()
    }

    expect(deps.setScreen.mock.calls).toEqual([['select-preset']])
    expect(deps.startCreateFromPreset).not.toHaveBeenCalled()
  })
})

describe('GoogleAuthChoiceScreen', () => {
  test('each row seeds its own preset, Claude on Vertex included; Antigravity opens its sign-in; back returns to the list', async () => {
    const rows: Array<ProviderPreset | { screen: Screen }> = [
      'gemini',
      'gemini-adc',
      { screen: 'antigravity-oauth' },
      'gemini-vertex',
      'vertex',
      { screen: 'select-preset' },
    ]

    for (let row = 0; row < rows.length; row++) {
      const deps = makeKimiChoiceDeps()
      const ui = await mountScreen(<GoogleAuthChoiceScreen {...deps} />)
      try {
        for (let i = 0; i < row; i++) await ui.press(DOWN)
        await ui.press(ENTER)
      } finally {
        await ui.cleanup()
      }

      const expected = rows[row]!
      if (typeof expected === 'string') {
        expect(deps.startCreateFromPreset.mock.calls).toEqual([[expected]])
        expect(deps.setScreen).not.toHaveBeenCalled()
      } else {
        expect(deps.setScreen.mock.calls).toEqual([[expected.screen]])
        expect(deps.startCreateFromPreset).not.toHaveBeenCalled()
      }
    }
  })

  test('shows every way in, in order', async () => {
    const ui = await mountScreen(<GoogleAuthChoiceScreen {...makeKimiChoiceDeps()} />)
    try {
      const frame = ui.frame()
      const order = [
        'Google — choose authentication',
        'Use API key',
        'Sign in with gcloud',
        'Sign in with Google (Antigravity)',
        'Vertex AI · Gemini',
        'Vertex AI · Claude',
        'Back',
      ].map(text => frame.indexOf(text))
      expect(order.every(index => index >= 0)).toBe(true)
      expect(order).toEqual([...order].sort((a, b) => a - b))
    } finally {
      await ui.cleanup()
    }
  })
})

describe('AnthropicOAuthScreen', () => {
  const saved: ProviderProfile = {
    id: 'prof-anthropic',
    name: 'Anthropic · work',
    provider: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: '',
  }

  // ConsoleOAuthFlow is reached through a render-time `require` that exists to
  // break an import cycle, so the stub has to be installed on the module.
  function mockFlow(run: (flow: { install: (tokens: OAuthTokens) => Promise<string>; onDone: () => void }) => void): void {
    mock.module('src/providers/ui/ConsoleOAuthFlow.js', () => ({
      ...realConsoleOAuthFlow,
      ConsoleOAuthFlow: (props: Parameters<typeof run>[0]) => {
        React.useEffect(() => run(props), [])
        return null
      },
    }))
  }

  afterAll(() => {
    mock.module('src/providers/ui/ConsoleOAuthFlow.js', () => ({
      ...realConsoleOAuthFlow,
    }))
  })

  test('hands the tokens over to be saved, and on Enter says in which profile they are', async () => {
    const tokens = { accessToken: 'a' } as OAuthTokens
    const installed: string[] = []
    mockFlow(({ install, onDone }) => {
      void install(tokens).then(id => {
        installed.push(id)
        onDone()
      })
    })
    const install = mock(async (_tokens: OAuthTokens) => saved)
    const onSignedIn = mock((_saved: ProviderProfile) => {})

    const ui = await mountScreen(<AnthropicOAuthScreen install={install} onSignedIn={onSignedIn} />)
    await ui.cleanup()

    expect(install.mock.calls).toEqual([[tokens]])
    expect(installed).toEqual([saved.id])
    expect(onSignedIn.mock.calls).toEqual([[saved]])
  })

  test('says nothing when nothing was saved', async () => {
    mockFlow(({ onDone }) => onDone())
    const onSignedIn = mock((_saved: ProviderProfile) => {})

    const ui = await mountScreen(<AnthropicOAuthScreen install={async () => saved} onSignedIn={onSignedIn} />)
    await ui.cleanup()

    expect(onSignedIn).not.toHaveBeenCalled()
  })
})
