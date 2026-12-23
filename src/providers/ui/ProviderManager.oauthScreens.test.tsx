// ProviderManager — what each OAuth screen's `onConfigured` does to the saved
// profiles, the active pointer and the secure store, beyond the happy paths
// `ProviderManager.oauth.test.tsx` already pins: the Codex browser sign-in,
// re-logins that must update rather than append, a keyed profile an OAuth
// login must not take over, the two guards (profile not saved, profile not
// activated) on each flow, and the delete cases that must leave an unrelated
// credential alone.
//
// The Codex browser sign-in is `CodexOAuthService.prototype.startOAuthFlow`,
// spied, and the account-model prefetch it triggers is spied to a no-op, so
// no callback server starts and nothing reaches chatgpt.com. The xAI and Kimi
// device flows go through the harness fetch routes. The two guards cannot be
// reached with real profiles (the profile was just found or written), so the
// store functions are spied to refuse, as the Antigravity suite does.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import * as codexModelRefresh from 'src/providers/model/codexModelRefresh.js'
import { CodexOAuthService, type CodexOAuthTokens } from 'src/providers/oauth/codexOAuth.js'
import {
  DEFAULT_CODEX_BASE_URL,
  DEFAULT_XAI_BASE_URL,
} from 'src/providers/presets/providerConfig.js'
import * as providerProfiles from 'src/providers/presets/providerProfiles.js'
import {
  confirmRow,
  focusRow,
  globalActiveId,
  jsonResponse,
  modelChanges,
  type MountedProviderManager,
  mountProviderManager,
  openPresetList,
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
import { loginIn, storedLogins } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'

const harness = useProviderManagerHarness()

const CODEX_TOKENS: CodexOAuthTokens = {
  accessToken: 'codex-access',
  refreshToken: 'codex-refresh',
  accountId: 'acct_browser',
}

let codexTokens: CodexOAuthTokens = CODEX_TOKENS
let startSpy: ReturnType<typeof spyOn<CodexOAuthService, 'startOAuthFlow'>>
let cleanupSpy: ReturnType<typeof spyOn<CodexOAuthService, 'cleanup'>>
let prefetchSpy: ReturnType<typeof spyOn<typeof codexModelRefresh, 'prefetchCodexAccountModels'>>

beforeEach(() => {
  codexTokens = CODEX_TOKENS
  startSpy = spyOn(CodexOAuthService.prototype, 'startOAuthFlow').mockImplementation(
    async () => ({ ...codexTokens }),
  )
  cleanupSpy = spyOn(CodexOAuthService.prototype, 'cleanup').mockImplementation(() => {})
  prefetchSpy = spyOn(codexModelRefresh, 'prefetchCodexAccountModels').mockImplementation(
    async () => {},
  )
})

afterEach(() => {
  startSpy.mockRestore()
  cleanupSpy.mockRestore()
  prefetchSpy.mockRestore()
})

const DEVICE = {
  device_code: 'dev-code',
  user_code: 'USER-CODE',
  verification_uri: 'https://verify.example.test',
  expires_in: 600,
  interval: 1,
}

function routeDeviceFlow(origin: string): void {
  harness.routes.push(url => {
    if (new URL(url).origin !== origin) return undefined
    if (url.includes('device')) return jsonResponse(DEVICE)
    if (url.includes('token')) {
      return jsonResponse({
        access_token: 'oauth-access',
        refresh_token: 'oauth-refresh',
        expires_in: 3600,
      })
    }
    return undefined
  })
}

const keep = profile('keep', { name: 'Keeper', model: 'keep-1; keep-2' })
const codexProfile = (id: string, overrides: Parameters<typeof profile>[1] = {}) =>
  profile(id, {
    name: 'Old Codex',
    baseUrl: DEFAULT_CODEX_BASE_URL,
    model: 'codexplan',
    apiKey: undefined,
    ...overrides,
  })
const xaiProfile = (id: string, overrides: Parameters<typeof profile>[1] = {}) =>
  profile(id, {
    name: 'Old Grok',
    baseUrl: DEFAULT_XAI_BASE_URL,
    model: 'grok-3',
    apiKey: undefined,
    ...overrides,
  })
const kimiProfile = (id: string, overrides: Parameters<typeof profile>[1] = {}) =>
  profile(id, {
    name: 'Old Kimi',
    baseUrl: KIMI_OAUTH_BASE_URL,
    model: 'kimi-old',
    apiKey: undefined,
    ...overrides,
  })

async function menuAfterGuard(m: MountedProviderManager): Promise<string> {
  return waitForText(m, 'Provider manager', 'Add provider')
}

async function openKimiOAuth(m: MountedProviderManager, first = false): Promise<void> {
  if (first) await waitForText(m, 'Set up provider')
  else await openPresetList(m)
  await selectRow(m, 'Moonshot AI')
  await waitForText(m, 'Sign in with web (OAuth)')
}

// ---------------------------------------------------------------------------
// Codex browser sign-in
// ---------------------------------------------------------------------------

describe('ProviderManager Codex browser sign-in', () => {
  test('manage mode adds an inactive profile and stores the login under its id', async () => {
    seedProfiles([keep], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Codex OAuth')
      const menu = await waitForText(
        m,
        'Codex OAuth configured: Codex OAuth (active provider unchanged — activate it from "Set active provider")',
      )
      const codex = storedProfiles().find(p => p.baseUrl === DEFAULT_CODEX_BASE_URL)!
      expect(codex).toMatchObject({ name: 'Codex OAuth', model: 'codexplan' })
      expect(codex.apiKey).toBeFalsy()
      // A browser login links no CLI auth file.
      expect(codex.extras?.codexAuthPath).toBeUndefined()
      expect(loginIn(harness.storage.data, 'codex')).toMatchObject({
        accessToken: 'codex-access',
        refreshToken: 'codex-refresh',
        accountId: 'acct_browser',
        profileId: codex.id,
      })
      expect(globalActiveId()).toBe('keep')
      // The stored login is what offers the logout entry.
      expect(menu).toContain('Log out Codex OAuth')
      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })

  test('a re-login updates the profile the stored login names instead of appending', async () => {
    seedProfiles([keep, codexProfile('codex-old')], { activeId: 'keep' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'old-access', accountId: 'acct_old', profileId: 'codex-old' } })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Log out Codex OAuth')
      await openPresetList(m)
      await selectRow(m, 'Codex OAuth')
      await signInAgain(m, 'Old Codex')
      await waitForText(m, 'Codex OAuth configured: Old Codex (active provider unchanged')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep', 'codex-old'])
      expect(storedProfiles()[1]?.name).toBe('Old Codex')
      expect(globalActiveId()).toBe('keep')
      expect(loginIn(harness.storage.data, 'codex')).toMatchObject({
        accessToken: 'codex-access',
        accountId: 'acct_browser',
        profileId: 'codex-old',
      })
    } finally {
      await m.dispose()
    }
  })

  test('first-run activates the new profile and finishes with onDone', async () => {
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Codex OAuth', 'j', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      const saved = storedProfiles()[0]!
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: saved.id,
        message: 'Codex OAuth configured. Claudin switched to it for this session.',
      })
      expect(globalActiveId()).toBe(saved.id)
      expect(loginIn(harness.storage.data, 'codex')?.profileId).toBe(saved.id)
    } finally {
      await m.dispose()
    }
  })

  test('first-run with a login that carries no account id saves it with a warning', async () => {
    codexTokens = { accessToken: 'codex-access', refreshToken: 'codex-refresh' }
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Codex OAuth', 'j', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      const saved = storedProfiles()[0]!
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: saved.id,
        message:
          'Codex OAuth configured. Saved for next startup. Warning: stored Codex OAuth credentials are missing a ChatGPT account id.',
      })
      expect(globalActiveId()).toBe(saved.id)
    } finally {
      await m.dispose()
    }
  })

  test('a profile that cannot be saved stores no login', async () => {
    const addSpy = spyOn(providerProfiles, 'addProviderProfile').mockReturnValue(null)
    seedProfiles([keep], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Codex OAuth')
      await waitForCondition(() => addSpy.mock.calls.length > 0, { label: 'addProviderProfile' })
      const menu = await menuAfterGuard(m)
      expect(menu).not.toContain('Codex OAuth configured')
      expect(menu).not.toContain('Log out Codex OAuth')
      expect(addSpy.mock.calls[0]?.[1]).toEqual({ makeActive: false })
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      expect(loginIn(harness.storage.data, 'codex')).toBeUndefined()
    } finally {
      addSpy.mockRestore()
      await m.dispose()
    }
  })

  test('a first-run re-login that cannot be activated keeps the old login and the old pointer', async () => {
    seedProfiles([keep, codexProfile('codex-old')], { activeId: 'keep' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'old-access', accountId: 'acct_old', profileId: 'codex-old' } })
    const activateSpy = spyOn(providerProfiles, 'setActiveProviderProfile').mockReturnValue(null)
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Codex OAuth')
      await signInAgain(m, 'Old Codex')
      await waitForCondition(() => activateSpy.mock.calls.length > 0, {
        label: 'setActiveProviderProfile',
      })
      const menu = await menuAfterGuard(m)
      expect(menu).not.toContain('Codex OAuth configured')
      expect(activateSpy).toHaveBeenCalledWith('codex-old')
      expect(m.onDone).not.toHaveBeenCalled()
      expect(globalActiveId()).toBe('keep')
      // The profile was updated before the activation failed; the login was not.
      expect(storedProfiles()[1]).toMatchObject({ id: 'codex-old', name: 'Old Codex' })
      expect(loginIn(harness.storage.data, 'codex')).toEqual({
        accessToken: 'old-access',
        accountId: 'acct_old',
        profileId: 'codex-old',
      })
    } finally {
      activateSpy.mockRestore()
      await m.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// xAI device flow
// ---------------------------------------------------------------------------

describe('ProviderManager xAI OAuth re-login and guards', () => {
  test('manage-mode re-login updates the profile the stored session names and keeps the pointer', async () => {
    routeDeviceFlow('https://auth.x.ai')
    // Two keyless xAI profiles: the one picked is the one updated.
    seedProfiles([keep, xaiProfile('xai-a'), xaiProfile('xai-b', { name: 'Grok · work' })], { activeId: 'keep' })
    harness.storage.data = storedLogins({ xai: { accessToken: 'old', profileId: 'xai-b' } })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'xAI / Grok (OAuth)')
      await signInAgain(m, 'Grok · work')
      await waitForText(m, 'xAI / Grok configured: Grok · work (active provider unchanged')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep', 'xai-a', 'xai-b'])
      expect(storedProfiles()[1]).toMatchObject({ name: 'Old Grok', model: 'grok-3' })
      expect(storedProfiles()[2]).toMatchObject({ name: 'Grok · work', model: 'grok-4' })
      expect(globalActiveId()).toBe('keep')
      expect(loginIn(harness.storage.data, 'xai')).toMatchObject({
        accessToken: 'oauth-access',
        profileId: 'xai-b',
      })
    } finally {
      await m.dispose()
    }
  })

  test('a keyed xAI profile is not taken over: the login adds its own profile', async () => {
    routeDeviceFlow('https://auth.x.ai')
    seedProfiles([keep, xaiProfile('xai-key', { apiKey: 'xai-static' })], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'xAI / Grok (OAuth)')
      await waitForText(m, 'xAI / Grok configured')
      expect(storedProfiles()).toHaveLength(3)
      expect(storedProfiles()[1]).toMatchObject({
        id: 'xai-key',
        name: 'Old Grok',
        apiKey: 'xai-static',
      })
      const created = storedProfiles()[2]!
      expect(created.apiKey).toBeFalsy()
      expect(loginIn(harness.storage.data, 'xai')?.profileId).toBe(created.id)
    } finally {
      await m.dispose()
    }
  })

  test('a first-run re-login of the already active profile does not re-activate it', async () => {
    routeDeviceFlow('https://auth.x.ai')
    seedProfiles([keep, xaiProfile('xai-old')], { activeId: 'xai-old' })
    const activateSpy = spyOn(providerProfiles, 'setActiveProviderProfile')
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'xAI / Grok (OAuth)')
      await signInAgain(m, 'Old Grok', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'saved',
        activeProfileId: 'xai-old',
      })
      expect(activateSpy).not.toHaveBeenCalled()
      expect(globalActiveId()).toBe('xai-old')
      expect(loginIn(harness.storage.data, 'xai')?.profileId).toBe('xai-old')
    } finally {
      activateSpy.mockRestore()
      await m.dispose()
    }
  })

  test('a profile that cannot be saved stores no session', async () => {
    routeDeviceFlow('https://auth.x.ai')
    const addSpy = spyOn(providerProfiles, 'addProviderProfile').mockReturnValue(null)
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'xAI / Grok (OAuth)')
      await waitForCondition(() => addSpy.mock.calls.length > 0, { label: 'addProviderProfile' })
      const menu = await menuAfterGuard(m)
      expect(menu).not.toContain('xAI / Grok configured')
      expect(addSpy.mock.calls[0]?.[1]).toEqual({ makeActive: false })
      expect(storedProfiles()).toEqual([])
      expect(loginIn(harness.storage.data, 'xai')).toBeUndefined()
    } finally {
      addSpy.mockRestore()
      await m.dispose()
    }
  })

  test('a first-run re-login that cannot be activated stores no session', async () => {
    routeDeviceFlow('https://auth.x.ai')
    seedProfiles([keep, xaiProfile('xai-old')], { activeId: 'keep' })
    const activateSpy = spyOn(providerProfiles, 'setActiveProviderProfile').mockReturnValue(null)
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'xAI / Grok (OAuth)')
      await signInAgain(m, 'Old Grok')
      await waitForCondition(() => activateSpy.mock.calls.length > 0, {
        label: 'setActiveProviderProfile',
      })
      const menu = await menuAfterGuard(m)
      expect(menu).not.toContain('xAI / Grok configured')
      expect(activateSpy).toHaveBeenCalledWith('xai-old')
      expect(m.onDone).not.toHaveBeenCalled()
      expect(globalActiveId()).toBe('keep')
      expect(storedProfiles()[1]).toMatchObject({ id: 'xai-old', name: 'Old Grok' })
      expect(loginIn(harness.storage.data, 'xai')).toBeUndefined()
    } finally {
      activateSpy.mockRestore()
      await m.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Kimi Code device flow
// ---------------------------------------------------------------------------

describe('ProviderManager Kimi Code OAuth re-login and guards', () => {
  test('manage-mode re-login updates the profile the stored session names and keeps the pointer', async () => {
    routeDeviceFlow('https://auth.kimi.com')
    seedProfiles([keep, kimiProfile('kimi-a'), kimiProfile('kimi-b', { name: 'Kimi · work' })], { activeId: 'keep' })
    harness.storage.data = storedLogins({ kimiCode: { accessToken: 'old', profileId: 'kimi-b' } })
    const m = await mountProviderManager()
    try {
      await openKimiOAuth(m)
      await selectRow(m, 'Sign in with web (OAuth)')
      await signInAgain(m, 'Kimi · work')
      await waitForText(m, 'Kimi Code configured: Kimi · work (active provider unchanged')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep', 'kimi-a', 'kimi-b'])
      expect(storedProfiles()[1]).toMatchObject({ name: 'Old Kimi', model: 'kimi-old' })
      expect(storedProfiles()[2]).toMatchObject({
        name: 'Kimi · work',
        model: KIMI_OAUTH_PROVIDER_MODEL,
      })
      expect(globalActiveId()).toBe('keep')
      expect(loginIn(harness.storage.data, 'kimiCode')).toMatchObject({
        accessToken: 'oauth-access',
        profileId: 'kimi-b',
      })
    } finally {
      await m.dispose()
    }
  })

  test('a keyed Kimi profile is not taken over: the login adds its own profile', async () => {
    routeDeviceFlow('https://auth.kimi.com')
    seedProfiles([keep, kimiProfile('kimi-key', { apiKey: 'sk-kimi' })], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openKimiOAuth(m)
      await selectRow(m, 'Sign in with web (OAuth)')
      await waitForText(m, 'Kimi Code configured')
      expect(storedProfiles()).toHaveLength(3)
      expect(storedProfiles()[1]).toMatchObject({ id: 'kimi-key', apiKey: 'sk-kimi' })
      const created = storedProfiles()[2]!
      expect(created.apiKey).toBeFalsy()
      expect(loginIn(harness.storage.data, 'kimiCode')?.profileId).toBe(created.id)
    } finally {
      await m.dispose()
    }
  })

  test('first-run with nothing configured adds and activates the Kimi profile', async () => {
    routeDeviceFlow('https://auth.kimi.com')
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await openKimiOAuth(m, true)
      await selectRow(m, 'Sign in with web (OAuth)', 'k', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      const saved = storedProfiles()[0]!
      expect(saved).toMatchObject({ baseUrl: KIMI_OAUTH_BASE_URL, name: 'Moonshot AI' })
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: saved.id,
        message: 'Kimi Code configured. Claudin switched to it for this session.',
      })
      expect(globalActiveId()).toBe(saved.id)
      expect(loginIn(harness.storage.data, 'kimiCode')?.profileId).toBe(saved.id)
    } finally {
      await m.dispose()
    }
  })

  test('a profile that cannot be saved stores no session', async () => {
    routeDeviceFlow('https://auth.kimi.com')
    const addSpy = spyOn(providerProfiles, 'addProviderProfile').mockReturnValue(null)
    const m = await mountProviderManager()
    try {
      await openKimiOAuth(m)
      await selectRow(m, 'Sign in with web (OAuth)')
      await waitForCondition(() => addSpy.mock.calls.length > 0, { label: 'addProviderProfile' })
      const menu = await menuAfterGuard(m)
      expect(menu).not.toContain('Kimi Code configured')
      expect(storedProfiles()).toEqual([])
      expect(loginIn(harness.storage.data, 'kimiCode')).toBeUndefined()
    } finally {
      addSpy.mockRestore()
      await m.dispose()
    }
  })

  test('a first-run re-login that cannot be activated stores no session', async () => {
    routeDeviceFlow('https://auth.kimi.com')
    seedProfiles([keep, kimiProfile('kimi-old')], { activeId: 'keep' })
    const activateSpy = spyOn(providerProfiles, 'setActiveProviderProfile').mockReturnValue(null)
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await openKimiOAuth(m, true)
      await selectRow(m, 'Sign in with web (OAuth)', 'k')
      await signInAgain(m, 'Old Kimi')
      await waitForCondition(() => activateSpy.mock.calls.length > 0, {
        label: 'setActiveProviderProfile',
      })
      const menu = await menuAfterGuard(m)
      expect(menu).not.toContain('Kimi Code configured')
      expect(activateSpy).toHaveBeenCalledWith('kimi-old')
      expect(m.onDone).not.toHaveBeenCalled()
      expect(globalActiveId()).toBe('keep')
      expect(storedProfiles()[1]).toMatchObject({ id: 'kimi-old', name: 'Old Kimi' })
      expect(loginIn(harness.storage.data, 'kimiCode')).toBeUndefined()
    } finally {
      activateSpy.mockRestore()
      await m.dispose()
    }
  })
})

// ---------------------------------------------------------------------------
// Delete: the credential that goes, and the ones that stay
// ---------------------------------------------------------------------------

async function deleteByName(m: MountedProviderManager, name: string): Promise<string> {
  await waitForText(m, 'Provider manager', 'Delete provider')
  await selectRow(m, 'Delete provider')
  await waitForText(m, 'Delete provider', 'Search providers')
  await focusRow(m, name)
  await confirmRow(m, name)
  return waitForText(m, 'Provider manager', 'Add provider')
}

describe('ProviderManager delete of OAuth profiles', () => {
  test('a Codex profile the stored login does not name keeps the login and the logout entry', async () => {
    seedProfiles([keep, codexProfile('codex', { name: 'Codex OAuth' })], { activeId: 'keep' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'at', accountId: 'acct', profileId: 'someone-else' } })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Log out Codex OAuth')
      const menu = await deleteByName(m, 'Codex OAuth')
      expect(menu).toContain('Provider deleted')
      expect(menu).not.toContain('Warning')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      expect(loginIn(harness.storage.data, 'codex')).toEqual({
        accessToken: 'at',
        accountId: 'acct',
        profileId: 'someone-else',
      })
      expect(menu).toContain('Log out Codex OAuth')
    } finally {
      await m.dispose()
    }
  })

  test('a Kimi OAuth profile the stored session does not name keeps the session', async () => {
    seedProfiles([keep, kimiProfile('kimi', { name: 'Moonshot AI' })], { activeId: 'keep' })
    harness.storage.data = storedLogins({ kimiCode: { accessToken: 'k', profileId: 'someone-else' } })
    const m = await mountProviderManager()
    try {
      await deleteByName(m, 'Moonshot AI')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      expect(loginIn(harness.storage.data, 'kimiCode')).toEqual({
        accessToken: 'k',
        profileId: 'someone-else',
      })
    } finally {
      await m.dispose()
    }
  })

  test('the other account of the same provider keeps its login', async () => {
    seedProfiles([keep, xaiProfile('xai-a', { name: 'Grok · work' }), xaiProfile('xai-b', { name: 'Grok · home' })], {
      activeId: 'keep',
    })
    harness.storage.data = {
      accounts: {
        'xai-a': { kind: 'xai', credentials: { accessToken: 'work' } },
        'xai-b': { kind: 'xai', credentials: { accessToken: 'home' } },
        codex: { kind: 'codex', credentials: { accessToken: 'c' } },
      },
    }
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'Grok · work')
      expect(menu).toContain('Provider deleted')
      expect(menu).not.toContain('Warning')
      expect(Object.keys(harness.storage.data?.accounts ?? {})).toEqual(['xai-b', 'codex'])
    } finally {
      await m.dispose()
    }
  })

  test('deleting the active Kimi OAuth profile clears its session and moves the session model', async () => {
    seedProfiles([kimiProfile('kimi', { name: 'Moonshot AI' }), keep], { activeId: 'kimi' })
    harness.storage.data = storedLogins({ kimiCode: { accessToken: 'k', profileId: 'kimi' } })
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, 'Moonshot AI')
      expect(menu).toContain('Provider deleted')
      expect(loginIn(harness.storage.data, 'kimiCode')).toBeUndefined()
      expect(globalActiveId()).toBe('keep')
      expect(modelChanges(m)).toEqual(['keep-1'])
    } finally {
      await m.dispose()
    }
  })

  test('the stored Codex login goes with its profile even when another profile is active', async () => {
    seedProfiles([keep, codexProfile('codex', { name: 'Codex OAuth' })], { activeId: 'keep' })
    harness.storage.data = storedLogins({ codex: { accessToken: 'at', accountId: 'acct', profileId: 'codex' }, xai: { accessToken: 'x', profileId: 'xai' } })
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Log out Codex OAuth')
      const menu = await deleteByName(m, 'Codex OAuth')
      expect(loginIn(harness.storage.data, 'codex')).toBeUndefined()
      expect(loginIn(harness.storage.data, 'xai')).toEqual({ accessToken: 'x', profileId: 'xai' })
      expect(globalActiveId()).toBe('keep')
      expect(modelChanges(m)).toEqual([])
      await waitForCondition(() => !m.frame().includes('Log out Codex OAuth'))
      expect(menu).toContain('Provider deleted')
    } finally {
      await m.dispose()
    }
  })
})
