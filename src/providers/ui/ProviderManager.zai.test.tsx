// ProviderManager — the Z.AI row: its sign-in choice, what the Z.ai login's
// `onConfigured` does to the profiles, the active pointer and the secure store,
// and the delete that must take the session only with its own profile. The
// API-key preset sits on the same URL as the login's profile, so every case
// that could confuse the two is here.
//
// The login runs for real against the harness fetch routes: init, a poll that
// is ready at once, the account hops and the access token.

import { describe, expect, spyOn, test } from 'bun:test'

import * as providerProfiles from 'src/providers/presets/providerProfiles.js'

import {
  confirmRow,
  focusRow,
  globalActiveId,
  jsonResponse,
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
  ZAI_OAUTH_BASE_URL,
  ZAI_OAUTH_PROVIDER_MODEL,
} from 'src/providers/ui/providerManagerConstants.js'
import { loginIn, storedLogins } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'

const harness = useProviderManagerHarness()

function routeZaiLogin(): void {
  harness.routes.push(url => {
    const { origin, pathname } = new URL(url)
    if (origin === 'https://zcode.z.ai' && pathname === '/api/v1/oauth/cli/init') {
      return jsonResponse({
        code: 0,
        data: {
          flow_id: 'flow-1',
          authorize_url: 'https://chat.z.ai/api/oauth/authorize?state=s',
          expires_at: Math.floor(Date.now() / 1000) + 300,
          poll_interval_sec: 1,
        },
      })
    }
    if (origin === 'https://zcode.z.ai' && pathname === '/api/v1/oauth/cli/poll/flow-1') {
      return jsonResponse({
        code: 0,
        data: { status: 'ready', user: { user_id: 'u1', email: 'dev@z.test' }, zai: { access_token: 'zai-access' } },
      })
    }
    if (origin !== 'https://api.z.ai') return undefined
    if (pathname === '/api/auth/z/login') {
      return jsonResponse({ code: 200, data: { access_token: 'business', expires_in: 15_552_000 }, success: true })
    }
    if (pathname === '/api/biz/customer/getCustomerInfo') {
      return jsonResponse({
        code: 200,
        data: { organizations: [{ organizationId: 'org-1', projects: [{ projectId: 'proj-1' }] }] },
      })
    }
    if (pathname.endsWith('/api_keys')) {
      return jsonResponse({ code: 200, data: [{ name: 'zcode-api-key', apiKey: 'key-1' }] })
    }
    if (pathname.endsWith('/access_tokens')) {
      return jsonResponse({ code: 200, data: { enabled: true, accessToken: 'access-1', expiresIn: 18_000 } })
    }
    return undefined
  })
}

const keep = profile('keep', { name: 'Keeper', model: 'keep-1' })
const zaiLogin = (id: string, overrides: Parameters<typeof profile>[1] = {}) =>
  profile(id, {
    name: 'Old Z.AI login',
    baseUrl: ZAI_OAUTH_BASE_URL,
    model: 'glm-old',
    apiKey: undefined,
    ...overrides,
  })
const zaiKey = (id: string) =>
  profile(id, { name: 'Z.AI key', baseUrl: ZAI_OAUTH_BASE_URL, model: 'glm-5.2', apiKey: 'zai-static' })

const SESSION = {
  businessToken: 'b',
  businessExpiresAt: Date.now() + 86_400_000,
  organizationId: 'org',
  projectId: 'proj',
  apiKeyId: 'key',
  accessToken: 'a',
  expiresAt: Date.now() + 3_600_000,
}

async function openZaiChoice(m: MountedProviderManager, first = false): Promise<void> {
  if (first) await waitForText(m, 'Set up provider')
  else await openPresetList(m)
  await selectRow(m, 'Z.AI (GLM Coding Plan)')
  await waitForText(m, 'Z.AI — choose authentication')
}

describe('ProviderManager Z.AI sign-in choice', () => {
  test('the API key choice opens the preset form, Back returns to the presets', async () => {
    const m = await mountProviderManager()
    try {
      await openZaiChoice(m)
      await selectRow(m, 'Back')
      await waitForText(m, 'Choose provider preset')
      await selectRow(m, 'Z.AI (GLM Coding Plan)')
      await waitForText(m, 'Z.AI — choose authentication')
      await selectRow(m, 'Use API key')
      const form = await waitForText(m, 'Create provider profile', 'Step 1 of 4')
      expect(form).toContain('Z.AI (GLM Coding Plan)')
    } finally {
      await m.dispose()
    }
  })
})

describe('ProviderManager Z.ai login', () => {
  test('manage mode adds a keyless inactive profile and stores the session under its id', async () => {
    routeZaiLogin()
    seedProfiles([keep], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openZaiChoice(m)
      await selectRow(m, 'Log in with Z.ai (browser)')
      await waitForText(m, 'Z.AI Coding Plan configured as dev@z.test: Z.AI (GLM Coding Plan) (active provider unchanged')
      const created = storedProfiles()[1]!
      expect(created).toMatchObject({
        name: 'Z.AI (GLM Coding Plan)',
        baseUrl: ZAI_OAUTH_BASE_URL,
        model: ZAI_OAUTH_PROVIDER_MODEL,
      })
      expect(created.apiKey).toBeFalsy()
      expect(globalActiveId()).toBe('keep')
      expect(loginIn(harness.storage.data, 'zaiCodingPlan')).toMatchObject({
        businessToken: 'business',
        apiKeyId: 'key-1',
        accessToken: 'access-1',
        profileId: created.id,
      })
    } finally {
      await m.dispose()
    }
  })

  test('a re-login updates the login profile the stored session names', async () => {
    routeZaiLogin()
    seedProfiles([keep, zaiLogin('zai-a'), zaiLogin('zai-b', { name: 'Z.AI · work' })], { activeId: 'keep' })
    harness.storage.data = storedLogins({ zaiCodingPlan: { ...SESSION, profileId: 'zai-b' } })
    const m = await mountProviderManager()
    try {
      await openZaiChoice(m)
      await selectRow(m, 'Log in with Z.ai (browser)')
      await signInAgain(m, 'Z.AI · work')
      await waitForText(m, 'Z.AI Coding Plan configured')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep', 'zai-a', 'zai-b'])
      expect(storedProfiles()[1]).toMatchObject({ name: 'Old Z.AI login', model: 'glm-old' })
      expect(storedProfiles()[2]).toMatchObject({ name: 'Z.AI · work', model: ZAI_OAUTH_PROVIDER_MODEL })
      expect(loginIn(harness.storage.data, 'zaiCodingPlan')).toMatchObject({ accessToken: 'access-1', profileId: 'zai-b' })
    } finally {
      await m.dispose()
    }
  })

  test('the API-key profile on the same URL is never taken over, even when the session names it', async () => {
    routeZaiLogin()
    seedProfiles([keep, zaiKey('zai-key')], { activeId: 'keep' })
    harness.storage.data = storedLogins({ zaiCodingPlan: { ...SESSION, profileId: 'zai-key' } })
    const m = await mountProviderManager()
    try {
      await openZaiChoice(m)
      await selectRow(m, 'Log in with Z.ai (browser)')
      await waitForText(m, 'Z.AI Coding Plan configured')
      expect(storedProfiles()).toHaveLength(3)
      expect(storedProfiles()[1]).toMatchObject({ id: 'zai-key', apiKey: 'zai-static', model: 'glm-5.2' })
      const created = storedProfiles()[2]!
      expect(created.apiKey).toBeFalsy()
      expect(harness.storage.data?.accounts?.[created.id]).toMatchObject({ kind: 'zaiCodingPlan', credentials: { accessToken: 'access-1' } })
    } finally {
      await m.dispose()
    }
  })

  test('first-run adds and activates the login profile and finishes', async () => {
    routeZaiLogin()
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await openZaiChoice(m, true)
      await selectRow(m, 'Log in with Z.ai (browser)', 'j', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      const saved = storedProfiles()[0]!
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: saved.id,
        message: 'Z.AI Coding Plan configured as dev@z.test. Claudin switched to it for this session.',
      })
      expect(globalActiveId()).toBe(saved.id)
      expect(loginIn(harness.storage.data, 'zaiCodingPlan')?.profileId).toBe(saved.id)
    } finally {
      await m.dispose()
    }
  })

  test('a profile that cannot be saved stores no session', async () => {
    routeZaiLogin()
    const addSpy = spyOn(providerProfiles, 'addProviderProfile').mockReturnValue(null)
    const m = await mountProviderManager()
    try {
      await openZaiChoice(m)
      await selectRow(m, 'Log in with Z.ai (browser)')
      await waitForCondition(() => addSpy.mock.calls.length > 0, { label: 'addProviderProfile' })
      const menu = await waitForText(m, 'Provider manager', 'Add provider')
      expect(menu).not.toContain('Z.AI Coding Plan configured')
      expect(storedProfiles()).toEqual([])
      expect(loginIn(harness.storage.data, 'zaiCodingPlan')).toBeUndefined()
    } finally {
      addSpy.mockRestore()
      await m.dispose()
    }
  })

  test('a first-run re-login that cannot be activated stores no session', async () => {
    routeZaiLogin()
    seedProfiles([keep, zaiLogin('zai-old')], { activeId: 'keep' })
    const activateSpy = spyOn(providerProfiles, 'setActiveProviderProfile').mockReturnValue(null)
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await openZaiChoice(m, true)
      await selectRow(m, 'Log in with Z.ai (browser)')
      await signInAgain(m, 'Old Z.AI login')
      await waitForCondition(() => activateSpy.mock.calls.length > 0, { label: 'setActiveProviderProfile' })
      const menu = await waitForText(m, 'Provider manager', 'Add provider')
      expect(menu).not.toContain('Z.AI Coding Plan configured')
      expect(globalActiveId()).toBe('keep')
      expect(activateSpy).toHaveBeenCalledWith('zai-old')
      expect(m.onDone).not.toHaveBeenCalled()
      expect(loginIn(harness.storage.data, 'zaiCodingPlan')).toBeUndefined()
    } finally {
      activateSpy.mockRestore()
      await m.dispose()
    }
  })

  test('a session the vault refuses is reported and the menu comes back', async () => {
    routeZaiLogin()
    seedProfiles([keep], { activeId: 'keep' })
    harness.storage.data = { zaiDeviceMid: 'mid' }
    harness.storage.failUpdates = 'vault locked'
    const m = await mountProviderManager()
    try {
      await openZaiChoice(m)
      await selectRow(m, 'Log in with Z.ai (browser)')
      const menu = await waitForText(m, 'Provider manager', 'vault locked')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      expect(menu).not.toContain('Z.AI Coding Plan configured')
      expect(harness.storage.data).toEqual({ zaiDeviceMid: 'mid' })
    } finally {
      await m.dispose()
    }
  })

  test('a login that fails shows why and stores nothing', async () => {
    harness.routes.push(url =>
      url.endsWith('/oauth/cli/init') ? jsonResponse({ code: 3001, msg: 'provider not supported' }) : undefined,
    )
    const m = await mountProviderManager()
    try {
      await openZaiChoice(m)
      await selectRow(m, 'Log in with Z.ai (browser)')
      await waitForText(m, 'Z.ai login failed', 'provider not supported')
      expect(storedProfiles()).toEqual([])
      expect(loginIn(harness.storage.data, 'zaiCodingPlan')).toBeUndefined()
    } finally {
      await m.dispose()
    }
  })
})

async function deleteByName(m: MountedProviderManager, name: string): Promise<void> {
  await waitForText(m, 'Provider manager', 'Delete provider')
  await selectRow(m, 'Delete provider')
  await waitForText(m, 'Delete provider', 'Search providers')
  await focusRow(m, name)
  await confirmRow(m, name)
  await waitForText(m, 'Provider manager', 'Add provider')
}

describe('ProviderManager delete of Z.AI profiles', () => {
  test('deleting the login profile clears the session', async () => {
    seedProfiles([keep, zaiLogin('zai', { name: 'Z.AI login' })], { activeId: 'keep' })
    harness.storage.data = { zaiDeviceMid: 'mid', ...storedLogins({ zaiCodingPlan: { ...SESSION, profileId: 'zai' } }) }
    const m = await mountProviderManager()
    try {
      await deleteByName(m, 'Z.AI login')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      expect(harness.storage.data).toEqual({ zaiDeviceMid: 'mid', accounts: {} })
    } finally {
      await m.dispose()
    }
  })

  test('deleting the API-key profile keeps the session of the login profile', async () => {
    seedProfiles([keep, zaiKey('zai-key'), zaiLogin('zai')], { activeId: 'keep' })
    harness.storage.data = storedLogins({ zaiCodingPlan: { ...SESSION, profileId: 'zai' } })
    const m = await mountProviderManager()
    try {
      await deleteByName(m, 'Z.AI key')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep', 'zai'])
      expect(loginIn(harness.storage.data, 'zaiCodingPlan')?.profileId).toBe('zai')
    } finally {
      await m.dispose()
    }
  })
})
