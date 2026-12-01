// ProviderManager — the Google Antigravity sign-in: the profile it creates or
// updates, whether it activates, the login it stores under the profile id, and
// what deleting that profile does to the stored login.
//
// The browser sign-in is `AntigravityOAuthService.prototype.startOAuthFlow`,
// and the account lookup with the new tokens is the codeAssist module's
// `loadAntigravityLogin`, both spied (an ESM namespace spy reaches the hook's
// own import). The agy HTTP client is spied too and fails the test if
// anything reaches it, so no request leaves the process. Profiles and the
// secure store are the harness's.
//
// The OAuth client: an env pair is set before each test, so the cases that
// are not about it go straight to the browser; the client-step cases clear it.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import type { AntigravityCredentialBlob } from 'src/providers/oauth/antigravityCredentials.js'
import { AntigravityOAuthService } from 'src/providers/oauth/antigravityOAuth.js'
import type { AntigravityOAuthClient } from 'src/providers/oauth/antigravityOAuthShared.js'
import * as antigravityHttp from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'
import * as providerProfiles from 'src/providers/presets/providerProfiles.js'
import * as codeAssist from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import { ANTIGRAVITY_BASE_URL } from 'src/providers/shims/gemini/antigravity/identity.js'
import {
  confirmRow,
  flatten,
  focusRow,
  globalActiveId,
  type MountedProviderManager,
  mountProviderManager,
  openPresetList,
  pressEscUntil,
  profile,
  replaceInput,
  seedProfiles,
  selectRow,
  storedProfiles,
  submitStep,
  useProviderManagerHarness,
  waitForCondition,
  waitForFrame,
  waitForText,
} from 'src/providers/ui/__testutils__/providerManagerHarness.js'
import {
  ANTIGRAVITY_PROVIDER_MODEL,
  ANTIGRAVITY_PROVIDER_NAME,
} from 'src/providers/ui/providerManagerConstants.js'

const harness = useProviderManagerHarness()

const has = (text: string) => (frame: string) => flatten(frame).includes(text)

const AUTH_URL = 'https://accounts.google.test/o/oauth2/auth?state=s'
const LOGIN: AntigravityCredentialBlob = {
  accessToken: 'ya29.access',
  refreshToken: '1//refresh',
  expiresAt: 1_900_000_000_000,
  email: 'dev@example.test',
}
const ACCOUNT: codeAssist.AntigravityAccount = {
  project: 'aicode-consumers',
  tierId: 'free-tier',
  tierName: 'Antigravity Free',
}
const SIGN_IN = 'Sign in with Google (Antigravity)'
const CLIENT_KEYS = ['ANTIGRAVITY_OAUTH_CLIENT_ID', 'ANTIGRAVITY_OAUTH_CLIENT_SECRET'] as const
const ENV_CLIENT: AntigravityOAuthClient = { clientId: 'env-id.apps.googleusercontent.com', clientSecret: 'env-secret' }
const PROFILE_CLIENT: AntigravityOAuthClient = { clientId: 'profile-id.apps.googleusercontent.com', clientSecret: 'profile-secret' }
const savedClientEnv = CLIENT_KEYS.map(key => [key, process.env[key]] as const)

let login: AntigravityCredentialBlob = LOGIN
let defaultModel: string | undefined
let beforeAccount: () => void = () => {}
let clients: AntigravityOAuthClient[] = []
let startSpy: ReturnType<typeof spyOn<AntigravityOAuthService, 'startOAuthFlow'>>
let loadSpy: ReturnType<typeof spyOn<typeof codeAssist, 'loadAntigravityLogin'>>
let httpSpy: ReturnType<typeof spyOn<typeof antigravityHttp, 'antigravityFetch'>>

beforeEach(() => {
  login = LOGIN
  defaultModel = undefined
  beforeAccount = () => {}
  clients = []
  process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = ENV_CLIENT.clientId
  process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = ENV_CLIENT.clientSecret
  startSpy = spyOn(AntigravityOAuthService.prototype, 'startOAuthFlow').mockImplementation(async (openUrl, client) => {
    clients.push(client)
    await openUrl(AUTH_URL)
    return { ...login }
  })
  loadSpy = spyOn(codeAssist, 'loadAntigravityLogin').mockImplementation(async () => {
    beforeAccount()
    return { ...ACCOUNT, ...(defaultModel && { defaultModel }) }
  })
  httpSpy = spyOn(antigravityHttp, 'antigravityFetch').mockImplementation(async req => {
    throw new Error(`unexpected Antigravity request in ProviderManager.antigravity.test: ${req.url}`)
  })
})

afterEach(() => {
  // Restored before the check, so a failing test does not leave its spies on
  // the modules for the files after it.
  const reachedHttp = httpSpy.mock.calls.length
  startSpy.mockRestore()
  loadSpy.mockRestore()
  httpSpy.mockRestore()
  for (const [key, value] of savedClientEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  expect(reachedHttp).toBe(0)
})

async function openAntigravityFromMenu(m: MountedProviderManager): Promise<void> {
  await openPresetList(m)
  await selectRow(m, 'Google')
  await waitForText(m, 'Google — choose authentication', SIGN_IN)
}

const antigravity = (id: string, overrides: Parameters<typeof profile>[1] = {}) =>
  profile(id, {
    name: ANTIGRAVITY_PROVIDER_NAME,
    provider: 'gemini',
    baseUrl: ANTIGRAVITY_BASE_URL,
    model: ANTIGRAVITY_PROVIDER_MODEL,
    apiKey: undefined,
    ...overrides,
  })
const keep = profile('keep', { name: 'Keeper' })

describe('ProviderManager Google Antigravity sign-in', () => {
  test('first-run creates the Antigravity profile, activates it and stores the login under its id', async () => {
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Google')
      await waitForText(m, 'Google — choose authentication', SIGN_IN)
      await selectRow(m, SIGN_IN, 'j', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      const saved = storedProfiles()
      expect(saved).toHaveLength(1)
      expect(saved[0]).toMatchObject({
        provider: 'gemini',
        name: ANTIGRAVITY_PROVIDER_NAME,
        baseUrl: ANTIGRAVITY_BASE_URL,
        model: ANTIGRAVITY_PROVIDER_MODEL,
      })
      expect(saved[0]?.apiKey).toBeFalsy()
      expect(m.onDone.mock.calls[0]?.[0]).toEqual({
        action: 'saved',
        activeProfileId: saved[0]!.id,
        message: 'Google Antigravity configured as dev@example.test. Claudin switched to it for this session.',
      })
      expect(globalActiveId()).toBe(saved[0]!.id)
      expect(harness.storage.data?.antigravity).toMatchObject({
        accessToken: LOGIN.accessToken,
        refreshToken: LOGIN.refreshToken,
        email: LOGIN.email,
        project: ACCOUNT.project,
        tierName: ACCOUNT.tierName,
        profileId: saved[0]!.id,
      })
      // One sign-in: the screen does not restart the flow while it waits.
      expect(startSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(loadSpy.mock.calls[0]?.[0]).toEqual(LOGIN)
    } finally {
      await m.dispose()
    }
  })

  test("a new profile starts on the default of the account's list", async () => {
    defaultModel = 'gemini-3.8-flash'
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Google')
      await waitForText(m, 'Google — choose authentication', SIGN_IN)
      await selectRow(m, SIGN_IN, 'j', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      expect(storedProfiles()[0]?.model).toBe('gemini-3.8-flash')
      // The list's default is the profile's, not part of the stored login.
      expect(harness.storage.data?.antigravity).not.toHaveProperty('defaultModel')
    } finally {
      await m.dispose()
    }
  })

  test('manage mode creates the profile without activating it', async () => {
    seedProfiles([keep], { activeId: 'keep' })
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      const menu = await waitForText(
        m,
        'Google Antigravity configured as dev@example.test: Google Antigravity (active provider unchanged — activate it from "Set active provider")',
      )
      expect(menu).toContain('Add provider')
      const created = storedProfiles().find(p => p.baseUrl === ANTIGRAVITY_BASE_URL)!
      expect(created).toMatchObject({ provider: 'gemini', name: ANTIGRAVITY_PROVIDER_NAME, model: ANTIGRAVITY_PROVIDER_MODEL })
      // The env pair signed in, so the profile keeps it: it is the login's client from now on.
      expect(clients).toEqual([ENV_CLIENT])
      expect(created.extras).toEqual({ oauthClientId: ENV_CLIENT.clientId, oauthClientSecret: ENV_CLIENT.clientSecret })
      expect(globalActiveId()).toBe('keep')
      expect(harness.storage.data?.antigravity?.profileId).toBe(created.id)
      expect(m.onDone).not.toHaveBeenCalled()
    } finally {
      await m.dispose()
    }
  })

  test('a login without an e-mail leaves the account out of the message', async () => {
    const { email: _omit, ...withoutEmail } = LOGIN
    login = withoutEmail
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      const menu = await waitForText(m, 'Google Antigravity configured: Google Antigravity (active provider unchanged')
      expect(menu).not.toContain('configured as')
    } finally {
      await m.dispose()
    }
  })

  test('first-run re-login updates the profile the stored login names and activates it', async () => {
    seedProfiles([keep, antigravity('ag-old', { name: 'Old Antigravity', model: 'gemini-old' })], {
      activeId: 'keep',
    })
    harness.storage.data = { antigravity: { accessToken: 'old-token', profileId: 'ag-old' } }
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Google')
      await waitForText(m, 'Google — choose authentication', SIGN_IN)
      await selectRow(m, SIGN_IN, 'j', () => m.onDone.mock.calls.length > 0)
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({ action: 'saved', activeProfileId: 'ag-old' })
      expect(storedProfiles().map(p => p.id)).toEqual(['keep', 'ag-old'])
      expect(storedProfiles()[1]).toMatchObject({ name: ANTIGRAVITY_PROVIDER_NAME, model: ANTIGRAVITY_PROVIDER_MODEL })
      expect(globalActiveId()).toBe('ag-old')
      expect(harness.storage.data?.antigravity).toMatchObject({ accessToken: LOGIN.accessToken, profileId: 'ag-old' })
    } finally {
      await m.dispose()
    }
  })

  test('manage-mode re-login updates the existing profile and leaves the active one alone', async () => {
    seedProfiles([keep, antigravity('ag-old', { name: 'Old Antigravity' })], { activeId: 'keep' })
    harness.storage.data = { antigravity: { accessToken: 'old-token', profileId: 'ag-old' } }
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      await waitForText(m, 'Google Antigravity configured as dev@example.test: Google Antigravity')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep', 'ag-old'])
      expect(storedProfiles()[1]?.name).toBe(ANTIGRAVITY_PROVIDER_NAME)
      expect(globalActiveId()).toBe('keep')
      expect(harness.storage.data?.antigravity?.profileId).toBe('ag-old')
    } finally {
      await m.dispose()
    }
  })

  test("a re-login signs in with its profile's pair over the env pair, and keeps the profile's other extras", async () => {
    const extras = {
      oauthClientId: PROFILE_CLIENT.clientId,
      oauthClientSecret: PROFILE_CLIENT.clientSecret,
      customHeaders: { 'x-team': 'core' },
    }
    seedProfiles([keep, antigravity('ag-old', { extras })], { activeId: 'keep' })
    harness.storage.data = { antigravity: { accessToken: 'old-token', profileId: 'ag-old' } }
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      await waitForText(m, 'Google Antigravity configured as dev@example.test: Google Antigravity')
      expect(clients).toEqual([PROFILE_CLIENT])
      expect(storedProfiles()[1]).toMatchObject({ id: 'ag-old', extras })
    } finally {
      await m.dispose()
    }
  })

  test('with no client in the profile or the env, the sign-in asks for it and keeps the typed pair', async () => {
    for (const key of CLIENT_KEYS) delete process.env[key]
    const typed: AntigravityOAuthClient = {
      clientId: '1071006060591-typed.apps.googleusercontent.com',
      clientSecret: 'typed-secret',
    }
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      await waitForText(m, 'Step 1 of 2: Client ID')
      expect(clients).toEqual([])
      await replaceInput(m, typed.clientId)
      await submitStep(m, has('Step 1 of 2: Client ID'), has('Step 2 of 2: Client secret'), 'secret step')
      m.stdin.write(typed.clientSecret)
      const masked = await waitForFrame(m, has('******'), 'masked secret')
      expect(flatten(masked)).not.toContain(typed.clientSecret)
      await submitStep(m, has('Step 2 of 2: Client secret'), has('Google Antigravity configured'), 'configured')
      expect(clients).toEqual([typed])
      const created = storedProfiles().find(p => p.baseUrl === ANTIGRAVITY_BASE_URL)!
      expect(created.extras).toEqual({ oauthClientId: typed.clientId, oauthClientSecret: typed.clientSecret })
      expect(harness.storage.data?.antigravity?.profileId).toBe(created.id)
    } finally {
      await m.dispose()
    }
  })

  test('Esc on the client step returns to the Google choices without signing in', async () => {
    for (const key of CLIENT_KEYS) delete process.env[key]
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      await waitForText(m, 'Step 1 of 2: Client ID')
      await pressEscUntil(m, has('Google — choose authentication'))
      expect(clients).toEqual([])
      expect(storedProfiles()).toEqual([])
    } finally {
      await m.dispose()
    }
  })

  test('editing the Antigravity profile keeps its OAuth client, which the form does not show', async () => {
    const extras = { oauthClientId: PROFILE_CLIENT.clientId, oauthClientSecret: PROFILE_CLIENT.clientSecret }
    seedProfiles([keep, antigravity('ag', { extras })], { activeId: 'keep' })
    const step = (n: number) => has(`Step ${n} of 4`)
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Edit provider')
      await waitForText(m, 'Edit provider', ANTIGRAVITY_PROVIDER_NAME)
      await selectRow(m, ANTIGRAVITY_PROVIDER_NAME)
      await waitForText(m, 'Edit provider profile', 'Step 1 of 4')
      await replaceInput(m, 'Antigravity Renamed')
      await submitStep(m, has('Antigravity Renamed'), step(2))
      await submitStep(m, step(2), step(3))
      // A Gemini base URL goes to discovery, which Antigravity's host does not serve.
      await submitStep(m, step(3), has('Choose a model'))
      await selectRow(m, 'Enter manually')
      await waitForText(m, 'Step 4 of 4')
      await submitStep(m, step(4), has('Updated provider: Antigravity Renamed'))
      expect(storedProfiles()[1]).toMatchObject({ id: 'ag', name: 'Antigravity Renamed', extras })
    } finally {
      await m.dispose()
    }
  })

  test('a stored login naming a non-Antigravity profile adds a new profile instead', async () => {
    seedProfiles([keep], { activeId: 'keep' })
    harness.storage.data = { antigravity: { accessToken: 'old-token', profileId: 'keep' } }
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      await waitForText(m, 'Google Antigravity configured as dev@example.test')
      expect(storedProfiles()).toHaveLength(2)
      expect(storedProfiles()[0]).toMatchObject({ id: 'keep', name: 'Keeper' })
      const created = storedProfiles()[1]!
      expect(created.baseUrl).toBe(ANTIGRAVITY_BASE_URL)
      expect(harness.storage.data?.antigravity?.profileId).toBe(created.id)
    } finally {
      await m.dispose()
    }
  })

  test('a store that refuses the final save keeps the profile but not the profile id', async () => {
    // The hook's save succeeds; the store breaks as the profile is written,
    // so ProviderManager's save with the profile id is the one refused.
    const addProfile = providerProfiles.addProviderProfile
    const addSpy = spyOn(providerProfiles, 'addProviderProfile').mockImplementation((...args) => {
      harness.storage.failUpdates = 'vault offline'
      return addProfile(...args)
    })
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      await waitForCondition(() => storedProfiles().length > 0, { label: 'profile saved' })
      const menu = await waitForText(m, 'Provider manager', 'Add provider')
      // The warning becomes errorMessage, which the menu never shows.
      expect(menu).not.toContain('vault offline')
      expect(menu).not.toContain('Google Antigravity configured')
      expect(storedProfiles()[0]?.baseUrl).toBe(ANTIGRAVITY_BASE_URL)
      expect(harness.storage.data?.antigravity?.accessToken).toBe(LOGIN.accessToken)
      expect(harness.storage.data?.antigravity?.profileId).toBeUndefined()
    } finally {
      addSpy.mockRestore()
      await m.dispose()
    }
  })

  // The two guards below cannot be reached with real profiles (the profile was
  // just found or written), so the store functions are spied to refuse.
  test('a profile that cannot be saved returns to the menu and stores no profile id', async () => {
    const addSpy = spyOn(providerProfiles, 'addProviderProfile').mockReturnValue(null)
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      await waitForCondition(() => addSpy.mock.calls.length > 0, { label: 'addProviderProfile' })
      const menu = await waitForText(m, 'Provider manager', 'Add provider')
      expect(menu).not.toContain('Google Antigravity configured')
      expect(storedProfiles()).toEqual([])
      expect(addSpy.mock.calls[0]?.[1]).toEqual({ makeActive: false })
      // The hook's own save already ran; ProviderManager's, with the id, did not.
      expect(harness.storage.data?.antigravity?.accessToken).toBe(LOGIN.accessToken)
      expect(harness.storage.data?.antigravity?.profileId).toBeUndefined()
    } finally {
      addSpy.mockRestore()
      await m.dispose()
    }
  })

  test('a first-run re-login that cannot be activated lands on the manage menu and stores no new login', async () => {
    seedProfiles([keep, antigravity('ag-old')], { activeId: 'keep' })
    harness.storage.data = { antigravity: { accessToken: 'old-token', profileId: 'ag-old' } }
    const activateSpy = spyOn(providerProfiles, 'setActiveProviderProfile').mockReturnValue(null)
    const m = await mountProviderManager({ mode: 'first-run' })
    try {
      await waitForText(m, 'Set up provider')
      await selectRow(m, 'Google')
      await waitForText(m, 'Google — choose authentication', SIGN_IN)
      await selectRow(m, SIGN_IN)
      await waitForCondition(() => activateSpy.mock.calls.length > 0, { label: 'setActiveProviderProfile' })
      // Pinned as written: returnToMenu sends first-run to the manage menu.
      const menu = await waitForText(m, 'Provider manager', 'Add provider')
      expect(menu).not.toContain('Google Antigravity configured')
      expect(activateSpy).toHaveBeenCalledWith('ag-old')
      expect(m.onDone).not.toHaveBeenCalled()
      expect(globalActiveId()).toBe('keep')
      // The profile was updated before the activation failed.
      expect(storedProfiles()[1]).toMatchObject({ id: 'ag-old', name: ANTIGRAVITY_PROVIDER_NAME })
      // ProviderManager's save never ran; the hook's own saves did, so the
      // new tokens sit under the old profile id.
      expect(harness.storage.data?.antigravity).toMatchObject({
        accessToken: LOGIN.accessToken,
        project: ACCOUNT.project,
        profileId: 'ag-old',
      })
    } finally {
      activateSpy.mockRestore()
      await m.dispose()
    }
  })

  test('an account with no project shows the failure screen, and Back returns to the Google choices', async () => {
    loadSpy.mockImplementation(async () => {
      throw new codeAssist.AntigravityAuthError('This Google account has no Antigravity project yet.')
    })
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      await waitForText(m, 'Antigravity sign-in failed', 'This Google account has no Antigravity project yet.')
      expect(storedProfiles()).toEqual([])
      await selectRow(m, 'Back')
      await waitForText(m, 'Google — choose authentication')
    } finally {
      await m.dispose()
    }
  })

  test('Esc while waiting returns to the Google choices', async () => {
    startSpy.mockImplementation(async openUrl => {
      await openUrl(AUTH_URL)
      return new Promise<AntigravityCredentialBlob>(() => {})
    })
    const m = await mountProviderManager()
    try {
      await openAntigravityFromMenu(m)
      await selectRow(m, SIGN_IN)
      await waitForText(m, 'Finish the Google sign-in')
      await pressEscUntil(m, has('Google — choose authentication'))
      expect(storedProfiles()).toEqual([])
    } finally {
      await m.dispose()
    }
  })
})

async function deleteByName(m: MountedProviderManager, name: string): Promise<string> {
  await waitForText(m, 'Provider manager', 'Delete provider')
  await selectRow(m, 'Delete provider')
  await waitForText(m, 'Delete provider', 'Search providers')
  await focusRow(m, name)
  await confirmRow(m, name)
  return waitForText(m, 'Provider manager', 'Add provider')
}

describe('ProviderManager delete of the Antigravity profile', () => {
  test('the profile the stored login names takes the login with it', async () => {
    seedProfiles([keep, antigravity('ag')], { activeId: 'keep' })
    harness.storage.data = {
      antigravity: { accessToken: 'a', refreshToken: 'r', profileId: 'ag' },
      xai: { accessToken: 'x', profileId: 'xai' },
    }
    const m = await mountProviderManager()
    try {
      const menu = await deleteByName(m, ANTIGRAVITY_PROVIDER_NAME)
      expect(menu).toContain('Provider deleted')
      expect(menu).not.toContain('Warning')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      expect(harness.storage.data?.antigravity).toBeUndefined()
      expect(harness.storage.data?.xai).toEqual({ accessToken: 'x', profileId: 'xai' })
    } finally {
      await m.dispose()
    }
  })

  test('a profile the stored login does not name keeps the login', async () => {
    seedProfiles([keep, antigravity('ag')], { activeId: 'keep' })
    harness.storage.data = { antigravity: { accessToken: 'a', profileId: 'someone-else' } }
    const m = await mountProviderManager()
    try {
      await deleteByName(m, ANTIGRAVITY_PROVIDER_NAME)
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      expect(harness.storage.data?.antigravity).toEqual({ accessToken: 'a', profileId: 'someone-else' })
    } finally {
      await m.dispose()
    }
  })

  test('a plain Gemini profile the login names keeps the login', async () => {
    // Same provider tag; only the base URL tells it from Antigravity.
    const gemini = profile('doomed', {
      name: 'Doomed',
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3.8-flash',
    })
    seedProfiles([keep, gemini], { activeId: 'keep' })
    harness.storage.data = { antigravity: { accessToken: 'a', profileId: 'doomed' } }
    const m = await mountProviderManager()
    try {
      await deleteByName(m, 'Doomed')
      expect(harness.storage.data?.antigravity).toEqual({ accessToken: 'a', profileId: 'doomed' })
    } finally {
      await m.dispose()
    }
  })

  test('a store that refuses the clear turns it into a warning', async () => {
    seedProfiles([keep, antigravity('ag')], { activeId: 'keep' })
    harness.storage.data = { antigravity: { accessToken: 'a', profileId: 'ag' } }
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager', 'Delete provider')
      harness.storage.failUpdates = true
      const menu = await deleteByName(m, ANTIGRAVITY_PROVIDER_NAME)
      expect(menu).toContain('secure storage update failed')
      expect(storedProfiles().map(p => p.id)).toEqual(['keep'])
      expect(harness.storage.data?.antigravity).toEqual({ accessToken: 'a', profileId: 'ag' })
    } finally {
      await m.dispose()
    }
  })
})
