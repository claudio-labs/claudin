import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getGlobalConfig, saveGlobalConfig, type ProviderProfile } from 'src/platform/config/config.js'
import { _setSecureStorageForTesting, type SecureStorageData } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import { migrateAccounts } from 'src/providers/oauth/accountMigration.js'
import { LOGIN_PROFILES } from 'src/providers/oauth/loginProfiles.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'

const saved = { configDir: process.env.CLAUDIN_CONFIG_DIR, simple: process.env.CLAUDIN_SIMPLE }
let configDir: string
let storage: MemorySecureStorage

function profile(id: string, overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return { id, name: id, provider: 'openai', baseUrl: LOGIN_PROFILES.xai.defaults.baseUrl, model: 'grok-4', ...overrides }
}

function start(data: SecureStorageData, profiles: ProviderProfile[] = []): void {
  storage = createMemorySecureStorage(data)
  _setSecureStorageForTesting(storage)
  saveGlobalConfig(current => ({ ...current, providerProfiles: profiles, activeProviderProfileId: profiles[0]?.id }))
  invalidateActiveProviderCache()
}

const profiles = (): ProviderProfile[] => getGlobalConfig().providerProfiles ?? []

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'claudin-account-migration-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  delete process.env.CLAUDIN_SIMPLE
})

afterEach(() => {
  _setSecureStorageForTesting(null)
  saveGlobalConfig(current => ({ ...current, providerProfiles: undefined, activeProviderProfileId: undefined }))
  invalidateActiveProviderCache()
  if (saved.configDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = saved.configDir
  if (saved.simple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = saved.simple
  rmSync(configDir, { recursive: true, force: true })
})

describe('migrateAccounts', () => {
  test('moves each login under the profile it names, and keeps everything else in the storage', async () => {
    start(
      {
        xai: { accessToken: 'x', refreshToken: 'r', profileId: 'grok' },
        codex: { accessToken: 'c', accountId: 'acct', profileId: 'codex' },
        kimiDeviceId: 'device',
        mcpOAuth: { server: { accessToken: 'mcp' } } as unknown as SecureStorageData['mcpOAuth'],
      },
      [profile('grok'), profile('codex', { baseUrl: LOGIN_PROFILES.codex.defaults.baseUrl })],
    )

    expect(await migrateAccounts()).toEqual([])

    expect(storage.data).toEqual({
      accounts: {
        codex: { kind: 'codex', credentials: { accessToken: 'c', accountId: 'acct' } },
        grok: { kind: 'xai', credentials: { accessToken: 'x', refreshToken: 'r' } },
      },
      kimiDeviceId: 'device',
      mcpOAuth: { server: { accessToken: 'mcp' } } as never,
    })
    expect(storage.updates).toBe(1)
  })

  test('a login that names no profile goes to the one made for its kind', async () => {
    start({ xai: { accessToken: 'x' } }, [profile('key', { apiKey: 'sk-user' }), profile('grok')])

    await migrateAccounts()

    expect(Object.keys(storage.data.accounts ?? {})).toEqual(['grok'])
    expect(profiles()).toHaveLength(2)
  })

  test('with no profile for it, one is created, not activated, and reported', async () => {
    start({ xai: { accessToken: 'x', profileId: 'deleted' } }, [profile('key', { apiKey: 'sk-user' })])

    const notices = await migrateAccounts()

    const created = profiles()[1]!
    expect(created).toMatchObject({ name: 'xAI / Grok (OAuth)', baseUrl: LOGIN_PROFILES.xai.defaults.baseUrl })
    expect(storage.data.accounts?.[created.id]).toEqual({ kind: 'xai', credentials: { accessToken: 'x' } })
    expect(getGlobalConfig().activeProviderProfileId).toBe('key')
    expect(notices).toEqual(['added "xAI / Grok (OAuth)" to /provider for the login already stored'])
  })

  test('a Copilot profile created for its login carries the token the shim reads', async () => {
    start({ githubModels: { accessToken: 'tid=1', oauthAccessToken: 'ghu' } })

    await migrateAccounts()

    expect(profiles()[0]).toMatchObject({ apiKey: 'tid=1', extras: { githubToken: 'tid=1' } })
    expect(storage.data.accounts?.[profiles()[0]!.id]?.credentials).toEqual({ accessToken: 'tid=1', oauthAccessToken: 'ghu' })
  })

  test('a Codex profile linked to the CLI file does not take the stored login', async () => {
    const codex = { baseUrl: LOGIN_PROFILES.codex.defaults.baseUrl }
    start({ codex: { accessToken: 'c' } }, [
      profile('linked', { ...codex, extras: { codexAuthPath: '/tmp/auth.json' } }),
      profile('browser', codex),
    ])

    await migrateAccounts()

    expect(Object.keys(storage.data.accounts ?? {})).toEqual(['browser'])
  })

  test('running again changes nothing', async () => {
    start({ xai: { accessToken: 'x', profileId: 'grok' } }, [profile('grok')])
    await migrateAccounts()
    const after = structuredClone(storage.data)

    expect(await migrateAccounts()).toEqual([])

    expect(storage.data).toEqual(after)
    expect(storage.updates).toBe(1)
  })

  describe('the claude.ai login', () => {
    const login = {
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: 1,
      scopes: ['user:inference'],
      subscriptionType: 'max' as const,
      rateLimitTier: null,
    }
    const account = { accountUuid: 'acct', emailAddress: 'work@example.test' }
    const anthropic = (id: string, overrides: Partial<ProviderProfile> = {}): ProviderProfile =>
      profile(id, { ...LOGIN_PROFILES.claudeAiOauth.defaults, name: id, ...overrides })

    afterEach(() => saveGlobalConfig(current => ({ ...current, oauthAccount: undefined })))

    test('goes to the keyless Anthropic profile, with whose it is, and leaves the global account', async () => {
      start({ claudeAiOauth: login }, [anthropic('key', { apiKey: 'sk-ant' }), anthropic('sub')])
      saveGlobalConfig(current => ({ ...current, oauthAccount: account }))

      expect(await migrateAccounts()).toEqual([])

      expect(storage.data).toEqual({ accounts: { sub: { kind: 'claudeAiOauth', credentials: { ...login, account } } } })
      expect(getGlobalConfig().oauthAccount).toEqual(account)
    })

    test('with no Anthropic profile, one is created', async () => {
      start({ claudeAiOauth: login }, [profile('grok')])

      expect(await migrateAccounts()).toEqual(['added "Anthropic" to /provider for the login already stored'])

      const created = profiles()[1]!
      expect(created).toMatchObject({ provider: 'anthropic', baseUrl: 'https://api.anthropic.com' })
      expect(storage.data.accounts?.[created.id]).toEqual({ kind: 'claudeAiOauth', credentials: login })
    })
  })

  test('a login an older Claudin wrote later replaces the one of that profile only', async () => {
    start(
      {
        accounts: {
          grok: { kind: 'xai', credentials: { accessToken: 'stale' } },
          other: { kind: 'xai', credentials: { accessToken: 'other' } },
        },
        xai: { accessToken: 'newer', profileId: 'grok' },
      },
      [profile('grok'), profile('other')],
    )

    await migrateAccounts()

    expect(storage.data).toEqual({
      accounts: {
        grok: { kind: 'xai', credentials: { accessToken: 'newer' } },
        other: { kind: 'xai', credentials: { accessToken: 'other' } },
      },
    })
  })

  test('an old entry with no token is dropped without creating a profile', async () => {
    start({ xai: { accessToken: '' } })

    await migrateAccounts()

    expect(storage.data).toEqual({ accounts: {} })
    expect(profiles()).toEqual([])
  })

  test('a storage that refuses the write keeps the old format and no new profile', async () => {
    start({ xai: { accessToken: 'x' } })
    storage.failUpdates = true

    expect(await migrateAccounts()).toEqual([])

    expect(storage.data).toEqual({ xai: { accessToken: 'x' } })
    expect(profiles()).toEqual([])
  })

  test('two processes starting together move the login once', async () => {
    start({ xai: { accessToken: 'x' } })

    await Promise.all([migrateAccounts(), migrateAccounts()])

    expect(profiles()).toHaveLength(1)
    expect(storage.updates).toBe(1)
  })

  test('nothing old to move writes nothing, and bare mode does not look', async () => {
    start({ kimiDeviceId: 'device' })
    await migrateAccounts()
    expect(storage.updates).toBe(0)

    start({ xai: { accessToken: 'x' } })
    process.env.CLAUDIN_SIMPLE = '1'
    await migrateAccounts()
    expect(storage.data).toEqual({ xai: { accessToken: 'x' } })
  })
})
