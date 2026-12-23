// Two claude.ai accounts: the main one, which stays where Claude Code reads it,
// and a further one under its own profile. Each keeps its tokens and its info,
// and nothing done for one touches the other.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import axios from 'axios'

import {
  _setGlobalConfigCacheForTesting,
  _wouldLoseAuthStateForTesting,
  getGlobalConfig,
  saveGlobalConfig,
  type ProviderProfile,
} from 'src/platform/config/config.js'
import { installOAuthTokens } from 'src/platform/headless/handlers/auth.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  clearOAuthTokenCache,
  getClaudeAIOAuthTokens,
  getOauthAccountInfo,
  handleOAuth401Error,
} from 'src/providers/auth/auth.js'
import { getAuthVersion, onAuthChange } from 'src/providers/auth/authChanged.js'
import {
  claudeAccountInUse,
  claudeAccountOf,
  MAIN_CLAUDE_ACCOUNT,
  removeClaudeAccount,
} from 'src/providers/auth/claudeAccount.js'
import { watchClaudeAccount } from 'src/providers/auth/claudeAccountWatch.js'
import { currentLimits, emitStatusChange } from 'src/providers/claudeAiLimits.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import { fetchUtilization } from 'src/providers/usage/usage.js'

const HOME = 'claude_home' // the main account's profile
const WORK = 'claude_work' // a further account
const CODEX = 'codex'

const ENV = ['CLAUDIN_CONFIG_DIR', 'CLAUDIN_SIMPLE', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] as const
const savedEnv = ENV.map(key => [key, process.env[key]] as const)
const CONFIG_KEYS = ['providerProfiles', 'activeProviderProfileId', 'oauthAccount', 'oauthAccounts', 'lastClaudeProfileId', 'claudeCodeFirstTokenDate'] as const
const savedConfig = Object.fromEntries(CONFIG_KEYS.map(key => [key, getGlobalConfig()[key]]))

let configDir: string
let storage: MemorySecureStorage
let get: ReturnType<typeof spyOn<typeof axios, 'get'>>
let post: ReturnType<typeof spyOn<typeof axios, 'post'>>

const tokens = (name: string, overrides: Partial<OAuthTokens> = {}): OAuthTokens => ({
  accessToken: `access-${name}`,
  refreshToken: `refresh-${name}`,
  expiresAt: 4_102_444_800_000,
  scopes: ['user:inference', 'user:profile'],
  subscriptionType: 'max',
  rateLimitTier: 'tier',
  ...overrides,
})

const info = (name: string) => ({
  accountUuid: `uuid-${name}`,
  emailAddress: `${name}@example.test`,
  billingType: 'stripe_subscription' as const,
  accountCreatedAt: '2026-01-01',
  subscriptionCreatedAt: '2026-01-01',
})

function claude(id: string, overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return { id, name: id, provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: '', ...overrides }
}

function activate(id: string): void {
  saveGlobalConfig(current => ({ ...current, activeProviderProfileId: id }))
  invalidateActiveProviderCache()
}

function useAccounts(home: Partial<OAuthTokens> = {}, work: Partial<OAuthTokens> = {}): void {
  storage = createMemorySecureStorage({
    claudeAiOauth: tokens('home', home),
    accounts: { [WORK]: { kind: 'claudeAiOauth', credentials: tokens('work', work) } },
  })
  _setSecureStorageForTesting(storage)
  clearOAuthTokenCache()
}

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'claude-accounts-'))
})

beforeEach(() => {
  for (const key of ENV) delete process.env[key]
  process.env.CLAUDIN_CONFIG_DIR = configDir
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: [
      claude(HOME),
      claude(WORK),
      { id: CODEX, name: 'Codex', provider: 'openai', baseUrl: 'https://chatgpt.com/backend-api/codex', model: 'codexplan' },
      claude('key', { apiKey: 'sk-ant' }),
    ],
    oauthAccount: info('home'),
    oauthAccounts: { [WORK]: info('work') },
    lastClaudeProfileId: undefined,
    claudeCodeFirstTokenDate: '2026-01-01',
  }))
  activate(HOME)
  useAccounts()
  get = spyOn(axios, 'get').mockRejectedValue(new Error('offline'))
  post = spyOn(axios, 'post').mockRejectedValue(new Error('offline'))
})

afterEach(() => {
  get.mockRestore()
  post.mockRestore()
  _setSecureStorageForTesting(null)
  clearOAuthTokenCache()
})

afterAll(() => {
  saveGlobalConfig(current => ({ ...current, ...savedConfig }))
  invalidateActiveProviderCache()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(configDir, { recursive: true, force: true })
})

/** A token endpoint that answers `fresh:<refresh token>`, slowly, so refreshes overlap. */
function answerRefreshes(): string[] {
  const asked: string[] = []
  post.mockImplementation((async (_url: string, body: { refresh_token: string }) => {
    const { refresh_token } = body
    asked.push(refresh_token)
    await Bun.sleep(10)
    return { status: 200, data: { access_token: `fresh:${refresh_token}`, refresh_token: `${refresh_token}+`, expires_in: 3600, scope: 'user:inference user:profile' } }
  }) as typeof axios.post)
  return asked
}

const workLogin = () => storage.data.accounts?.[WORK]?.credentials

describe('which account is in use', () => {
  test("the active profile's", () => {
    expect(claudeAccountInUse()).toBe(MAIN_CLAUDE_ACCOUNT)
    expect(getClaudeAIOAuthTokens()?.accessToken).toBe('access-home')
    expect(getOauthAccountInfo()?.emailAddress).toBe('home@example.test')

    activate(WORK)
    expect(claudeAccountInUse()).toBe(WORK)
    expect(getClaudeAIOAuthTokens()?.accessToken).toBe('access-work')
    expect(getOauthAccountInfo()?.emailAddress).toBe('work@example.test')
  })

  test('the last one used while another provider, or an API key, is active', () => {
    saveGlobalConfig(current => ({ ...current, lastClaudeProfileId: WORK }))
    for (const id of [CODEX, 'key']) {
      activate(id)
      expect(claudeAccountInUse()).toBe(WORK)
    }
    // Its profile gone, the main account answers.
    saveGlobalConfig(current => ({ ...current, oauthAccounts: undefined }))
    expect(claudeAccountInUse()).toBe(MAIN_CLAUDE_ACCOUNT)
  })

  test("a further account whose login is gone has none, never the main account's", () => {
    storage.data = { claudeAiOauth: tokens('home') }
    clearOAuthTokenCache()
    activate(WORK)

    expect(getClaudeAIOAuthTokens()).toBeNull()
  })

  test('CLAUDE_CODE_OAUTH_TOKEN still wins over any profile', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'env-token'
    clearOAuthTokenCache()
    activate(WORK)

    expect(getClaudeAIOAuthTokens()?.accessToken).toBe('env-token')
  })
})

describe('refreshing', () => {
  test('both at once: each account gets its own token, where it was', async () => {
    useAccounts({ expiresAt: 1 }, { expiresAt: 1 })
    const asked = answerRefreshes()

    const done = await Promise.all([
      checkAndRefreshOAuthTokenIfNeeded(0, false, MAIN_CLAUDE_ACCOUNT),
      checkAndRefreshOAuthTokenIfNeeded(0, false, WORK),
    ])

    expect(done).toEqual([true, true])
    expect(asked.sort()).toEqual(['refresh-home', 'refresh-work'])
    expect(storage.data.claudeAiOauth).toMatchObject({ accessToken: 'fresh:refresh-home', refreshToken: 'refresh-home+' })
    expect(workLogin()).toMatchObject({ accessToken: 'fresh:refresh-work', subscriptionType: 'max' })
  }, 15_000)

  test('a 401 refreshes the account whose token failed, not the one in use', async () => {
    useAccounts({ expiresAt: 1 }, { expiresAt: 1 })
    const asked = answerRefreshes()

    expect(await handleOAuth401Error('access-work')).toBe(true)

    expect(asked).toEqual(['refresh-work'])
    expect(storage.data.claudeAiOauth?.accessToken).toBe('access-home')
  })

  test('a failed token no account holds any more was already refreshed elsewhere', async () => {
    expect(await handleOAuth401Error('access-replaced')).toBe(true)
    expect(post).not.toHaveBeenCalled()
  })
})

describe('signing in', () => {
  const fresh = tokens('new', { profile: { account: { uuid: 'uuid-new', email: 'new@example.test' } } })

  test('a new account leaves the main one, its info and the other logins as they were', async () => {
    storage.data = { ...storage.data, xai: { accessToken: 'x' } }

    await installOAuthTokens(fresh, 'claude_new')

    expect(storage.data.accounts?.claude_new).toMatchObject({ kind: 'claudeAiOauth', credentials: { accessToken: 'access-new' } })
    expect(getGlobalConfig().oauthAccounts?.claude_new?.emailAddress).toBe('new@example.test')
    expect(storage.data.claudeAiOauth?.accessToken).toBe('access-home')
    expect(workLogin()?.accessToken).toBe('access-work')
    expect(storage.data.xai?.accessToken).toBe('x')
    expect(getGlobalConfig().oauthAccount?.emailAddress).toBe('home@example.test')
  })

  test('replaces the account in use when none is named', async () => {
    activate(WORK)
    await installOAuthTokens(fresh)

    expect(workLogin()?.accessToken).toBe('access-new')
    expect(storage.data.claudeAiOauth?.accessToken).toBe('access-home')
  })

  test('with no account info from the server it is still an account of its own', async () => {
    await installOAuthTokens(tokens('new'), 'claude_new')

    expect(claudeAccountOf('claude_new')).toBe('claude_new')
  })

  test('a Console login is refused as a second account, before anything is cleared', async () => {
    await expect(installOAuthTokens(tokens('new', { scopes: ['org:create_api_key'] }), WORK)).rejects.toThrow(
      'Only a claude.ai subscription',
    )
    expect(workLogin()?.accessToken).toBe('access-work')
  })

  test('a storage that refuses the login leaves no half account', async () => {
    storage.failUpdates = true

    await expect(installOAuthTokens(fresh, 'claude_new')).rejects.toThrow('memory store refused the update')
    storage.failUpdates = false

    expect(storage.data.accounts?.claude_new).toBeUndefined()
    expect(claudeAccountOf('claude_new')).toBe(MAIN_CLAUDE_ACCOUNT)
  })
})

test('removing an account takes its login and its info, and only those', () => {
  expect(removeClaudeAccount(WORK)).toEqual({ success: true })

  expect(storage.data).toEqual({ claudeAiOauth: tokens('home'), accounts: {} })
  expect(getGlobalConfig().oauthAccounts).toEqual({})
  expect(getGlobalConfig().oauthAccount?.emailAddress).toBe('home@example.test')
})

test('/usage asks with the login of the profile it shows', async () => {
  get.mockResolvedValue({ data: { five_hour: null } })
  const host = globalThis as { MACRO?: unknown }
  const saved = host.MACRO
  host.MACRO = { VERSION: '0.0.0-test' }
  try {
    await fetchUtilization(WORK)
  } finally {
    if (saved === undefined) delete host.MACRO
    else host.MACRO = saved
  }

  expect(get.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: 'Bearer access-work' })
})

test('a config read that lost the further accounts is not written back', () => {
  const config = getGlobalConfig()
  _setGlobalConfigCacheForTesting(config)
  try {
    expect(_wouldLoseAuthStateForTesting({ ...config, oauthAccounts: undefined })).toBe(true)
    // Another process removed the last one.
    expect(_wouldLoseAuthStateForTesting({ ...config, oauthAccounts: {} })).toBe(false)
  } finally {
    _setGlobalConfigCacheForTesting(null)
  }
})

test('switching the account drops what was read for the old one; switching to another provider does not', async () => {
  watchClaudeAccount()
  activate(HOME)
  await Bun.sleep(20)
  emitStatusChange({ status: 'rejected', resetsAt: 4_102_444_800, unifiedRateLimitFallbackAvailable: false, isUsingOverage: false })
  let version = getAuthVersion()

  activate(WORK)
  await Bun.sleep(20)
  expect(getAuthVersion()).toBe(version + 1)
  expect(currentLimits.status).toBe('allowed')

  version = getAuthVersion()
  activate(CODEX)
  await Bun.sleep(20)
  expect(claudeAccountInUse()).toBe(WORK)
  expect(getAuthVersion()).toBe(version)
})

test('an account with an expired token is refreshed before the connectors are asked for', async () => {
  watchClaudeAccount()
  activate(HOME)
  await Bun.sleep(20)
  useAccounts({}, { expiresAt: 1 })
  answerRefreshes()
  let tokenWhenAnnounced: string | undefined
  const unsubscribe = onAuthChange(() => {
    tokenWhenAnnounced = getClaudeAIOAuthTokens()?.accessToken
  })
  try {
    activate(WORK)
    for (let i = 0; i < 300 && !tokenWhenAnnounced; i++) await Bun.sleep(10)
    expect(tokenWhenAnnounced).toBe('fresh:refresh-work')
  } finally {
    unsubscribe()
  }
}, 15_000)
