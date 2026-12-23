/**
 * An Anthropic login replaces the login of the profile it is for and nothing
 * else: secure storage is one item that also holds the other accounts, the MCP
 * logins and the plugin secrets.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import axios from 'axios'

import { getGlobalConfig, saveGlobalConfig, type ProviderProfile } from 'src/platform/config/config.js'
import { installAllowedOAuthTokens, installOAuthTokens } from 'src/platform/headless/handlers/auth.js'
import * as settings from 'src/platform/settings/settings.js'
import { _setSecureStorageForTesting, type SecureStorageData } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import * as auth from 'src/providers/auth/auth.js'
import { hasClaudeAiBillingAccess } from 'src/providers/usage/billing.js'
import { LOGIN_PROFILES } from 'src/providers/oauth/loginProfiles.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'

const WORK = 'provider_work'
const HOME = 'provider_home'

const CODEX_LOGIN = { kind: 'codex' as const, credentials: { accessToken: 'codex-access', refreshToken: 'codex-refresh' } }

const OTHER_CREDENTIALS: SecureStorageData = {
  mcpOAuth: {
    'server|1': { serverName: 'server', serverUrl: 'https://mcp.test', accessToken: 'mcp-access', expiresAt: 1 },
  },
  pluginSecrets: { plugin: { token: 'secret' } },
}

const OLD_LOGIN: OAuthTokens = {
  accessToken: 'old-access',
  refreshToken: 'old-refresh',
  expiresAt: 1,
  scopes: ['user:inference'],
  subscriptionType: 'pro',
  rateLimitTier: null,
}

const NEW_LOGIN: OAuthTokens = {
  accessToken: 'new-access',
  refreshToken: 'new-refresh',
  expiresAt: 4_102_444_800_000,
  scopes: ['user:inference', 'user:profile'],
  subscriptionType: 'max',
  rateLimitTier: null,
  profile: { account: { uuid: 'new-account', email: 'new@example.test' } },
}

const CONSOLE_LOGIN: OAuthTokens = { ...NEW_LOGIN, scopes: ['org:create_api_key'] }

// The scoped config dir also scopes the keychain entry removeApiKey deletes.
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir = ''
let storage: MemorySecureStorage
let savedOauthAccount: ReturnType<typeof getGlobalConfig>['oauthAccount']
let savedPrimaryApiKey: ReturnType<typeof getGlobalConfig>['primaryApiKey']
let savedFirstTokenDate: ReturnType<typeof getGlobalConfig>['claudeCodeFirstTokenDate']
let get: ReturnType<typeof spyOn>
let post: ReturnType<typeof spyOn>

function useProfiles(ids: string[], activeId: string | undefined = ids[0]): void {
  const profiles: ProviderProfile[] = ids.map(id => {
    const { baseUrl, model } = LOGIN_PROFILES.claudeAiOauth.defaults
    return { id, name: id, provider: 'anthropic', baseUrl, model }
  })
  saveGlobalConfig(current => ({ ...current, providerProfiles: profiles, activeProviderProfileId: activeId }))
  invalidateActiveProviderCache()
}

/** On macOS the key is looked up in the keychain entry of the temp config dir first, where there is none. */
function useConsoleKey(key: string | undefined, profileId?: string): void {
  saveGlobalConfig(current => ({ ...current, primaryApiKey: key, primaryApiKeyProfileId: profileId }))
  auth.getApiKeyFromConfigOrMacOSKeychain.cache.clear?.()
}

/** The Console answers with a key, saved in the test config and never in the developer's keychain. */
function answerWithKey(): { mockRestore: () => void } {
  post.mockResolvedValue({ data: { raw_key: 'sk-ant-new' } })
  return spyOn(auth, 'saveApiKey').mockImplementation(async (key, profileId) => useConsoleKey(key, profileId))
}

const loginOf = (id: string) => {
  const account = storage.data.accounts?.[id]
  return account?.kind === 'claudeAiOauth' ? account.credentials : undefined
}

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'install-oauth-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  savedOauthAccount = getGlobalConfig().oauthAccount
  savedPrimaryApiKey = getGlobalConfig().primaryApiKey
  savedFirstTokenDate = getGlobalConfig().claudeCodeFirstTokenDate
})

beforeEach(() => {
  storage = createMemorySecureStorage({
    ...OTHER_CREDENTIALS,
    accounts: { provider_codex: CODEX_LOGIN, [WORK]: { kind: 'claudeAiOauth', credentials: OLD_LOGIN } },
  })
  _setSecureStorageForTesting(storage)
  saveGlobalConfig(current => ({
    ...current,
    oauthAccount: { accountUuid: 'old-account', emailAddress: 'old@example.test' },
    claudeCodeFirstTokenDate: '2026-01-01T00:00:00Z',
  }))
  useProfiles([WORK])
  useConsoleKey(undefined)
  get = spyOn(axios, 'get').mockRejectedValue(new Error('offline'))
  post = spyOn(axios, 'post').mockRejectedValue(new Error('offline'))
})

afterEach(() => {
  get.mockRestore()
  post.mockRestore()
  _setSecureStorageForTesting(null)
})

afterAll(() => {
  saveGlobalConfig(current => ({
    ...current,
    oauthAccount: savedOauthAccount,
    primaryApiKey: savedPrimaryApiKey,
    primaryApiKeyProfileId: undefined,
    claudeCodeFirstTokenDate: savedFirstTokenDate,
    providerProfiles: undefined,
    activeProviderProfileId: undefined,
  }))
  invalidateActiveProviderCache()
  auth.getApiKeyFromConfigOrMacOSKeychain.cache.clear?.()
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

describe('installOAuthTokens', () => {
  test('a claude.ai login replaces the old one and keeps every other credential', async () => {
    expect(await installOAuthTokens(NEW_LOGIN)).toBe(WORK)

    const { accounts, ...others } = storage.data
    expect(Object.keys(accounts ?? {}).sort()).toEqual(['provider_codex', WORK].sort())
    expect(accounts?.provider_codex).toEqual(CODEX_LOGIN)
    expect(others).toEqual(OTHER_CREDENTIALS)
    expect(loginOf(WORK)).toMatchObject({ accessToken: 'new-access', account: { accountUuid: 'new-account' } })
  })

  test('the old subscription is not carried into a login that reports none', async () => {
    await installOAuthTokens({ ...NEW_LOGIN, subscriptionType: null })

    expect(loginOf(WORK)?.subscriptionType).toBeNull()
  })

  test('a Console login drops the old claude.ai tokens and keeps every other credential', async () => {
    const saveKey = answerWithKey()
    try {
      await installOAuthTokens(CONSOLE_LOGIN)
    } finally {
      saveKey.mockRestore()
    }

    expect(storage.data).toEqual({ ...OTHER_CREDENTIALS, accounts: { provider_codex: CODEX_LOGIN } })
    expect(getGlobalConfig()).toMatchObject({
      oauthAccount: { accountUuid: 'new-account' },
      primaryApiKey: 'sk-ant-new',
      primaryApiKeyProfileId: WORK,
    })
  })

  test('the role that came with the login decides who sees billing', async () => {
    get.mockResolvedValue({ status: 200, data: { organization_role: 'admin', workspace_role: null, organization_name: 'Org' } })
    await installOAuthTokens({ ...NEW_LOGIN, subscriptionType: 'team' })
    expect(loginOf(WORK)?.account).toMatchObject({ organizationRole: 'admin', organizationName: 'Org' })
    expect(hasClaudeAiBillingAccess()).toBe(true)

    get.mockResolvedValue({ status: 200, data: { organization_role: 'member', workspace_role: null, organization_name: 'Org' } })
    await installOAuthTokens({ ...NEW_LOGIN, subscriptionType: 'team' })
    expect(hasClaudeAiBillingAccess()).toBe(false)
  })
})

// Left without a login, the profile would go on as the other account.
describe('signing in again to an account that fails leaves it signed in', () => {
  beforeEach(() => {
    useProfiles([WORK, HOME])
    storage.data.accounts![HOME] = { kind: 'claudeAiOauth', credentials: { ...OLD_LOGIN, accessToken: 'home-access' } }
  })

  const stillOnWork = (): void => {
    expect(loginOf(WORK)).toEqual(OLD_LOGIN)
    expect(auth.getClaudeAIOAuthTokens()?.accessToken).toBe('old-access')
  }

  test('when the storage refuses the new login', async () => {
    storage.failUpdates = true
    await expect(installOAuthTokens(NEW_LOGIN)).rejects.toThrow('could not be saved')
    stillOnWork()
  })

  test('when the Console key cannot be created', async () => {
    await expect(installOAuthTokens(CONSOLE_LOGIN)).rejects.toThrow('offline')
    stillOnWork()
  })

  test('when managed settings do not allow the organization, which is asked before anything is saved', async () => {
    const policy = spyOn(settings, 'getSettingsForSource').mockImplementation(source =>
      source === 'policySettings' ? { forceLoginOrgUUID: 'org-allowed' } : null,
    )
    try {
      get.mockResolvedValue({ status: 200, data: { account: { uuid: 'u' }, organization: { uuid: 'org-other' } } })
      await expect(installAllowedOAuthTokens(NEW_LOGIN)).rejects.toThrow('belongs to organization org-other')
      stillOnWork()
      expect(storage.updates).toBe(0)

      get.mockResolvedValue({ status: 200, data: { account: { uuid: 'u' }, organization: { uuid: 'org-allowed' } } })
      expect(await installAllowedOAuthTokens(NEW_LOGIN)).toBe(WORK)
      expect(loginOf(WORK)?.accessToken).toBe('new-access')
    } finally {
      policy.mockRestore()
    }
  })
})

describe('a second Anthropic account', () => {
  test('is added beside the first, each with whose it is', async () => {
    useProfiles([WORK, HOME])

    expect(await installOAuthTokens(NEW_LOGIN, { profileId: HOME })).toBe(HOME)

    expect(loginOf(WORK)).toEqual(OLD_LOGIN)
    expect(loginOf(HOME)).toMatchObject({ accessToken: 'new-access', account: { emailAddress: 'new@example.test' } })
    expect(auth.getClaudeAIOAuthTokens()?.accessToken).toBe('old-access')
  })

  test('a sign-in that names no profile is for the account in use', async () => {
    useProfiles([WORK, HOME], HOME)

    expect(await installOAuthTokens(NEW_LOGIN)).toBe(HOME)
  })

  test('with several accounts and none in use, it refuses and changes nothing', async () => {
    useProfiles([WORK, HOME])
    saveGlobalConfig(current => ({
      ...current,
      providerProfiles: [...(current.providerProfiles ?? []), { ...current.providerProfiles![0]!, id: 'key', apiKey: 'sk-ant' }],
      activeProviderProfileId: 'key',
    }))
    invalidateActiveProviderCache()

    await expect(installOAuthTokens(NEW_LOGIN)).rejects.toThrow('several Anthropic accounts')

    expect(loginOf(WORK)).toEqual(OLD_LOGIN)
    expect(storage.updates).toBe(0)
  })

  test('with no Anthropic profile, one is created for it', async () => {
    storage.data = {}
    useProfiles([])

    const created = await installOAuthTokens(NEW_LOGIN)

    expect(getGlobalConfig().providerProfiles).toMatchObject([{ id: created, name: 'Anthropic', provider: 'anthropic' }])
    expect(loginOf(created)?.accessToken).toBe('new-access')
  })
})

describe('beside a Console sign-in', () => {
  beforeEach(() => {
    storage.data = {}
    useProfiles([WORK, HOME])
    useConsoleKey('sk-ant-console')
  })

  test("a claude.ai account added next to it keeps the Console key, and the Console profile stays on it", async () => {
    await installOAuthTokens(NEW_LOGIN, { profileId: HOME })

    expect(getGlobalConfig().primaryApiKey).toBe('sk-ant-console')
    // HOME is the only claude.ai login, and WORK, the active one, must not borrow it.
    expect(auth.getClaudeAIOAuthTokens()).toBeNull()
    expect(auth.getClaudeAIOAuthTokens(HOME)?.accessToken).toBe('new-access')
  })

  test('the profile that signed in is the one on the key, whichever comes first in the list', async () => {
    useConsoleKey('sk-ant-console', HOME)
    await expect(installOAuthTokens(CONSOLE_LOGIN, { profileId: WORK })).rejects.toThrow('only one can be')

    const saveKey = answerWithKey()
    try {
      expect(await installOAuthTokens(CONSOLE_LOGIN, { profileId: HOME })).toBe(HOME)
    } finally {
      saveKey.mockRestore()
    }
  })

  test('the key of a profile that was deleted holds nobody back', async () => {
    useConsoleKey('sk-ant-console', 'deleted')

    await installOAuthTokens(NEW_LOGIN, { profileId: HOME })

    expect(getGlobalConfig().primaryApiKey).toBeUndefined()
  })

  test('a second Console account is refused instead of taking the key of the first', async () => {
    await expect(installOAuthTokens(CONSOLE_LOGIN, { profileId: HOME })).rejects.toThrow('only one can be')

    expect(getGlobalConfig().primaryApiKey).toBe('sk-ant-console')
    expect(post).not.toHaveBeenCalled()
  })

  test('signing the Console profile in to claude.ai ends the use of the key', async () => {
    useProfiles([WORK])

    await installOAuthTokens(NEW_LOGIN)

    expect(getGlobalConfig().primaryApiKey).toBeUndefined()
    expect(auth.getClaudeAIOAuthTokens()?.accessToken).toBe('new-access')
  })
})
