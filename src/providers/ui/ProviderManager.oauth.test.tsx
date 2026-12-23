// ProviderManager — the OAuth setup screens it hosts: linking a Codex CLI
// login, the xAI and Kimi Code device flows, and the GitHub Copilot step.
// The device-flow endpoints are answered by the harness fetch routes; the
// Codex CLI login is a file in a temp CODEX_HOME. No browser, no network.

import { describe, expect, test } from 'bun:test'

import {
  DEFAULT_CODEX_BASE_URL,
  DEFAULT_XAI_BASE_URL,
} from 'src/providers/presets/providerConfig.js'
import {
  flatten,
  globalActiveId,
  jsonResponse,
  mountProviderManager,
  openPresetList,
  pressEscUntil,
  profile,
  seedProfiles,
  selectRow,
  signInAgain,
  storedProfiles,
  useProviderManagerHarness,
  waitForCondition,
  waitForText,
} from 'src/providers/ui/__testutils__/providerManagerHarness.js'
import {
  KIMI_OAUTH_BASE_URL,
  KIMI_OAUTH_PROVIDER_MODEL,
} from 'src/providers/ui/providerManagerConstants.js'
import { loginIn } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'

const harness = useProviderManagerHarness()

const has = (text: string) => (frame: string) => flatten(frame).includes(text)

const DEVICE = {
  device_code: 'dev-code',
  user_code: 'USER-CODE',
  verification_uri: 'https://verify.example.test',
  expires_in: 600,
  interval: 1,
}

function routeDeviceFlow(origin: string, options?: { tokenStatus?: number; deviceStatus?: number }) {
  harness.routes.push(url => {
    if (new URL(url).origin !== origin) return undefined
    if (url.includes('device')) {
      return options?.deviceStatus
        ? new Response('device refused', { status: options.deviceStatus })
        : jsonResponse(DEVICE)
    }
    if (url.includes('token')) {
      return options?.tokenStatus
        ? jsonResponse({ error: 'access_denied' }, options.tokenStatus)
        : jsonResponse({
            access_token: 'oauth-access',
            refresh_token: 'oauth-refresh',
            expires_in: 3600,
          })
    }
    return undefined
  })
}

describe('ProviderManager Codex CLI link', () => {
  test('manage mode links the CLI login as a new, inactive profile', async () => {
    const authPath = harness.writeCodexCliLogin()
    seedProfiles([profile('keep', { name: 'Keeper' })], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Codex OAuth')
      await waitForText(m, 'Found a Codex CLI login')
      await selectRow(m, 'Use Codex CLI login', 'k')
      const menu = await waitForText(
        m,
        'Codex CLI login linked: Codex OAuth (active provider unchanged — activate it from "Set active provider")',
      )
      // onConfigured flags stored Codex credentials, but the refresh that
      // follows reads the store — empty for a CLI link — and drops the
      // logout entry again.
      await waitForCondition(() => !m.frame().includes('Log out Codex OAuth'))
      expect(menu).toContain('- Codex OAuth:')
      const codex = storedProfiles().find(p => p.name === 'Codex OAuth')
      expect(codex).toMatchObject({
        baseUrl: DEFAULT_CODEX_BASE_URL,
        model: 'codexplan',
        extras: { codexAuthPath: authPath },
      })
      expect(globalActiveId()).toBe('keep')
      // The CLI path persists nothing of its own in secure storage.
      expect(loginIn(harness.storage.data, 'codex')).toBeUndefined()
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })

  test('first-run re-link updates the linked profile and makes it active', async () => {
    const authPath = harness.writeCodexCliLogin()
    seedProfiles(
      [
        profile('keep', { name: 'Keeper' }),
        profile('linked', {
          name: 'Old Codex',
          baseUrl: DEFAULT_CODEX_BASE_URL,
          model: 'codexplan',
          apiKey: undefined,
          extras: { codexAuthPath: authPath },
        }),
      ],
      { activeId: 'keep' },
    )
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Codex OAuth')
      await signInAgain(m, 'Old Codex')
      await waitForText(m, 'Found a Codex CLI login')
      await selectRow(m, 'Use Codex CLI login', 'k', () => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: 'linked',
        message: 'Codex CLI login linked. Claudin switched to it for this session.',
      })
      expect(storedProfiles().map(p => p.id)).toEqual(['keep', 'linked'])
      expect(storedProfiles()[1]?.name).toBe('Old Codex')
      expect(globalActiveId()).toBe('linked')
    } finally {
      await m.dispose()
    }
  })

  test('first-run with nothing configured adds and activates the linked profile', async () => {
    harness.writeCodexCliLogin()
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Codex OAuth')
      await waitForText(m, 'Found a Codex CLI login')
      await selectRow(m, 'Use Codex CLI login', 'k', () => m.onDone.mock.calls.length > 0)
      const saved = storedProfiles()[0]!
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'saved',
        activeProfileId: saved.id,
      })
      expect(globalActiveId()).toBe(saved.id)
    } finally {
      await m.dispose()
    }
  })

  test('Esc on the Codex screen returns to the preset list', async () => {
    harness.writeCodexCliLogin()
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Codex OAuth')
      await waitForText(m, 'Found a Codex CLI login')
      await pressEscUntil(m, has('Choose provider preset'))
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager xAI OAuth', () => {
  test('manage mode saves an inactive profile and the credentials under its id', async () => {
    routeDeviceFlow('https://auth.x.ai')
    seedProfiles([profile('keep', { name: 'Keeper' })], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'xAI / Grok (OAuth)')
      await waitForText(
        m,
        'xAI / Grok configured: xAI / Grok (OAuth) (active provider unchanged — activate it from "Set active provider")',
      )
      const xai = storedProfiles().find(p => p.baseUrl === DEFAULT_XAI_BASE_URL)!
      expect(xai).toMatchObject({ name: 'xAI / Grok (OAuth)', model: 'grok-4' })
      expect(xai.apiKey).toBeUndefined()
      expect(loginIn(harness.storage.data, 'xai')).toMatchObject({
        accessToken: 'oauth-access',
        refreshToken: 'oauth-refresh',
        profileId: xai.id,
      })
      expect(globalActiveId()).toBe('keep')
    } finally {
      await m.dispose()
    }
  })

  test('first-run re-login updates the existing xAI profile and activates it', async () => {
    routeDeviceFlow('https://auth.x.ai')
    seedProfiles(
      [
        profile('keep', { name: 'Keeper' }),
        profile('xai-old', {
          name: 'Old Grok',
          baseUrl: DEFAULT_XAI_BASE_URL,
          model: 'grok-3',
          apiKey: undefined,
        }),
      ],
      { activeId: 'keep' },
    )
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'xAI / Grok (OAuth)')
      await signInAgain(m, 'Old Grok', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: 'xai-old',
        message: 'xAI / Grok configured. Claudin switched to it for this session.',
      })
      expect(storedProfiles().map(p => p.id)).toEqual(['keep', 'xai-old'])
      expect(storedProfiles()[1]).toMatchObject({ name: 'Old Grok', model: 'grok-4' })
      expect(globalActiveId()).toBe('xai-old')
      expect(loginIn(harness.storage.data, 'xai')?.profileId).toBe('xai-old')
    } finally {
      await m.dispose()
    }
  })

  test('a store that refuses the tokens says why and leaves no profile without a login', async () => {
    routeDeviceFlow('https://auth.x.ai')
    harness.storage.failUpdates = 'keyring locked'
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'xAI / Grok (OAuth)')
      const menu = await waitForText(m, 'Provider manager', 'keyring locked')
      expect(menu).not.toContain('xAI / Grok configured')
      expect(storedProfiles()).toEqual([])
      expect(harness.storage.data).toBeNull()
    } finally {
      await m.dispose()
    }
  })

  test('a failed device-code request shows the error and Back returns to presets', async () => {
    routeDeviceFlow('https://auth.x.ai', { deviceStatus: 503 })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'xAI / Grok (OAuth)')
      const failed = await waitForText(m, 'xAI OAuth failed', 'xAI device code request failed (503)')
      expect(failed).toContain('device refused')
      await selectRow(m, 'Back')
      await waitForText(m, 'Choose provider preset')
      expect(storedProfiles()).toEqual([])
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager Kimi Code OAuth', () => {
  test('manage mode saves an inactive Moonshot profile and its credentials', async () => {
    routeDeviceFlow('https://auth.kimi.com')
    seedProfiles([profile('keep', { name: 'Keeper' })], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Moonshot AI')
      await waitForText(m, 'Sign in with web (OAuth)')
      await selectRow(m, 'Sign in with web (OAuth)')
      await waitForText(
        m,
        'Kimi Code configured: Moonshot AI (active provider unchanged — activate it from "Set active provider")',
      )
      const kimi = storedProfiles().find(p => p.baseUrl === KIMI_OAUTH_BASE_URL)!
      expect(kimi).toMatchObject({ name: 'Moonshot AI', model: KIMI_OAUTH_PROVIDER_MODEL })
      expect(loginIn(harness.storage.data, 'kimiCode')).toMatchObject({
        accessToken: 'oauth-access',
        profileId: kimi.id,
      })
      expect(globalActiveId()).toBe('keep')
    } finally {
      await m.dispose()
    }
  })

  test('first-run re-login updates the existing Kimi profile and activates it', async () => {
    routeDeviceFlow('https://auth.kimi.com')
    seedProfiles(
      [
        profile('keep', { name: 'Keeper' }),
        profile('kimi-old', {
          name: 'Old Kimi',
          baseUrl: KIMI_OAUTH_BASE_URL,
          model: 'kimi-old',
          apiKey: undefined,
        }),
      ],
      { activeId: 'keep' },
    )
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Moonshot AI')
      await waitForText(m, 'Sign in with web (OAuth)')
      await selectRow(m, 'Sign in with web (OAuth)', 'k')
      await signInAgain(m, 'Old Kimi', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0)
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: 'kimi-old',
        message: 'Kimi Code configured. Claudin switched to it for this session.',
      })
      expect(storedProfiles()[1]).toMatchObject({ id: 'kimi-old', name: 'Old Kimi', model: KIMI_OAUTH_PROVIDER_MODEL })
      expect(globalActiveId()).toBe('kimi-old')
    } finally {
      await m.dispose()
    }
  })

  test('a store that refuses the tokens says why and leaves no profile without a login', async () => {
    routeDeviceFlow('https://auth.kimi.com')
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Moonshot AI')
      await waitForText(m, 'Sign in with web (OAuth)')
      harness.storage.failUpdates = 'vault offline'
      await selectRow(m, 'Sign in with web (OAuth)')
      const menu = await waitForText(m, 'Provider manager', 'vault offline')
      expect(menu).not.toContain('Kimi Code configured')
      expect(storedProfiles()).toEqual([])
      expect(loginIn(harness.storage.data, 'kimiCode')).toBeUndefined()
    } finally {
      await m.dispose()
    }
  })

  test('Esc while waiting goes back to the Kimi auth choice', async () => {
    // A pending token answer keeps the flow on its waiting screen.
    harness.routes.push(url => {
      if (new URL(url).origin !== 'https://auth.kimi.com') return undefined
      if (url.includes('device')) return jsonResponse(DEVICE)
      return jsonResponse({ error: 'authorization_pending' }, 400)
    })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Moonshot AI')
      await waitForText(m, 'Sign in with web (OAuth)')
      await selectRow(m, 'Sign in with web (OAuth)')
      await waitForText(m, 'USER-CODE')
      await pressEscUntil(m, has('Use API key'))
      await pressEscUntil(m, has('Choose provider preset'))
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager GitHub Copilot step', () => {
  test('Back to /provider menu returns to the preset list', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'GitHub Copilot')
      await waitForText(m, 'GitHub Copilot setup', 'Back to /provider menu')
      await selectRow(m, 'Back to /provider menu')
      await waitForText(m, 'Choose provider preset')
    } finally {
      await m.dispose()
    }
  })

  test('a failed sign-in exits back to the menu with the step message', async () => {
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'GitHub Copilot')
      await waitForText(m, 'GitHub Copilot setup', 'Sign in with browser')
      await selectRow(m, 'Sign in with browser', 'k')
      await waitForText(m, 'Back to /provider menu', 'Exit')
      await selectRow(m, 'Exit')
      const menu = await waitForText(m, 'Provider manager', 'GitHub onboard cancelled')
      expect(menu).toContain('Add provider')
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })
})
