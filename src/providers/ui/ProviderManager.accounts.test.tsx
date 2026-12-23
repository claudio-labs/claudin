// ProviderManager — several accounts of one provider: adding one next to
// another, its nickname, renaming, and switching between them by name.
import axios from 'axios'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { saveCurrentProjectConfig, getCurrentProjectConfig } from 'src/platform/config/config/projectConfig.js'
import { claudeLogin } from 'src/providers/oauth/__testutils__/anthropicAccounts.js'
import { OAuthService } from 'src/providers/oauth/index.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'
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

describe('Anthropic', () => {
  const anthropic = (id: string, name: string) =>
    profile(id, { name, provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: '', apiKey: undefined })
  const first = { ...anthropic('claude-first', 'Anthropic'), extras: { customHeaders: { 'X-Team': 'a' } } }

  const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
  let configDir: string
  let signedIn: OAuthTokens
  let startFlow: ReturnType<typeof spyOn<OAuthService, 'startOAuthFlow'>>
  const spies: Array<{ mockRestore: () => void }> = []

  function signInAs(name: string, scopes = ['user:inference', 'user:profile']): void {
    const { account, ...tokens } = claudeLogin(name)
    signedIn = {
      ...tokens,
      scopes,
      profile: { account: { uuid: account!.accountUuid, email: account!.emailAddress } },
    }
  }

  beforeEach(() => {
    // A sign-in clears account caches kept in the config dir.
    configDir = mkdtempSync(join(tmpdir(), 'claudin-pm-anthropic-'))
    process.env.CLAUDIN_CONFIG_DIR = configDir
    startFlow = spyOn(OAuthService.prototype, 'startOAuthFlow').mockImplementation(async () => signedIn)
    spies.push(
      startFlow,
      spyOn(axios, 'get').mockRejectedValue(new Error('offline')),
    )
    seedProfiles([keep, first], { activeId: first.id })
    harness.storage.data = { accounts: { [first.id]: { kind: 'claudeAiOauth', credentials: claudeLogin('first') } } }
  })

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore()
    if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
    else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
    rmSync(configDir, { recursive: true, force: true })
  })

  async function openSignIn(m: MountedProviderManager): Promise<void> {
    await openPresetList(m)
    await selectRow(m, 'Anthropic')
    await waitForText(m, 'Anthropic — choose authentication')
    await selectRow(m, 'Sign in with web (OAuth)')
    await waitForText(m, 'Anthropic — which account?')
  }

  async function addAccount(m: MountedProviderManager, nickname: string): Promise<void> {
    await openSignIn(m)
    await selectRow(m, 'Add another account')
    await waitForText(m, 'Anthropic — new account')
    await replaceInput(m, nickname)
    await submitStep(m, has('Anthropic — new account'), has('Select login method'))
    await selectRow(m, 'Claude account with subscription')
  }

  test('a second account gets its own profile and login, and the screen says who signed in', async () => {
    signInAs('home')
    const m = await mountProviderManager()
    try {
      await addAccount(m, 'home')
      await waitForText(m, 'Logged in as home@example.test', 'Press Enter to continue')
      await submitStep(m, has('Press Enter to continue'), has('Anthropic OAuth configured as home@example.test: Anthropic · home'))

      const created = storedProfiles()[2]!
      expect(created).toMatchObject({ name: 'Anthropic · home', provider: 'anthropic' })
      expect(harness.storage.data?.accounts?.[first.id]?.credentials.accessToken).toBe('token:first')
      expect(harness.storage.data?.accounts?.[created.id]?.credentials.accessToken).toBe('token:home')
      expect(globalActiveId()).toBe(first.id)
    } finally {
      await m.dispose()
    }
  })

  test('adding the account the browser already had open says it is the same one', async () => {
    signInAs('first')
    const m = await mountProviderManager()
    try {
      await addAccount(m, 'home')
      await waitForText(m, 'Press Enter to continue')
      await submitStep(m, has('Press Enter to continue'), has('This is the same account as "Anthropic"'))
    } finally {
      await m.dispose()
    }
  })

  test('a sign-in that fails leaves no profile behind, and the first account as it was', async () => {
    signInAs('home')
    harness.storage.failUpdates = 'the vault is locked'
    const m = await mountProviderManager()
    try {
      await addAccount(m, 'home')
      await waitForText(m, 'The login could not be saved: the vault is locked')
      expect(storedProfiles().map(({ id }) => id)).toEqual(['keep', first.id])
      expect(harness.storage.data?.accounts?.[first.id]?.credentials.accessToken).toBe('token:first')
    } finally {
      await m.dispose()
    }
  })

  test('leaving with Esc while the browser finishes adds nothing', async () => {
    signInAs('home')
    let finish = (_tokens: OAuthTokens): void => {}
    startFlow.mockImplementation(() => new Promise(resolve => (finish = resolve)))
    const m = await mountProviderManager()
    try {
      await addAccount(m, 'home')
      await waitForCondition(() => startFlow.mock.calls.length > 0, { label: 'the browser sign-in' })
      await pressEscUntil(m, has('Choose provider preset'))
      finish(signedIn)
      await Bun.sleep(50)
      expect(storedProfiles().map(({ id }) => id)).toEqual(['keep', first.id])
    } finally {
      await m.dispose()
    }
  })

  test('leaving with Esc on the success message still lists the account that was added', async () => {
    signInAs('home')
    const m = await mountProviderManager()
    try {
      await addAccount(m, 'home')
      await waitForText(m, 'Press Enter to continue')
      await pressEscUntil(m, has('Choose provider preset'))
      await selectRow(m, 'Anthropic')
      await waitForText(m, 'Anthropic — choose authentication')
      await selectRow(m, 'Sign in with web (OAuth)')
      await waitForText(m, 'Sign in again to Anthropic · home', 'Now home@example.test')
    } finally {
      await m.dispose()
    }
  })

  test('signing in again replaces the login and keeps the rest of the profile', async () => {
    signInAs('other')
    const m = await mountProviderManager()
    try {
      await openSignIn(m)
      expect(flatten(m.frame())).toContain('Now first@example.test')
      await signInAgain(m, 'Anthropic')
      await waitForText(m, 'Select login method')
      await selectRow(m, 'Claude account with subscription')
      await waitForText(m, 'Logged in as other@example.test')
      await submitStep(m, has('Press Enter to continue'), has('Anthropic OAuth configured as other@example.test: Anthropic'))

      expect(storedProfiles()).toEqual([keep, first])
      expect(harness.storage.data?.accounts?.[first.id]?.credentials.accessToken).toBe('token:other')
    } finally {
      await m.dispose()
    }
  })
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
