// Characterization suite for the OAuth setup screens in OAuthSetup.tsx.
//
// AntigravityOAuthSetup takes its flow's `deps` and is driven through them (its
// describe block, at the end). The other screens call their flow hooks without
// a `deps` argument, so the hooks run
// their real services. They are driven through the seams those services
// already expose, none of which is a module mock:
//
// - bare mode (`CLAUDIN_SIMPLE=1`) makes each hook fail before it starts
// - a `globalThis.fetch` double answers the xAI / Kimi device endpoints and
//   the Codex token exchange; any other URL throws, so a stray request fails
//   the test instead of reaching the network
// - `CODEX_OAUTH_CALLBACK_PORT=0` puts the Codex loopback listener on a free
//   port, and `BROWSER` points at a throwaway script, so no real browser opens
// - `_setSecureStorageForTesting` keeps Kimi's device id out of the real vault
//
// Every one of those is restored in afterEach; bare mode in particular must
// not leak, or the flows of the next file never render.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as React from 'react'

import type { AntigravityCredentialBlob } from 'src/providers/oauth/antigravityCredentials.js'
import type { AntigravityOAuthClient } from 'src/providers/oauth/antigravityOAuthShared.js'
import type { CodexCliLogin } from 'src/providers/oauth/codexCliAuth.js'
import type { AntigravityAccount } from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import {
  AntigravityOAuthSetup,
  CodexOAuthSetup,
  KimiOAuthSetup,
  XaiOAuthSetup,
  ZaiOAuthSetup,
} from 'src/providers/ui/OAuthSetup.js'
import type { AntigravityOAuthFlowDependencies } from 'src/providers/ui/useAntigravityOAuthFlow.js'
import type { ZaiOAuthFlowDependencies } from 'src/providers/ui/useZaiOAuthFlow.js'
import type { ZaiSession } from 'src/providers/oauth/zaiOAuth.js'
import {
  lastFrame,
  mountHook,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import {
  _setSecureStorageForTesting,
  type SecureStorage,
  type SecureStorageData,
} from 'src/platform/secureStorage/index.js'
import { KIMI_OAUTH_DEVICE_CODE_URL, KIMI_OAUTH_TOKEN_URL } from 'src/providers/oauth/kimiOAuthShared.js'
import { XAI_OAUTH_DEVICE_CODE_URL, XAI_OAUTH_TOKEN_URL } from 'src/providers/oauth/xaiOAuthShared.js'
import { CODEX_OAUTH_ISSUER } from 'src/providers/oauth/codexOAuthShared.js'
import { getDisplayPath } from 'src/shared/fs/file.js'
import { useRegisterKeybindingContext } from 'src/terminal/keybindings/KeybindingContext.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'

const ENTER = '\r'
const DOWN = 'j'
const ESC = '\x1B'

const ENV_KEYS = [
  'CLAUDIN_SIMPLE',
  'BROWSER',
  'CODEX_OAUTH_CALLBACK_PORT',
  'CLAUDIN_CODEX_MODELS_FETCH',
] as const
const savedEnv: Record<string, string | undefined> = {}
const originalFetch = globalThis.fetch
const originalPlatform = process.platform
let tempDirs: string[] = []

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  delete process.env.CLAUDIN_SIMPLE
  // A no-op browser by default: a test that does not expect the browser (or a
  // break-probe mutation that sends it there) must not open a real tab. The
  // tests that watch the launch install their own script.
  process.env.BROWSER = 'true'
  // The Codex success path ends in prefetchCodexAccountModels; keep it a no-op.
  process.env.CLAUDIN_CODEX_MODELS_FETCH = '0'
  _setSecureStorageForTesting(memoryStorage())
})

afterEach(() => {
  globalThis.fetch = originalFetch
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  _setSecureStorageForTesting(null)
  for (const dir of tempDirs) rmSync(dir, { force: true, recursive: true })
  tempDirs = []
})

function memoryStorage(): SecureStorage {
  let data: SecureStorageData | null = null
  return {
    name: 'memory',
    read: () => data,
    readAsync: async () => data,
    update: next => {
      data = next
      return { success: true }
    },
    delete: () => {
      data = null
      return true
    },
  }
}

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'claudin-oauthsetup-'))
  tempDirs.push(dir)
  return dir
}

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

type FetchCall = { url: string; signal?: AbortSignal | null }

/**
 * A fetch double that routes by URL. A route returns a Response or a promise
 * of one (a deferred holds the flow in its current state); an unrouted URL
 * throws, so nothing in these tests can reach the network.
 */
function installFetch(
  routes: Record<string, (call: FetchCall) => Response | Promise<Response>>,
): FetchCall[] {
  const calls: FetchCall[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const call = { url, signal: init?.signal }
    calls.push(call)
    const route = routes[url]
    if (!route) throw new Error(`unexpected fetch in OAuthSetup.test: ${url}`)
    return route(call)
  }) as typeof fetch
  return calls
}

/** Marks the Confirmation keybinding context active, as a hosting dialog would. */
function ConfirmationContext({ children }: { children: React.ReactNode }): React.ReactNode {
  useRegisterKeybindingContext('Confirmation')
  return children
}

/** Marks the Settings keybinding context active, as /provider does for its text steps. */
function SettingsContext({ children }: { children: React.ReactNode }): React.ReactNode {
  useRegisterKeybindingContext('Settings')
  return children
}

function wrap(
  node: React.ReactNode,
  options?: { confirmationContext?: boolean; settingsContext?: boolean },
): React.ReactNode {
  const inner = options?.settingsContext ? <SettingsContext>{node}</SettingsContext> : node
  return (
    <AppStateProvider>
      <KeybindingSetup>
        {options?.confirmationContext ? <ConfirmationContext>{inner}</ConfirmationContext> : inner}
      </KeybindingSetup>
    </AppStateProvider>
  )
}

async function mountScreen(
  node: React.ReactNode,
  options?: { confirmationContext?: boolean; settingsContext?: boolean },
): Promise<{
  press: (keys: string) => Promise<void>
  pressEscape: () => Promise<void>
  frame: () => string
  waitForFrame: (needle: string, label?: string) => Promise<string>
  cleanup: () => Promise<void>
}> {
  const mounted = await mountHook(wrap(node, options), { columns: 200 })
  await Bun.sleep(40)
  const frame = () => lastFrame(mounted.streams.getOutput())
  return {
    press: async (keys: string) => {
      mounted.streams.stdin.write(keys)
      await Bun.sleep(40)
    },
    pressEscape: async () => {
      mounted.streams.stdin.write(ESC)
      await Bun.sleep(300)
    },
    frame,
    waitForFrame: async (needle: string, label?: string) => {
      await waitForCondition(() => frame().includes(needle), {
        label: label ?? `frame containing ${JSON.stringify(needle)}`,
      })
      return frame()
    },
    cleanup: mounted.cleanup,
  }
}

/** Collapse whitespace so a wrapped row still reads as one string. */
function flat(text: string): string {
  return text.replace(/\s+/g, ' ')
}

const CLI_LOGIN: CodexCliLogin = {
  authPath: '/tmp/claudin-oauthsetup-codex/auth.json',
  accessToken: 'access-cli',
  refreshToken: 'refresh-cli',
  idToken: 'id-cli',
  accountId: 'acct_cli',
}

/**
 * A BROWSER command that records the URL it was handed and exits with `code`.
 * With `holdUntilReleased`, it waits (at most ~5s) for a release file first, so
 * the frame from before the launch settles can be observed.
 */
function makeBrowserScript(options: { code: number; holdUntilReleased?: boolean }): {
  urlFile: string
  release: () => void
} {
  const dir = makeTempDir()
  const urlFile = join(dir, 'url.txt')
  const releaseFile = join(dir, 'release')
  const script = join(dir, 'browser.sh')
  const hold = options.holdUntilReleased
    ? `i=0; while [ ! -f '${releaseFile}' ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done\n`
    : ''
  writeFileSync(
    script,
    `#!/bin/sh\nprintf '%s' "$1" > '${urlFile}'\n${hold}exit ${options.code}\n`,
    'utf8',
  )
  chmodSync(script, 0o755)
  process.env.BROWSER = script
  return { urlFile, release: () => writeFileSync(releaseFile, '', 'utf8') }
}

describe('CodexOAuthSetup with a Codex CLI login', () => {
  test('offers the CLI login before the browser, naming the auth file', async () => {
    const calls = installFetch({})
    const onBack = mock(() => {})
    const onConfigured = mock(async () => {})
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={onBack} onConfigured={onConfigured} readCliLogin={() => CLI_LOGIN} />,
    )
    try {
      const frame = flat(await ui.waitForFrame('Found a Codex CLI login'))
      expect(frame).toContain('Codex OAuth')
      expect(frame).toContain(`Found a Codex CLI login in ${getDisplayPath(CLI_LOGIN.authPath)}.`)
      expect(frame).toContain('Use Codex CLI login')
      expect(frame).toContain('Sign in with browser')
      expect(frame).toContain('Press Esc to cancel and go back.')
      // The browser flow has not started: no listener, no browser, no fetch.
      expect(frame).not.toContain('Starting local callback')
      expect(calls).toEqual([])
    } finally {
      await ui.cleanup()
    }
    expect(onConfigured).not.toHaveBeenCalled()
    expect(onBack).not.toHaveBeenCalled()
  })

  test('linking hands the CLI tokens and auth path to onConfigured, with a no-op persist', async () => {
    installFetch({})
    const onConfigured = mock(
      async (_tokens: unknown, _persist: (options?: { profileId?: string }) => void) => {},
    )
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={() => {}} onConfigured={onConfigured} readCliLogin={() => CLI_LOGIN} />,
    )
    try {
      await ui.waitForFrame('Use Codex CLI login')
      await ui.press(ENTER)
      await waitForCondition(() => onConfigured.mock.calls.length > 0, { label: 'onConfigured' })
    } finally {
      await ui.cleanup()
    }

    expect(onConfigured).toHaveBeenCalledTimes(1)
    const [tokens, persist] = onConfigured.mock.calls[0]!
    // Exactly these keys: no apiKey, and the authPath that marks a linked login.
    expect(tokens).toEqual({
      accessToken: 'access-cli',
      refreshToken: 'refresh-cli',
      accountId: 'acct_cli',
      idToken: 'id-cli',
      authPath: CLI_LOGIN.authPath,
    })
    expect(typeof persist).toBe('function')
    expect(persist({ profileId: 'whatever' })).toBeUndefined()
  })

  test('reads the CLI login once, on mount', async () => {
    const readCliLogin = mock(() => CLI_LOGIN)
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={() => {}} onConfigured={async () => {}} readCliLogin={readCliLogin} />,
    )
    try {
      await ui.waitForFrame('Found a Codex CLI login')
      await ui.press(DOWN)
      await ui.press(DOWN)
    } finally {
      await ui.cleanup()
    }
    expect(readCliLogin).toHaveBeenCalledTimes(1)
  })

  test('a rejected link shows the failure screen with the error message, and Enter goes back', async () => {
    const onBack = mock(() => {})
    const onConfigured = mock(async () => {
      throw new Error('profile could not be saved')
    })
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={onBack} onConfigured={onConfigured} readCliLogin={() => CLI_LOGIN} />,
    )
    try {
      await ui.waitForFrame('Use Codex CLI login')
      await ui.press(ENTER)
      const frame = flat(await ui.waitForFrame('Codex OAuth failed'))
      expect(frame).toContain('profile could not be saved')
      expect(frame).toContain('Press Enter or Esc to go back.')
      expect(frame).toContain('Back')
      expect(frame).not.toContain('Found a Codex CLI login')
      expect(onBack).not.toHaveBeenCalled()

      await ui.press(ENTER)
      await waitForCondition(() => onBack.mock.calls.length > 0, { label: 'onBack' })
    } finally {
      await ui.cleanup()
    }
    expect(onBack).toHaveBeenCalledTimes(1)
  })

  test('a non-Error rejection is shown through String()', async () => {
    const onConfigured = mock(() => Promise.reject('plain string failure'))
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={() => {}} onConfigured={onConfigured} readCliLogin={() => CLI_LOGIN} />,
    )
    try {
      await ui.waitForFrame('Use Codex CLI login')
      await ui.press(ENTER)
      const frame = flat(await ui.waitForFrame('Codex OAuth failed'))
      expect(frame).toContain('plain string failure')
    } finally {
      await ui.cleanup()
    }
  })

  test('a synchronous throw from onConfigured escapes Promise.resolve and never reaches the failure screen', async () => {
    // Pinned as found: onConfigured runs before Promise.resolve wraps it, so a
    // non-async handler that throws bypasses the .catch at OAuthSetup.tsx:130.
    const onConfigured = mock(() => {
      throw new Error('sync failure')
    })
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={() => {}} onConfigured={onConfigured} readCliLogin={() => CLI_LOGIN} />,
    )
    try {
      await ui.waitForFrame('Use Codex CLI login')
      await ui.press(ENTER)
      await waitForCondition(() => onConfigured.mock.calls.length > 0, { label: 'onConfigured' })
      await Bun.sleep(80)
      expect(ui.frame()).not.toContain('Codex OAuth failed')
      expect(ui.frame()).not.toContain('sync failure')
    } finally {
      await ui.cleanup()
    }
  })

  test('Esc on the chooser calls onBack once, through the Select', async () => {
    const onBack = mock(() => {})
    const onConfigured = mock(async () => {})
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={onBack} onConfigured={onConfigured} readCliLogin={() => CLI_LOGIN} />,
    )
    try {
      await ui.waitForFrame('Use Codex CLI login')
      await ui.pressEscape()
    } finally {
      await ui.cleanup()
    }
    expect(onBack).toHaveBeenCalledTimes(1)
    expect(onConfigured).not.toHaveBeenCalled()
  })

  test('choosing the browser switches to the browser flow without calling onConfigured', async () => {
    process.env.CLAUDIN_SIMPLE = '1'
    const onConfigured = mock(async () => {})
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={() => {}} onConfigured={onConfigured} readCliLogin={() => CLI_LOGIN} />,
    )
    try {
      await ui.waitForFrame('Use Codex CLI login')
      await ui.press(DOWN)
      await ui.press(ENTER)
      // Bare mode stops the browser flow at its first step, which proves the
      // screen moved on to it.
      const frame = flat(await ui.waitForFrame('Codex OAuth failed'))
      expect(frame).toContain('Codex OAuth is unavailable in --bare')
      expect(frame).not.toContain('Found a Codex CLI login')
    } finally {
      await ui.cleanup()
    }
    expect(onConfigured).not.toHaveBeenCalled()
  })
})

describe('CodexOAuthSetup browser flow', () => {
  test('without a CLI login it goes straight to the browser flow', async () => {
    process.env.CLAUDIN_SIMPLE = '1'
    const readCliLogin = mock(() => undefined)
    const onBack = mock(() => {})
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={onBack} onConfigured={async () => {}} readCliLogin={readCliLogin} />,
    )
    try {
      const frame = flat(await ui.waitForFrame('Codex OAuth failed'))
      expect(frame).toContain('Codex OAuth is unavailable in --bare because secure storage is disabled.')
      expect(frame).not.toContain('Found a Codex CLI login')
      expect(frame).not.toContain('Use Codex CLI login')

      await ui.press(ENTER)
      await waitForCondition(() => onBack.mock.calls.length > 0, { label: 'onBack' })
    } finally {
      await ui.cleanup()
    }
    expect(readCliLogin).toHaveBeenCalledTimes(1)
  })

  test('shows the opening state, then the URL once the browser reports it opened, then forwards the tokens', async () => {
    process.env.CODEX_OAUTH_CALLBACK_PORT = '0'
    const browser = makeBrowserScript({ code: 0, holdUntilReleased: true })
    const fetchCalls = installFetch({
      [`${CODEX_OAUTH_ISSUER}/oauth/token`]: () =>
        json({ access_token: 'codex-access', refresh_token: 'codex-refresh' }),
    })
    const onConfigured = mock(
      async (_tokens: unknown, _persist: (options?: { profileId?: string }) => void) => {},
    )
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={() => {}} onConfigured={onConfigured} readCliLogin={() => undefined} />,
    )
    try {
      let frame = flat(await ui.waitForFrame('Opening your browser...'))
      expect(frame).toContain('Sign in with your ChatGPT account in the browser.')
      expect(frame).toContain('Press Esc to cancel and go back.')
      expect(frame).not.toContain('Browser opened')

      browser.release()
      frame = flat(await ui.waitForFrame('Browser opened'))
      expect(frame).toContain('Finish the ChatGPT sign-in there')
      expect(frame).not.toContain('Browser did not open automatically')
      expect(frame).not.toContain('Opening your browser...')

      const authUrl = new URL(readFileSync(browser.urlFile, 'utf8'))
      expect(`${authUrl.origin}${authUrl.pathname}`).toBe(`${CODEX_OAUTH_ISSUER}/oauth/authorize`)
      expect(frame.replace(/ /g, '')).toContain(authUrl.toString())
      const redirect = new URL(authUrl.searchParams.get('redirect_uri')!)
      const state = authUrl.searchParams.get('state')!

      const callback = await originalFetch(
        `http://127.0.0.1:${redirect.port}${redirect.pathname}?code=auth-code&state=${encodeURIComponent(state)}`,
      )
      expect(callback.status).toBe(200)
      await waitForCondition(() => onConfigured.mock.calls.length > 0, { label: 'onConfigured' })
    } finally {
      browser.release()
      await ui.cleanup()
    }

    expect(fetchCalls.map(call => call.url)).toEqual([`${CODEX_OAUTH_ISSUER}/oauth/token`])
    const [tokens, persist] = onConfigured.mock.calls[0]!
    expect(tokens).toMatchObject({ accessToken: 'codex-access', refreshToken: 'codex-refresh' })
    expect((tokens as { authPath?: string }).authPath).toBeUndefined()
    expect(typeof persist).toBe('function')
  })

  test('a downstream rejection after the browser login lands on the failure screen', async () => {
    process.env.CODEX_OAUTH_CALLBACK_PORT = '0'
    const browser = makeBrowserScript({ code: 0 })
    installFetch({
      [`${CODEX_OAUTH_ISSUER}/oauth/token`]: () =>
        json({ access_token: 'codex-access', refresh_token: 'codex-refresh' }),
    })
    const onConfigured = mock(async () => {
      throw new Error('switching to the new login failed')
    })
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={() => {}} onConfigured={onConfigured} readCliLogin={() => undefined} />,
    )
    try {
      await ui.waitForFrame('Browser opened')
      await waitForCondition(() => existsSync(browser.urlFile), { label: 'browser url' })
      const authUrl = new URL(readFileSync(browser.urlFile, 'utf8'))
      const redirect = new URL(authUrl.searchParams.get('redirect_uri')!)
      const state = authUrl.searchParams.get('state')!
      await originalFetch(
        `http://127.0.0.1:${redirect.port}${redirect.pathname}?code=auth-code&state=${encodeURIComponent(state)}`,
      )
      const frame = flat(await ui.waitForFrame('Codex OAuth failed'))
      expect(frame).toContain('switching to the new login failed')
    } finally {
      await ui.cleanup()
    }
    expect(onConfigured).toHaveBeenCalledTimes(1)
  })

  test('when the browser does not open, it says so and prints the URL to visit', async () => {
    process.env.CODEX_OAUTH_CALLBACK_PORT = '0'
    // On darwin openBrowser runs $BROWSER alone and reports its exit code; the
    // Linux chain would fall through to whatever real browser the machine has.
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    const browser = makeBrowserScript({ code: 1 })
    installFetch({})
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={() => {}} onConfigured={async () => {}} readCliLogin={() => undefined} />,
    )
    try {
      const frame = flat(await ui.waitForFrame('Browser did not open automatically'))
      expect(frame).toContain('Browser did not open automatically. Visit this URL to continue:')
      expect(frame).not.toContain('Browser opened.')
      await waitForCondition(() => existsSync(browser.urlFile), { label: 'browser url' })
      const authUrl = readFileSync(browser.urlFile, 'utf8')
      expect(frame.replace(/ /g, '')).toContain(authUrl)
    } finally {
      await ui.cleanup()
    }
  })

  // Pinned as found: the screen's own `useKeybinding('confirm:no', onBack)`
  // (OAuthSetup.tsx:83) uses the default Global context, where Esc is not
  // bound, so on its own the "Press Esc to cancel" hint does nothing here.
  test('Esc during the browser flow does nothing unless a host makes Confirmation active', async () => {
    process.env.CODEX_OAUTH_CALLBACK_PORT = '0'
    makeBrowserScript({ code: 0 })
    installFetch({})
    const onBack = mock(() => {})
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={onBack} onConfigured={async () => {}} readCliLogin={() => undefined} />,
    )
    try {
      await ui.waitForFrame('Browser opened')
      await ui.pressEscape()
      expect(ui.frame()).toContain('Browser opened')
    } finally {
      await ui.cleanup()
    }
    expect(onBack).not.toHaveBeenCalled()
  })

  test('Esc during the browser flow calls onBack when Confirmation is active', async () => {
    process.env.CODEX_OAUTH_CALLBACK_PORT = '0'
    makeBrowserScript({ code: 0 })
    installFetch({})
    const onBack = mock(() => {})
    const ui = await mountScreen(
      <CodexOAuthSetup onBack={onBack} onConfigured={async () => {}} readCliLogin={() => undefined} />,
      { confirmationContext: true },
    )
    try {
      await ui.waitForFrame('Browser opened')
      await ui.pressEscape()
    } finally {
      await ui.cleanup()
    }
    expect(onBack).toHaveBeenCalledTimes(1)
  })
})

type DeviceFlowCase = {
  name: string
  Component: typeof XaiOAuthSetup | typeof KimiOAuthSetup
  deviceUrl: string
  tokenUrl: string
  title: string
  startingText: string
  failedTitle: string
  bareMessage: string
  deniedMessage: string
  backDescription: string
  expectedTokens: Record<string, unknown>
  tokenResponse: Record<string, unknown>
}

const DEVICE_FLOW_CASES: DeviceFlowCase[] = [
  {
    name: 'XaiOAuthSetup',
    Component: XaiOAuthSetup,
    deviceUrl: XAI_OAUTH_DEVICE_CODE_URL,
    tokenUrl: XAI_OAUTH_TOKEN_URL,
    title: 'xAI / Grok OAuth',
    startingText: 'Requesting a device code from xAI...',
    failedTitle: 'xAI OAuth failed',
    bareMessage: 'xAI OAuth is unavailable in --bare because secure storage is disabled.',
    deniedMessage: 'xAI device authorization was denied.',
    backDescription: 'Return to provider presets',
    tokenResponse: {
      access_token: 'xai-access',
      refresh_token: 'xai-refresh',
      id_token: 'xai-id',
      expires_in: 3600,
    },
    expectedTokens: {
      accessToken: 'xai-access',
      refreshToken: 'xai-refresh',
      idToken: 'xai-id',
    },
  },
  {
    name: 'KimiOAuthSetup',
    Component: KimiOAuthSetup,
    deviceUrl: KIMI_OAUTH_DEVICE_CODE_URL,
    tokenUrl: KIMI_OAUTH_TOKEN_URL,
    title: 'Moonshot AI · Kimi Code',
    startingText: 'Requesting a device code from Kimi...',
    failedTitle: 'Kimi Code OAuth failed',
    bareMessage: 'Kimi Code OAuth is unavailable in --bare because secure storage is disabled.',
    deniedMessage: 'Kimi device authorization was denied.',
    backDescription: 'Return to Moonshot AI authentication choices',
    tokenResponse: {
      access_token: 'kimi-access',
      refresh_token: 'kimi-refresh',
      expires_in: 900,
    },
    expectedTokens: {
      accessToken: 'kimi-access',
      refreshToken: 'kimi-refresh',
    },
  },
]

const DEVICE = {
  device_code: 'device-abc',
  user_code: 'WXYZ-1234',
  verification_uri: 'https://example.test/device',
  verification_uri_complete: 'https://example.test/device?user_code=WXYZ-1234',
  expires_in: 600,
  interval: 5,
}

for (const c of DEVICE_FLOW_CASES) {
  describe(c.name, () => {
    beforeEach(() => {
      // Kimi opens the prefilled URL on its own; `true` reports success on
      // Linux without launching anything, so the real browser stays shut.
      process.env.BROWSER = 'true'
    })

    test('bare mode shows the failure screen, and Enter goes back', async () => {
      process.env.CLAUDIN_SIMPLE = '1'
      const calls = installFetch({})
      const onBack = mock(() => {})
      const ui = await mountScreen(<c.Component onBack={onBack} onConfigured={async () => {}} />)
      try {
        const frame = flat(await ui.waitForFrame(c.failedTitle))
        expect(frame).toContain(c.bareMessage)
        expect(frame).toContain('Press Enter or Esc to go back.')
        expect(frame).toContain('Back')
        expect(frame).toContain(c.backDescription)
        expect(frame).not.toContain(c.title)

        await ui.press(ENTER)
        await waitForCondition(() => onBack.mock.calls.length > 0, { label: 'onBack' })
      } finally {
        await ui.cleanup()
      }
      expect(onBack).toHaveBeenCalledTimes(1)
      expect(calls).toEqual([])
    })

    test('shows the starting state, then the URL, the code and the prefilled URL', async () => {
      const device = deferred<Response>()
      const token = deferred<Response>()
      installFetch({
        [c.deviceUrl]: () => device.promise,
        [c.tokenUrl]: () => token.promise,
      })
      const onConfigured = mock(async () => {})
      const ui = await mountScreen(<c.Component onBack={() => {}} onConfigured={onConfigured} />)
      try {
        let frame = flat(await ui.waitForFrame(c.startingText))
        expect(frame).toContain(c.title)
        expect(frame).toContain('Press Esc to cancel and go back.')
        expect(frame).not.toContain('Enter code')

        device.resolve(json(DEVICE))
        frame = flat(await ui.waitForFrame('Enter code'))
        expect(frame).toContain(`Open this URL on any device: ${DEVICE.verification_uri}`)
        expect(frame).toContain(`Enter code ${DEVICE.user_code}`)
        expect(frame).toContain(`Or open this prefilled URL: ${DEVICE.verification_uri_complete}`)
        expect(frame).toContain('Waiting for you to authorize in the browser...')
        expect(frame).toContain('Press Esc to cancel and go back.')
        expect(frame).not.toContain(c.startingText)
      } finally {
        await ui.cleanup()
      }
      expect(onConfigured).not.toHaveBeenCalled()
    })

    test('hides the prefilled URL when the server sends none', async () => {
      const token = deferred<Response>()
      const { verification_uri_complete: _omit, ...withoutComplete } = DEVICE
      installFetch({
        [c.deviceUrl]: () => json(withoutComplete),
        [c.tokenUrl]: () => token.promise,
      })
      const ui = await mountScreen(<c.Component onBack={() => {}} onConfigured={async () => {}} />)
      try {
        const frame = flat(await ui.waitForFrame('Enter code'))
        expect(frame).toContain(`Enter code ${DEVICE.user_code}`)
        expect(frame).not.toContain('Or open this prefilled URL')
      } finally {
        await ui.cleanup()
      }
    })

    test('hides the prefilled URL when it equals the plain one', async () => {
      const token = deferred<Response>()
      installFetch({
        [c.deviceUrl]: () =>
          json({ ...DEVICE, verification_uri_complete: DEVICE.verification_uri }),
        [c.tokenUrl]: () => token.promise,
      })
      const ui = await mountScreen(<c.Component onBack={() => {}} onConfigured={async () => {}} />)
      try {
        const frame = flat(await ui.waitForFrame('Enter code'))
        expect(frame).not.toContain('Or open this prefilled URL')
      } finally {
        await ui.cleanup()
      }
    })

    test('an approved device code forwards the tokens and a persist function to onConfigured', async () => {
      installFetch({
        [c.deviceUrl]: () => json(DEVICE),
        [c.tokenUrl]: () => json(c.tokenResponse),
      })
      const onConfigured = mock(
        async (_tokens: unknown, _persist: (options?: { profileId?: string }) => void) => {},
      )
      const ui = await mountScreen(<c.Component onBack={() => {}} onConfigured={onConfigured} />)
      try {
        await waitForCondition(() => onConfigured.mock.calls.length > 0, { label: 'onConfigured' })
        // A successful login leaves the waiting screen up; ProviderManager
        // navigates away itself.
        const frame = flat(await ui.waitForFrame('Enter code'))
        expect(frame).not.toContain(c.failedTitle)
      } finally {
        await ui.cleanup()
      }
      expect(onConfigured).toHaveBeenCalledTimes(1)
      const [tokens, persist] = onConfigured.mock.calls[0]!
      expect(tokens).toMatchObject(c.expectedTokens)
      expect(typeof (tokens as { expiresAt?: number }).expiresAt).toBe('number')
      expect(typeof persist).toBe('function')
    })

    test('a rejection from onConfigured lands on the failure screen with its message', async () => {
      installFetch({
        [c.deviceUrl]: () => json(DEVICE),
        [c.tokenUrl]: () => json(c.tokenResponse),
      })
      const onConfigured = mock(async () => {
        throw new Error('profile save failed downstream')
      })
      const ui = await mountScreen(<c.Component onBack={() => {}} onConfigured={onConfigured} />)
      try {
        const frame = flat(await ui.waitForFrame(c.failedTitle))
        expect(frame).toContain('profile save failed downstream')
        expect(frame).not.toContain('Enter code')
      } finally {
        await ui.cleanup()
      }
    })

    test('a denied device code lands on the failure screen', async () => {
      installFetch({
        [c.deviceUrl]: () => json(DEVICE),
        [c.tokenUrl]: () => json({ error: 'access_denied' }, 400),
      })
      const onConfigured = mock(async () => {})
      const ui = await mountScreen(<c.Component onBack={() => {}} onConfigured={onConfigured} />)
      try {
        const frame = flat(await ui.waitForFrame(c.failedTitle))
        expect(frame).toContain(c.deniedMessage)
      } finally {
        await ui.cleanup()
      }
      expect(onConfigured).not.toHaveBeenCalled()
    })

    // Pinned as found: same Global-context `confirm:no` as the Codex screen
    // (OAuthSetup.tsx:225 / :304), so Esc alone leaves the poll running.
    test('Esc while waiting does nothing on its own, and unmounting aborts the poll', async () => {
      const token = deferred<Response>()
      const calls = installFetch({
        [c.deviceUrl]: () => json(DEVICE),
        [c.tokenUrl]: () => token.promise,
      })
      const onBack = mock(() => {})
      const ui = await mountScreen(<c.Component onBack={onBack} onConfigured={async () => {}} />)
      let tokenCall: FetchCall | undefined
      try {
        await ui.waitForFrame('Enter code')
        await waitForCondition(() => calls.some(call => call.url === c.tokenUrl), {
          label: 'token poll',
        })
        tokenCall = calls.find(call => call.url === c.tokenUrl)
        await ui.pressEscape()
        expect(onBack).not.toHaveBeenCalled()
        expect(tokenCall?.signal?.aborted).toBe(false)
      } finally {
        await ui.cleanup()
      }
      expect(tokenCall?.signal?.aborted).toBe(true)
    })

    test('Esc while waiting calls onBack when Confirmation is active', async () => {
      const token = deferred<Response>()
      installFetch({
        [c.deviceUrl]: () => json(DEVICE),
        [c.tokenUrl]: () => token.promise,
      })
      const onBack = mock(() => {})
      const ui = await mountScreen(<c.Component onBack={onBack} onConfigured={async () => {}} />, {
        confirmationContext: true,
      })
      try {
        await ui.waitForFrame('Enter code')
        await ui.pressEscape()
      } finally {
        await ui.cleanup()
      }
      expect(onBack).toHaveBeenCalledTimes(1)
    })
  })
}

// AntigravityOAuthSetup takes the flow's `deps`, so the browser sign-in, the
// save and loadCodeAssist are all stand-ins: no listener, no browser, no store.
describe('AntigravityOAuthSetup', () => {
  const AUTH_URL = 'https://accounts.google.test/auth?state=s'
  const LOGIN: AntigravityCredentialBlob = { accessToken: 'ya29.a', refreshToken: '1//r', email: 'dev@example.test' }
  const ACCOUNT: AntigravityAccount = { project: 'aicode-consumers', tierName: 'Antigravity Free' }
  // The pair ProviderManager hands in when the profile (or the env) has one.
  const CLIENT: AntigravityOAuthClient = { clientId: 'known.apps.googleusercontent.com', clientSecret: 'known-secret' }

  type Control = {
    deps: AntigravityOAuthFlowDependencies
    started: Promise<(url: string) => Promise<void>>
    finish: { resolve: (login: AntigravityCredentialBlob) => void; reject: (error: unknown) => void }
    account: Deferred<AntigravityAccount>
    clients: AntigravityOAuthClient[]
  }

  function control(options?: { browserOpened?: boolean | 'pending'; bare?: boolean }): Control {
    const started = deferred<(url: string) => Promise<void>>()
    let resolveLogin!: (login: AntigravityCredentialBlob) => void
    let rejectLogin!: (error: unknown) => void
    const login = new Promise<AntigravityCredentialBlob>((res, rej) => {
      resolveLogin = res
      rejectLogin = rej
    })
    const account = deferred<AntigravityAccount>()
    const launch = deferred<boolean>()
    const clients: AntigravityOAuthClient[] = []
    const service = {
      startOAuthFlow: async (openUrl: (url: string) => Promise<void>, client: AntigravityOAuthClient) => {
        clients.push(client)
        started.resolve(openUrl)
        return login
      },
      cleanup: () => {},
    }
    return {
      deps: {
        createOAuthService: () => service,
        saveCredentials: () => ({ success: true }),
        loadAccount: () => account.promise,
        openBrowser: async () =>
          options?.browserOpened === 'pending' ? launch.promise : (options?.browserOpened ?? true),
        isBareMode: () => options?.bare ?? false,
      },
      started: started.promise,
      finish: { resolve: resolveLogin, reject: rejectLogin },
      account,
      clients,
    }
  }

  test('starting: the title, the explanation and Back, before the callback is up', async () => {
    const c = control()
    const onBack = mock(() => {})
    const ui = await mountScreen(<AntigravityOAuthSetup client={CLIENT} onBack={onBack} onConfigured={async () => {}} deps={c.deps} />)
    try {
      const frame = flat(await ui.waitForFrame('Starting the local callback...'))
      expect(frame).toContain('Google Antigravity')
      expect(frame).toContain('Sign in with your Google account in the browser to use your Antigravity quota.')
      expect(frame).toContain('Back')
      expect(frame).toContain('Cancel and return to provider presets')
      expect(frame).not.toContain(AUTH_URL)
      // A known client goes straight to the browser sign-in.
      expect(frame).not.toContain('Client ID')
      expect(c.clients).toEqual([CLIENT])
    } finally {
      await ui.cleanup()
    }
    expect(onBack).not.toHaveBeenCalled()
  })

  test('waiting with the browser opened shows the hint and the URL', async () => {
    const c = control({ browserOpened: true })
    const ui = await mountScreen(<AntigravityOAuthSetup client={CLIENT} onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    try {
      await (await c.started)(AUTH_URL)
      const frame = flat(await ui.waitForFrame('Finish the Google sign-in'))
      expect(frame).toContain('Finish the Google sign-in in the browser and this setup completes on its own.')
      expect(frame).toContain(AUTH_URL)
      expect(frame).not.toContain('Browser did not open automatically')
      expect(frame).not.toContain('Starting the local callback')
    } finally {
      await ui.cleanup()
    }
  })

  test('waiting while the launch has not answered reads like the opened case', async () => {
    const c = control({ browserOpened: 'pending' })
    const ui = await mountScreen(<AntigravityOAuthSetup client={CLIENT} onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    try {
      void (await c.started)(AUTH_URL)
      const frame = flat(await ui.waitForFrame('Finish the Google sign-in'))
      expect(frame).toContain(AUTH_URL)
      expect(frame).not.toContain('Browser did not open automatically')
    } finally {
      await ui.cleanup()
    }
  })

  test('waiting with the browser not opened says so and prints the URL', async () => {
    const c = control({ browserOpened: false })
    const ui = await mountScreen(<AntigravityOAuthSetup client={CLIENT} onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    try {
      await (await c.started)(AUTH_URL)
      const frame = flat(await ui.waitForFrame('Browser did not open automatically'))
      expect(frame).toContain('Browser did not open automatically. Visit this URL to continue:')
      expect(frame).toContain(AUTH_URL)
      expect(frame).not.toContain('Finish the Google sign-in')
    } finally {
      await ui.cleanup()
    }
  })

  test('checking while the account loads, then onConfigured gets the login with its project', async () => {
    const c = control()
    const onConfigured = mock(async (_login: unknown, _client: unknown) => {})
    const ui = await mountScreen(<AntigravityOAuthSetup client={CLIENT} onBack={() => {}} onConfigured={onConfigured} deps={c.deps} />)
    try {
      await (await c.started)(AUTH_URL)
      c.finish.resolve(LOGIN)
      const frame = flat(await ui.waitForFrame('Loading your Antigravity account'))
      expect(frame).toContain('Signed in. Loading your Antigravity account...')
      expect(frame).not.toContain(AUTH_URL)
      expect(onConfigured).not.toHaveBeenCalled()
      c.account.resolve(ACCOUNT)
      await waitForCondition(() => onConfigured.mock.calls.length > 0, { label: 'onConfigured' })
    } finally {
      await ui.cleanup()
    }
    expect(onConfigured).toHaveBeenCalledTimes(1)
    expect(onConfigured.mock.calls[0]?.[0]).toEqual({ ...LOGIN, ...ACCOUNT })
    expect(onConfigured.mock.calls[0]?.[1]).toEqual(CLIENT)
  })

  test('an error shows the failure screen with the message', async () => {
    const c = control()
    const ui = await mountScreen(<AntigravityOAuthSetup client={CLIENT} onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    try {
      await c.started
      c.finish.reject(new Error('Antigravity sign-in failed (400): invalid_grant'))
      const frame = flat(await ui.waitForFrame('Antigravity sign-in failed'))
      expect(frame).toContain('Antigravity sign-in failed (400): invalid_grant')
      expect(frame).toContain('Press Enter or Esc to go back.')
      expect(frame).toContain('Back')
      expect(frame).not.toContain('Google Antigravity')
    } finally {
      await ui.cleanup()
    }
  })

  for (const key of ['Enter', 'Esc'] as const) {
    test(`${key} on the waiting screen calls onBack once`, async () => {
      const c = control()
      const onBack = mock(() => {})
      const ui = await mountScreen(<AntigravityOAuthSetup client={CLIENT} onBack={onBack} onConfigured={async () => {}} deps={c.deps} />)
      try {
        await (await c.started)(AUTH_URL)
        await ui.waitForFrame('Finish the Google sign-in')
        if (key === 'Enter') await ui.press(ENTER)
        else await ui.pressEscape()
        await waitForCondition(() => onBack.mock.calls.length > 0, { label: 'onBack' })
      } finally {
        await ui.cleanup()
      }
      expect(onBack).toHaveBeenCalledTimes(1)
    })

    test(`${key} on the error screen calls onBack once`, async () => {
      const c = control({ bare: true })
      const onBack = mock(() => {})
      const ui = await mountScreen(<AntigravityOAuthSetup client={CLIENT} onBack={onBack} onConfigured={async () => {}} deps={c.deps} />)
      try {
        const frame = flat(await ui.waitForFrame('Antigravity sign-in failed'))
        expect(frame).toContain('Antigravity sign-in is unavailable in --bare because secure storage is disabled.')
        if (key === 'Enter') await ui.press(ENTER)
        else await ui.pressEscape()
        await waitForCondition(() => onBack.mock.calls.length > 0, { label: 'onBack' })
      } finally {
        await ui.cleanup()
      }
      expect(onBack).toHaveBeenCalledTimes(1)
    })
  }

  describe('with no client known, the client step comes first', () => {
    const TYPED_ID = '1071006060591-typed.apps.googleusercontent.com'
    const TYPED_SECRET = 'typed-secret'

    test('Client ID, then the masked secret; the sign-in runs with the typed pair and hands it back', async () => {
      const c = control()
      const onConfigured = mock(async (_login: unknown, _client: unknown) => {})
      const ui = await mountScreen(<AntigravityOAuthSetup onConfigured={onConfigured} onBack={() => {}} deps={c.deps} />)
      try {
        let frame = flat(await ui.waitForFrame('Step 1 of 2: Client ID'))
        expect(frame).toContain('Google Antigravity')
        expect(frame).toContain("Enter the Antigravity app's OAuth client.")
        expect(frame).toContain('~/.claudin/config.json')
        expect(c.clients).toEqual([])
        await ui.press(TYPED_ID)
        await ui.waitForFrame(TYPED_ID)
        await ui.press(ENTER)
        frame = flat(await ui.waitForFrame('Step 2 of 2: Client secret'))
        await ui.press(TYPED_SECRET)
        // The API key's mask: the ends show, the middle never does.
        frame = flat(await ui.waitForFrame('******'))
        expect(frame).not.toContain(TYPED_SECRET)
        await ui.press(ENTER)
        await (await c.started)(AUTH_URL)
        await ui.waitForFrame('Finish the Google sign-in')
        expect(c.clients).toEqual([{ clientId: TYPED_ID, clientSecret: TYPED_SECRET }])
        c.finish.resolve(LOGIN)
        c.account.resolve(ACCOUNT)
        await waitForCondition(() => onConfigured.mock.calls.length > 0, { label: 'onConfigured' })
      } finally {
        await ui.cleanup()
      }
      expect(onConfigured.mock.calls[0]?.[1]).toEqual({ clientId: TYPED_ID, clientSecret: TYPED_SECRET })
    })

    test('an id that is not a Google OAuth client id stays on the step with the reason', async () => {
      const c = control()
      const ui = await mountScreen(<AntigravityOAuthSetup onConfigured={async () => {}} onBack={() => {}} deps={c.deps} />)
      try {
        await ui.waitForFrame('Step 1 of 2: Client ID')
        await ui.press('not-a-client-id')
        await ui.waitForFrame('not-a-client-id')
        await ui.press(ENTER)
        const frame = flat(await ui.waitForFrame('must end in .apps.googleusercontent.com'))
        expect(frame).toContain('Step 1 of 2: Client ID')
        expect(c.clients).toEqual([])
      } finally {
        await ui.cleanup()
      }
    })

    test('an empty secret stays on the step with the reason', async () => {
      const c = control()
      const ui = await mountScreen(<AntigravityOAuthSetup onConfigured={async () => {}} onBack={() => {}} deps={c.deps} />)
      try {
        await ui.waitForFrame('Step 1 of 2: Client ID')
        await ui.press(TYPED_ID)
        await ui.waitForFrame(TYPED_ID)
        await ui.press(ENTER)
        await ui.waitForFrame('Step 2 of 2: Client secret')
        await ui.press(ENTER)
        const frame = flat(await ui.waitForFrame('Client secret is required.'))
        expect(frame).toContain('Step 2 of 2: Client secret')
        expect(c.clients).toEqual([])
      } finally {
        await ui.cleanup()
      }
    })

    test('Esc on the secret goes back to the id; Esc on the id calls onBack', async () => {
      const c = control()
      const onBack = mock(() => {})
      const ui = await mountScreen(<AntigravityOAuthSetup onConfigured={async () => {}} onBack={onBack} deps={c.deps} />, {
        settingsContext: true,
      })
      try {
        await ui.waitForFrame('Step 1 of 2: Client ID')
        await ui.press(TYPED_ID)
        await ui.waitForFrame(TYPED_ID)
        await ui.press(ENTER)
        await ui.waitForFrame('Step 2 of 2: Client secret')
        await ui.pressEscape()
        // The typed id is still there to edit.
        const frame = flat(await ui.waitForFrame('Step 1 of 2: Client ID'))
        expect(frame).toContain(TYPED_ID)
        expect(onBack).not.toHaveBeenCalled()
        await ui.pressEscape()
        await waitForCondition(() => onBack.mock.calls.length > 0, { label: 'onBack' })
      } finally {
        await ui.cleanup()
      }
      expect(onBack).toHaveBeenCalledTimes(1)
      expect(c.clients).toEqual([])
    })
  })
})

// ZaiOAuthSetup takes the flow's `deps` too: the login, the browser and the
// store are stand-ins, so nothing reaches zcode.z.ai or a real vault.
describe('ZaiOAuthSetup', () => {
  const AUTH_URL = 'https://chat.z.ai/api/oauth/authorize?client_id=c&state=s'
  const SESSION: ZaiSession = {
    businessToken: 'business',
    businessExpiresAt: 2_000_000_000_000,
    organizationId: 'org',
    projectId: 'proj',
    apiKeyId: 'key',
    accessToken: 'access',
    expiresAt: 2_000_000_000_000,
  }

  type Control = {
    deps: ZaiOAuthFlowDependencies
    started: Promise<(url: string) => Promise<void>>
    finish: { resolve: (session: ZaiSession) => void; reject: (error: unknown) => void }
    saved: Array<Record<string, unknown>>
    cleanups: () => number
  }

  function control(options?: { browserOpened?: boolean | 'pending'; bare?: boolean; saveFails?: boolean }): Control {
    const started = deferred<(url: string) => Promise<void>>()
    let resolveLogin!: (session: ZaiSession) => void
    let rejectLogin!: (error: unknown) => void
    const login = new Promise<ZaiSession>((res, rej) => {
      resolveLogin = res
      rejectLogin = rej
    })
    const launch = deferred<boolean>()
    const saved: Array<Record<string, unknown>> = []
    let cleanups = 0
    const service = {
      startLogin: async (onAuthorizeUrl: (url: string) => void | Promise<void>) => {
        started.resolve(async url => {
          await onAuthorizeUrl(url)
        })
        return login
      },
      cleanup: () => {
        cleanups++
      },
    }
    return {
      deps: {
        createOAuthService: () => service,
        saveZaiCredentials: blob => {
          saved.push(blob)
          return options?.saveFails ? { success: false, warning: 'vault locked' } : { success: true }
        },
        openBrowser: async () =>
          options?.browserOpened === 'pending' ? launch.promise : (options?.browserOpened ?? true),
        isBareMode: () => options?.bare ?? false,
      },
      started: started.promise,
      finish: { resolve: resolveLogin, reject: rejectLogin },
      saved,
      cleanups: () => cleanups,
    }
  }

  test('starting: the title, the explanation and Back, before the login URL', async () => {
    const c = control()
    const ui = await mountScreen(<ZaiOAuthSetup onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    try {
      const frame = flat(await ui.waitForFrame('Starting the Z.ai login...'))
      expect(frame).toContain('Z.AI · GLM Coding Plan')
      expect(frame).toContain('Log in with your Z.ai account in the browser to use your Coding Plan.')
      expect(frame).toContain('Cancel and return to the Z.AI choices')
      expect(frame).not.toContain(AUTH_URL)
    } finally {
      await ui.cleanup()
    }
  })

  test('waiting with the browser opened shows the hint and the URL', async () => {
    const c = control({ browserOpened: true })
    const ui = await mountScreen(<ZaiOAuthSetup onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    try {
      await (await c.started)(AUTH_URL)
      const frame = flat(await ui.waitForFrame('Finish the Z.ai login'))
      expect(frame).toContain('Finish the Z.ai login in the browser and this setup completes on its own.')
      expect(frame).toContain(AUTH_URL)
      expect(frame).not.toContain('Browser did not open automatically')
    } finally {
      await ui.cleanup()
    }
  })

  test('waiting while the launch has not answered reads like the opened case', async () => {
    const c = control({ browserOpened: 'pending' })
    const ui = await mountScreen(<ZaiOAuthSetup onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    try {
      void (await c.started)(AUTH_URL)
      const frame = flat(await ui.waitForFrame('Finish the Z.ai login'))
      expect(frame).toContain(AUTH_URL)
    } finally {
      await ui.cleanup()
    }
  })

  test('waiting with the browser not opened says so and prints the URL', async () => {
    const c = control({ browserOpened: false })
    const ui = await mountScreen(<ZaiOAuthSetup onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    try {
      await (await c.started)(AUTH_URL)
      const frame = flat(await ui.waitForFrame('Browser did not open automatically'))
      expect(frame).toContain('Browser did not open automatically. Visit this URL to continue:')
      expect(frame).toContain(AUTH_URL)
      expect(frame).not.toContain('Finish the Z.ai login')
    } finally {
      await ui.cleanup()
    }
  })

  test('a finished login reaches onConfigured, whose persist stores it under the profile id', async () => {
    const c = control()
    const onConfigured = mock(async (_session: ZaiSession, persist: (o?: { profileId?: string }) => void) => {
      persist({ profileId: 'profile-zai' })
    })
    const ui = await mountScreen(<ZaiOAuthSetup onBack={() => {}} onConfigured={onConfigured} deps={c.deps} />)
    try {
      await (await c.started)(AUTH_URL)
      c.finish.resolve(SESSION)
      await waitForCondition(() => onConfigured.mock.calls.length > 0, { label: 'onConfigured' })
    } finally {
      await ui.cleanup()
    }
    expect(onConfigured.mock.calls[0]?.[0]).toEqual(SESSION)
    expect(c.saved).toEqual([{ ...SESSION, profileId: 'profile-zai' }])
  })

  test('a session the vault refuses lands on the failure screen with its warning', async () => {
    const c = control({ saveFails: true })
    const ui = await mountScreen(
      <ZaiOAuthSetup onBack={() => {}} onConfigured={async (_s, persist) => persist()} deps={c.deps} />,
    )
    try {
      await (await c.started)(AUTH_URL)
      c.finish.resolve(SESSION)
      const frame = flat(await ui.waitForFrame('Z.ai login failed'))
      expect(frame).toContain('vault locked')
    } finally {
      await ui.cleanup()
    }
  })

  test('an error shows the failure screen with the message', async () => {
    const c = control()
    const ui = await mountScreen(<ZaiOAuthSetup onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    try {
      await c.started
      c.finish.reject(new Error('Z.ai login expired before it finished. Try again.'))
      const frame = flat(await ui.waitForFrame('Z.ai login failed'))
      expect(frame).toContain('Z.ai login expired before it finished. Try again.')
      expect(frame).toContain('Press Enter or Esc to go back.')
      expect(frame).not.toContain('Z.AI · GLM Coding Plan')
    } finally {
      await ui.cleanup()
    }
  })

  test('leaving the screen cancels the login', async () => {
    const c = control()
    const ui = await mountScreen(<ZaiOAuthSetup onBack={() => {}} onConfigured={async () => {}} deps={c.deps} />)
    await c.started
    await ui.cleanup()
    expect(c.cleanups()).toBe(1)
  })

  for (const key of ['Enter', 'Esc'] as const) {
    test(`${key} on the waiting screen calls onBack once`, async () => {
      const c = control()
      const onBack = mock(() => {})
      const ui = await mountScreen(<ZaiOAuthSetup onBack={onBack} onConfigured={async () => {}} deps={c.deps} />)
      try {
        await (await c.started)(AUTH_URL)
        await ui.waitForFrame('Finish the Z.ai login')
        if (key === 'Enter') await ui.press(ENTER)
        else await ui.pressEscape()
        await waitForCondition(() => onBack.mock.calls.length > 0, { label: 'onBack' })
      } finally {
        await ui.cleanup()
      }
      expect(onBack).toHaveBeenCalledTimes(1)
    })

    test(`${key} on the error screen calls onBack once`, async () => {
      const c = control({ bare: true })
      const onBack = mock(() => {})
      const ui = await mountScreen(<ZaiOAuthSetup onBack={onBack} onConfigured={async () => {}} deps={c.deps} />)
      try {
        const frame = flat(await ui.waitForFrame('Z.ai login failed'))
        expect(frame).toContain('Z.ai login is unavailable in --bare because secure storage is disabled.')
        if (key === 'Enter') await ui.press(ENTER)
        else await ui.pressEscape()
        await waitForCondition(() => onBack.mock.calls.length > 0, { label: 'onBack' })
      } finally {
        await ui.cleanup()
      }
      expect(onBack).toHaveBeenCalledTimes(1)
    })
  }
})
