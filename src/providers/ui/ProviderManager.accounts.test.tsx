// ProviderManager — several accounts of one provider: adding one next to
// another, its nickname, renaming, and switching between them by name.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import axios from 'axios'

import { saveCurrentProjectConfig, getCurrentProjectConfig } from 'src/platform/config/config/projectConfig.js'
import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config/globalConfig.js'
import { OAuthService } from 'src/providers/oauth/index.js'
import { DEFAULT_XAI_BASE_URL } from 'src/providers/presets/providerConfig.js'
import {
  flatten,
  globalActiveId,
  jsonResponse,
  modelChanges,
  mountProviderManager,
  type MountedProviderManager,
  openPresetList,
  pressEscUntil,
  profile,
  projectActiveId,
  replaceInput,
  seedProfiles,
  selectRow,
  signInAgain,
  storedProfiles,
  submitStep,
  useProviderManagerHarness,
  waitForCondition,
  waitForText,
} from 'src/providers/ui/__testutils__/providerManagerHarness.js'

const harness = useProviderManagerHarness()
const has = (text: string) => (frame: string) => flatten(frame).includes(text)

const grok = (id: string, name: string) =>
  profile(id, { name, baseUrl: DEFAULT_XAI_BASE_URL, model: 'grok-4', apiKey: undefined })
const work = grok('grok-work', 'Grok · work')
const home = grok('grok-home', 'Grok · home')
const keep = profile('keep', { name: 'Keeper' })

function routeXaiLogin(): void {
  harness.routes.push(url => {
    if (new URL(url).origin !== 'https://auth.x.ai') return undefined
    return url.includes('device')
      ? jsonResponse({
          device_code: 'dev',
          user_code: 'CODE',
          verification_uri: 'https://verify.example.test',
          expires_in: 600,
          interval: 1,
        })
      : jsonResponse({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600 })
  })
}

function storeLogins(...ids: string[]): void {
  harness.storage.data = {
    accounts: Object.fromEntries(ids.map(id => [id, { kind: 'xai' as const, credentials: { accessToken: `token-${id}` } }])),
  }
}

async function openAddAccount(m: MountedProviderManager): Promise<void> {
  await openPresetList(m)
  await selectRow(m, 'xAI / Grok (OAuth)')
  await waitForText(m, 'Grok — which account?')
  await selectRow(m, 'Add another account')
  await waitForText(m, 'Grok — new account')
}

const onNickname = has('Grok — new account')

describe('adding a second account', () => {
  test('gets its own profile and login, named by the nickname; the first keeps both', async () => {
    routeXaiLogin()
    seedProfiles([keep, grok('first', 'xAI / Grok (OAuth)')], { activeId: 'keep' })
    storeLogins('first')
    const m = await mountProviderManager()
    try {
      await openAddAccount(m)
      await replaceInput(m, 'work')
      await submitStep(m, onNickname, has('xAI / Grok configured: Grok · work'))

      const created = storedProfiles()[2]!
      expect(created).toMatchObject({ name: 'Grok · work', baseUrl: DEFAULT_XAI_BASE_URL })
      expect(storedProfiles()[1]).toMatchObject({ id: 'first', name: 'xAI / Grok (OAuth)' })
      expect(harness.storage.data?.accounts?.first?.credentials.accessToken).toBe('token-first')
      expect(harness.storage.data?.accounts?.[created.id]?.credentials.accessToken).toBe('new-access')
      expect(globalActiveId()).toBe('keep')
    } finally {
      await m.dispose()
    }
  })

  test('without a nickname takes the next number', async () => {
    routeXaiLogin()
    seedProfiles([grok('first', 'xAI / Grok (OAuth)')], { activeId: 'first' })
    const m = await mountProviderManager()
    try {
      await openAddAccount(m)
      await submitStep(m, onNickname, has('xAI / Grok configured: Grok 2'))
      expect(storedProfiles().map(p => p.name)).toEqual(['xAI / Grok (OAuth)', 'Grok 2'])
    } finally {
      await m.dispose()
    }
  })

  test('a nickname in use or that is a /provider word is refused before the sign-in', async () => {
    seedProfiles([work], { activeId: work.id })
    const m = await mountProviderManager()
    try {
      await openAddAccount(m)
      await replaceInput(m, 'work')
      await submitStep(m, () => true, has('There is already a provider named "Grok · work".'))
      await replaceInput(m, 'doctor')
      await submitStep(m, () => true, has('"doctor" is a /provider command.'))
      expect(harness.fetchedUrls).toEqual([])
      await pressEscUntil(m, has('Grok — which account?'))
      await pressEscUntil(m, has('Choose provider preset'))
    } finally {
      await m.dispose()
    }
  })

  test('the list says which e-mail each account signs in with', async () => {
    seedProfiles([work], { activeId: work.id })
    const claims = Buffer.from(JSON.stringify({ email: 'dev@work.test' })).toString('base64url')
    harness.storage.data = {
      accounts: { [work.id]: { kind: 'xai', credentials: { accessToken: 'a', idToken: `h.${claims}.s` } } },
    }
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'xAI / Grok (OAuth)')
      const frame = await waitForText(m, 'which account?', 'Sign in again to Grok · work')
      expect(frame).toContain('Now dev@work.test')
    } finally {
      await m.dispose()
    }
  })
})

describe('a second Claude account', () => {
  let start: ReturnType<typeof spyOn<OAuthService, 'startOAuthFlow'>>
  let methods: unknown[] = []
  const restores: Array<() => void> = []

  const claude = (id: string, name: string) =>
    profile(id, { name, provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: '', apiKey: undefined })

  beforeEach(() => {
    methods = []
    start = spyOn(OAuthService.prototype, 'startOAuthFlow').mockImplementation(async (_open, options) => {
      methods.push(options?.loginWithClaudeAi)
      return {
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        expiresAt: 4_102_444_800_000,
        scopes: ['user:inference', 'user:profile'],
        subscriptionType: 'max',
        rateLimitTier: null,
        profile: { account: { uuid: 'uuid-new', email: 'work@example.test' } },
      }
    })
    const get = spyOn(axios, 'get').mockRejectedValue(new Error('offline'))
    restores.push(() => start.mockRestore(), () => get.mockRestore())
    saveGlobalConfig(current => ({
      ...current,
      oauthAccount: { accountUuid: 'uuid-home', emailAddress: 'home@example.test' },
      claudeCodeFirstTokenDate: '2026-01-01',
    }))
    harness.storage.data = {
      claudeAiOauth: { accessToken: 'home', refreshToken: 'r', expiresAt: 1, scopes: ['user:inference'], subscriptionType: null, rateLimitTier: null },
    }
  })

  afterEach(() => {
    for (const restore of restores.splice(0)) restore()
    saveGlobalConfig(current => ({
      ...current,
      oauthAccount: undefined,
      oauthAccounts: undefined,
      claudeCodeFirstTokenDate: undefined,
    }))
  })

  test('is added next to the first, whose login and e-mail stay', async () => {
    seedProfiles([claude('claude', 'Anthropic')], { activeId: 'claude' })
    const m = await mountProviderManager()
    try {
      await openPresetList(m)
      await selectRow(m, 'Anthropic')
      await waitForText(m, 'Anthropic — choose authentication')
      await selectRow(m, 'Sign in with web (OAuth)')
      expect(await waitForText(m, 'Claude — which account?', 'Sign in again to Anthropic')).toContain('Now home@example.test')
      await selectRow(m, 'Add another account')
      await waitForText(m, 'Claude — new account')
      await replaceInput(m, 'work')
      // The subscription sign-in starts at once: a Console account cannot be a second one.
      await submitStep(m, has('Claude — new account'), has('Login successful'))
      await submitStep(m, has('Login successful'), has('Anthropic OAuth configured: Claude · work'))

      expect(methods).toEqual([true])
      const added = storedProfiles()[1]!
      expect(added).toMatchObject({ name: 'Claude · work', provider: 'anthropic' })
      expect(harness.storage.data?.accounts?.[added.id]?.credentials.accessToken).toBe('new-access')
      expect(harness.storage.data?.claudeAiOauth?.accessToken).toBe('home')
      expect(getGlobalConfig().oauthAccounts?.[added.id]?.emailAddress).toBe('work@example.test')
      expect(getGlobalConfig().oauthAccount?.emailAddress).toBe('home@example.test')
    } finally {
      await m.dispose()
    }
  })

  test('deleting it keeps the first login', async () => {
    seedProfiles([claude('claude', 'Anthropic'), claude('extra', 'Claude · work')], { activeId: 'claude' })
    const main = harness.storage.data!.claudeAiOauth!
    harness.storage.data = { claudeAiOauth: main, accounts: { extra: { kind: 'claudeAiOauth', credentials: main } } }
    saveGlobalConfig(current => ({ ...current, oauthAccounts: { extra: { accountUuid: 'u', emailAddress: 'work@example.test' } } }))
    const m = await mountProviderManager()
    try {
      await waitForText(m, 'Provider manager')
      await selectRow(m, 'Delete provider')
      expect(await waitForText(m, 'Search providers', 'Claude · work')).toContain('work@example.test')
      await selectRow(m, 'Claude · work')
      await waitForText(m, 'Provider deleted')
      expect(harness.storage.data).toEqual({ claudeAiOauth: main, accounts: {} })
      expect(getGlobalConfig().oauthAccounts).toEqual({})
    } finally {
      await m.dispose()
    }
  })
})

test('signing in again to one account leaves the other login as it was', async () => {
  routeXaiLogin()
  seedProfiles([work, home], { activeId: work.id })
  storeLogins(work.id, home.id)
  const m = await mountProviderManager()
  try {
    await openPresetList(m)
    await selectRow(m, 'xAI / Grok (OAuth)')
    await signInAgain(m, 'Grok · home')
    await waitForText(m, 'xAI / Grok configured: Grok · home')
    expect(harness.storage.data?.accounts?.[home.id]?.credentials.accessToken).toBe('new-access')
    expect(harness.storage.data?.accounts?.[work.id]?.credentials.accessToken).toBe(`token-${work.id}`)
    expect(storedProfiles().map(p => p.name)).toEqual(['Grok · work', 'Grok · home'])
  } finally {
    await m.dispose()
  }
})

test('renaming changes the name and nothing else of the profile', async () => {
  const extras = { codexAuthPath: '/tmp/auth.json', oauthClientId: 'id', oauthClientSecret: 'secret' }
  seedProfiles([{ ...work, extras }, home], { activeId: work.id })
  const m = await mountProviderManager()
  try {
    await waitForText(m, 'Provider manager')
    await selectRow(m, 'Rename provider')
    await waitForText(m, 'Rename provider', 'Search providers')
    await selectRow(m, 'Grok · work')
    await waitForText(m, 'Only the name changes.')
    await replaceInput(m, 'Grok · home')
    await submitStep(m, () => true, has('There is already a provider named "Grok · home".'))
    await replaceInput(m, 'Grok · client')
    await submitStep(m, has('Only the name changes.'), has('Renamed to Grok · client'))
    expect(storedProfiles()[0]).toEqual({ ...work, extras, name: 'Grok · client' })
  } finally {
    await m.dispose()
  }
})

describe('/provider <name>', () => {
  test('one match is switched to at once, keeping the model in use', async () => {
    seedProfiles([work, home], { activeId: work.id })
    saveCurrentProjectConfig(current => ({
      ...current,
      activeModelForProject: 'grok-fast',
      activeModelForProjectProfileId: work.id,
    }))
    const m = await mountProviderManager({ mainLoopModel: 'grok-fast', switchTo: [home.id] })
    try {
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      expect(m.onDone.mock.calls[0]?.[0]).toMatchObject({
        action: 'activated',
        activeProviderName: 'Grok · home',
        activeProviderModel: 'grok-fast',
      })
      expect(globalActiveId()).toBe(home.id)
      expect(modelChanges(m)).toEqual([])
      // The project's /model choice follows, or the next session would drop it.
      expect(getCurrentProjectConfig()).toMatchObject({
        activeModelForProject: 'grok-fast',
        activeModelForProjectProfileId: home.id,
      })
    } finally {
      await m.dispose()
    }
  })

  test('a project with its own provider changes that one, not the global default', async () => {
    seedProfiles([work, home, keep], { activeId: 'keep', projectActiveId: work.id })
    const m = await mountProviderManager({ mainLoopModel: 'grok-fast', switchTo: [home.id] })
    try {
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      expect(projectActiveId()).toBe(home.id)
      expect(globalActiveId()).toBe('keep')
      expect(modelChanges(m)).toEqual([])
    } finally {
      await m.dispose()
    }
  })

  test('another provider moves the model to its own', async () => {
    seedProfiles([work, keep], { activeId: work.id })
    const m = await mountProviderManager({ mainLoopModel: 'grok-fast', switchTo: ['keep'] })
    try {
      await waitForCondition(() => m.onDone.mock.calls.length > 0, { label: 'onDone' })
      expect(modelChanges(m)).toEqual([keep.model])
    } finally {
      await m.dispose()
    }
  })

  test('several matches open the list with only those', async () => {
    seedProfiles([work, home, keep], { activeId: 'keep' })
    const m = await mountProviderManager({ switchTo: [work.id, home.id] })
    try {
      const frame = await waitForText(m, 'Set active provider (Global)', 'Grok · work', 'Grok · home')
      expect(frame).not.toContain('Keeper')
      await selectRow(m, 'Grok · home')
      await waitForCondition(() => globalActiveId() === home.id)
    } finally {
      await m.dispose()
    }
  })
})
