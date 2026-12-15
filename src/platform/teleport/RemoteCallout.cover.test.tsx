// Cover for RemoteCallout.tsx (the first-run Remote Control dialog /bridge
// shows), written ahead of its move to platform/teleport/. Pins the three gates
// of `shouldShowRemoteCallout` in order (already seen, bridge off, no claude.ai
// token), the dialog's text and its two choices, that mounting it marks the
// callout seen exactly once, and what Enter, ↓ Enter and Esc report.
//
// The bridge gate is `feature('BRIDGE_MODE')`, false under bun test, so the
// gates past it are reached through a spy on `isBridgeEnabled`; the token is a
// spy on `getClaudeAIOAuthTokens`. The global config is the in-memory test
// object `saveGlobalConfig` writes under NODE_ENV=test — `remoteDialogSeen` is
// put back after each test, since `resetGlobalConfigForTests` leaves a key the
// defaults lack.
//
// The dialog runs on a real Ink root (`mountHook`) so Select gets real keys.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import * as React from 'react'

import * as bridgeEnabled from 'src/platform/bridge/bridgeEnabled.js'
import {
  getGlobalConfig,
  onGlobalConfigChange,
  saveGlobalConfig,
} from 'src/platform/config/config.js'
import { RemoteCallout, shouldShowRemoteCallout } from 'src/platform/teleport/RemoteCallout.js'
import * as auth from 'src/providers/auth/auth.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'
import {
  createTestStreams,
  lastFrame,
  mountHook,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { createRoot } from 'src/terminal/ink.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'

const DOWN = '\x1B[B'
const ENTER = '\r'

const TOKENS: OAuthTokens = {
  accessToken: 'sk-ant-oat-test',
  refreshToken: null,
  expiresAt: null,
  scopes: [],
  subscriptionType: null,
  rateLimitTier: null,
}

const savedSeen = getGlobalConfig().remoteDialogSeen

function setSeen(seen: boolean | undefined): void {
  saveGlobalConfig(current => ({ ...current, remoteDialogSeen: seen }))
}

let bridgeSpy: ReturnType<typeof spyOn<typeof bridgeEnabled, 'isBridgeEnabled'>>
let tokensSpy: ReturnType<typeof spyOn<typeof auth, 'getClaudeAIOAuthTokens'>>

beforeEach(() => {
  setSeen(false)
  bridgeSpy = spyOn(bridgeEnabled, 'isBridgeEnabled').mockReturnValue(true)
  tokensSpy = spyOn(auth, 'getClaudeAIOAuthTokens').mockReturnValue(TOKENS)
})

afterEach(() => {
  bridgeSpy.mockRestore()
  tokensSpy.mockRestore()
  setSeen(savedSeen)
})

describe('shouldShowRemoteCallout', () => {
  test('shows when unseen, the bridge is on and a claude.ai token is held', () => {
    expect(shouldShowRemoteCallout()).toBe(true)
  })

  test('a callout already seen never shows again, and asks nothing else', () => {
    setSeen(true)
    expect(shouldShowRemoteCallout()).toBe(false)
    expect(bridgeSpy).not.toHaveBeenCalled()
    expect(tokensSpy).not.toHaveBeenCalled()
  })

  test('the bridge off hides it before the token is read', () => {
    bridgeSpy.mockReturnValue(false)
    expect(shouldShowRemoteCallout()).toBe(false)
    expect(tokensSpy).not.toHaveBeenCalled()
  })

  test('no token, or a token without an access token, hides it', () => {
    tokensSpy.mockReturnValue(null)
    expect(shouldShowRemoteCallout()).toBe(false)
    tokensSpy.mockReturnValue({ ...TOKENS, accessToken: '' })
    expect(shouldShowRemoteCallout()).toBe(false)
  })

  test('under bun test the real bridge gate is off', () => {
    bridgeSpy.mockRestore()
    expect(shouldShowRemoteCallout()).toBe(false)
    bridgeSpy = spyOn(bridgeEnabled, 'isBridgeEnabled').mockReturnValue(true)
  })
})

async function mount() {
  const done: string[] = []
  const mounted = await mountHook(
    <AppStateProvider>
      <KeybindingSetup>
        <RemoteCallout onDone={selection => done.push(selection)} />
      </KeybindingSetup>
    </AppStateProvider>,
    { columns: 120 },
  )
  const frame = () => lastFrame(mounted.streams.getOutput())
  await waitForCondition(() => frame().includes('Never mind'), {
    timeoutMs: 2000,
    label: 'the remote callout frame',
  })
  // The frame can land before the Select's input handler is live.
  await Bun.sleep(40)
  return {
    done,
    frame,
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

function flat(text: string): string {
  return text.replace(/\s+/g, ' ')
}

describe('RemoteCallout', () => {
  test('explains Remote Control and offers enable or never mind', async () => {
    const d = await mount()
    try {
      const text = flat(d.frame())
      expect(text).toContain('Remote Control')
      expect(text).toContain(
        'Remote Control lets you access this CLI session from the web (claude.ai/code) or the Claude app, so you can pick up where you left off on any device.',
      )
      expect(text).toContain(
        'You can disconnect remote access anytime by running /remote-control again.',
      )
      expect(text).toContain('Enable Remote Control for this session')
      expect(text).toContain('Opens a secure connection to claude.ai.')
      expect(text).toContain('Never mind')
      expect(text).toContain('You can always enable it later with /remote-control.')
      expect(text.indexOf('Enable Remote Control')).toBeLessThan(text.indexOf('Never mind'))
    } finally {
      await d.cleanup()
    }
  })

  test('mounting marks the callout seen', async () => {
    expect(getGlobalConfig().remoteDialogSeen).toBe(false)
    const d = await mount()
    try {
      expect(getGlobalConfig().remoteDialogSeen).toBe(true)
      expect(shouldShowRemoteCallout()).toBe(false)
    } finally {
      await d.cleanup()
    }
  })

  test('an already-seen callout is not written again', async () => {
    setSeen(true)
    let writes = 0
    const unsubscribe = onGlobalConfigChange(() => {
      writes++
    })
    try {
      const d = await mount()
      await d.cleanup()
      expect(writes).toBe(0)
    } finally {
      unsubscribe()
    }
    expect(getGlobalConfig().remoteDialogSeen).toBe(true)
  })

  test('Enter on the first row enables', async () => {
    const d = await mount()
    try {
      await d.press(ENTER)
      expect(d.done).toEqual(['enable'])
    } finally {
      await d.cleanup()
    }
  })

  test('↓ then Enter dismisses', async () => {
    const d = await mount()
    try {
      await d.press(DOWN)
      await d.press(ENTER)
      expect(d.done).toEqual(['dismiss'])
    } finally {
      await d.cleanup()
    }
  })

  test('Esc dismisses', async () => {
    const d = await mount()
    try {
      await d.pressEscape()
      expect(d.done).toEqual(['dismiss'])
    } finally {
      await d.cleanup()
    }
  })

  test('the latest onDone is the one called after a re-render', async () => {
    const first: string[] = []
    const second: string[] = []
    const tree = (onDone: (s: string) => void) => (
      <AppStateProvider>
        <KeybindingSetup>
          <RemoteCallout onDone={onDone} />
        </KeybindingSetup>
      </AppStateProvider>
    )
    // mountHook has no re-render, so this one drives the root itself.
    const streams = createTestStreams(120)
    const root = await createRoot({
      stdout: streams.stdout as unknown as NodeJS.WriteStream,
      stdin: streams.stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    })
    root.render(tree(s => first.push(s)))
    try {
      await waitForCondition(() => lastFrame(streams.getOutput()).includes('Never mind'), {
        timeoutMs: 2000,
        label: 'the remote callout frame',
      })
      root.render(tree(s => second.push(s)))
      await Bun.sleep(40)
      streams.stdin.write(ENTER)
      await Bun.sleep(40)
      expect(first).toEqual([])
      expect(second).toEqual(['enable'])
    } finally {
      root.unmount()
      streams.stdin.end()
      streams.stdout.end()
      await Bun.sleep(0)
    }
  })
})
