// Two accounts of one provider, both expired, refreshed at the same time. When
// the refresh state was one per provider, the second caller was handed the
// first account's token.
import { APIError } from '@anthropic-ai/sdk'
import axios from 'axios'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { saveGlobalConfig, type ProviderProfile } from 'src/platform/config/config.js'
import {
  _setSecureStorageForTesting,
  type AccountCredentials,
  type AccountKind,
  type StoredAccount,
} from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getClaudeAIOAuthTokens,
  getOauthAccountInfo,
} from 'src/providers/auth/auth.js'
import {
  _resetAntigravityRefreshStateForTesting,
  refreshAntigravityAccessTokenIfNeeded,
} from 'src/providers/oauth/antigravityCredentials.js'
import { refreshCodexAccessTokenIfNeeded } from 'src/providers/oauth/codexCredentials.js'
import { refreshGithubModelsTokenIfNeeded } from 'src/providers/oauth/githubModelsCredentials.js'
import {
  invalidateKimiCredentialCache,
  readKimiCredentialsAsync,
  refreshKimiAccessTokenIfNeeded,
} from 'src/providers/oauth/kimiCredentials.js'
import { refreshXaiAccessTokenIfNeeded } from 'src/providers/oauth/xaiCredentials.js'
import {
  invalidateZaiCredentialCache,
  refreshZaiAccessTokenIfNeeded,
} from 'src/providers/oauth/zaiCredentials.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import {
  DEFAULT_CODEX_BASE_URL,
  DEFAULT_XAI_BASE_URL,
  resolveCodexApiCredentials,
} from 'src/providers/presets/providerConfig.js'
import { getProviderProfiles } from 'src/providers/presets/providerProfiles.js'
import {
  getCodexLimits,
  recordCodexLimits,
  resetCodexLimitsForTesting,
} from 'src/providers/codexLimits.js'
import {
  clearProviderRateLimit,
  clearProviderRateLimitForModel,
  getProviderRateLimit,
  publishProviderRateLimit,
} from 'src/providers/rateLimitState.js'
import { withRetry } from 'src/providers/transport/withRetry.js'
import { withOAuth401Retry } from 'src/shared/http.js'

const WORK = 'provider_work'
const HOME = 'provider_home'
const ENV = ['CLAUDIN_SIMPLE', 'CODEX_API_KEY', 'CODEX_HOME', 'CODEX_AUTH_JSON_PATH'] as const
const savedEnv = ENV.map(key => [key, process.env[key]] as const)
const realFetch = globalThis.fetch

let storage: MemorySecureStorage

function useAccounts<K extends AccountKind>(kind: K, work: AccountCredentials[K], home: AccountCredentials[K]): void {
  storage = createMemorySecureStorage({
    accounts: {
      [WORK]: { kind, credentials: work } as unknown as StoredAccount,
      [HOME]: { kind, credentials: home } as unknown as StoredAccount,
    },
  })
  _setSecureStorageForTesting(storage)
  invalidateKimiCredentialCache()
  invalidateZaiCredentialCache()
}

function useProfiles(activeId: string, overrides: Partial<ProviderProfile> = {}): void {
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: [WORK, HOME].map(id => ({
      id,
      name: id,
      provider: 'openai' as const,
      baseUrl: DEFAULT_CODEX_BASE_URL,
      model: 'codexplan',
      ...overrides,
    })),
    activeProviderProfileId: activeId,
  }))
  invalidateActiveProviderCache()
}

const tokenOf = (id: string): string | undefined => storage.data.accounts?.[id]?.credentials.accessToken

/** A token endpoint that answers `fresh:<refresh token>`, slowly, so both requests overlap. */
function answerRefreshes(): string[] {
  const asked: string[] = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const refreshToken = new URLSearchParams(String(init?.body)).get('refresh_token') ?? ''
    asked.push(refreshToken)
    await Bun.sleep(10)
    return Response.json({ access_token: `fresh:${refreshToken}`, refresh_token: `${refreshToken}+`, expires_in: 3600 })
  }) as unknown as typeof fetch
  return asked
}

beforeEach(() => {
  for (const key of ENV) delete process.env[key]
  process.env.CODEX_HOME = '/nonexistent-codex-home'
  _resetAntigravityRefreshStateForTesting()
  useProfiles(WORK)
})

afterEach(() => {
  globalThis.fetch = realFetch
  _setSecureStorageForTesting(null)
  invalidateKimiCredentialCache()
  invalidateZaiCredentialCache()
  _resetAntigravityRefreshStateForTesting()
  saveGlobalConfig(current => ({ ...current, providerProfiles: undefined, activeProviderProfileId: undefined }))
  invalidateActiveProviderCache()
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const expired = (name: string) => ({ accessToken: `old:${name}`, refreshToken: name, expiresAt: 1 })

describe('two accounts refreshing at once each get their own token', () => {
  const refreshers = {
    xai: (profileId: string) => refreshXaiAccessTokenIfNeeded({ force: true, profileId }),
    kimiCode: (profileId: string) => refreshKimiAccessTokenIfNeeded({ force: true, profileId }),
    codex: (profileId: string) => refreshCodexAccessTokenIfNeeded({ force: true, profile: { profileId } }),
  } as const

  test.each(Object.keys(refreshers) as Array<keyof typeof refreshers>)('%s', async kind => {
    useAccounts(kind, expired('work'), expired('home'))
    const asked = answerRefreshes()

    const [work, home] = await Promise.all([refreshers[kind](WORK), refreshers[kind](HOME)])

    expect(asked.sort()).toEqual(['home', 'work'])
    expect(work.credentials).toMatchObject({ accessToken: 'fresh:work', profileId: WORK })
    expect(home.credentials).toMatchObject({ accessToken: 'fresh:home', profileId: HOME })
    expect([tokenOf(WORK), tokenOf(HOME)]).toEqual(['fresh:work', 'fresh:home'])
  })

  test('antigravity', async () => {
    useAccounts('antigravity', expired('work'), expired('home'))
    const deps = {
      requestRefresh: async (refreshToken: string) => {
        await Bun.sleep(10)
        return { access_token: `fresh:${refreshToken}`, expires_in: 3600 }
      },
    }

    await Promise.all([WORK, HOME].map(profileId => refreshAntigravityAccessTokenIfNeeded({ force: true, profileId }, deps)))

    expect([tokenOf(WORK), tokenOf(HOME)]).toEqual(['fresh:work', 'fresh:home'])
  })

  test('zaiCodingPlan', async () => {
    const session = (name: string) => ({
      businessToken: name,
      businessExpiresAt: Date.now() + 86_400_000,
      organizationId: 'org',
      projectId: 'proj',
      apiKeyId: `key-${name}`,
      accessToken: `old:${name}`,
      expiresAt: 1,
    })
    useAccounts('zaiCodingPlan', session('work'), session('home'))
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      await Bun.sleep(10)
      const name = /work|home/.exec(JSON.stringify([_url, init?.body, [...new Headers(init?.headers)]]))?.[0]
      return Response.json({ code: 200, data: { enabled: true, accessToken: `fresh:${name}`, expiresIn: 18_000 }, success: true })
    }) as unknown as typeof fetch

    await Promise.all([WORK, HOME].map(profileId => refreshZaiAccessTokenIfNeeded({ force: true, profileId, fetchImpl })))

    expect([tokenOf(WORK), tokenOf(HOME)]).toEqual(['fresh:work', 'fresh:home'])
  })
})

test('one account failing to refresh does not hold the other back', async () => {
  useAccounts('xai', expired('work'), expired('home'))
  globalThis.fetch = (async () => new Response('{"error":"invalid_grant"}', { status: 400 })) as unknown as typeof fetch
  await expect(refreshXaiAccessTokenIfNeeded({ profileId: WORK })).rejects.toThrow()

  answerRefreshes()

  expect((await refreshXaiAccessTokenIfNeeded({ profileId: WORK })).refreshed).toBe(false)
  expect((await refreshXaiAccessTokenIfNeeded({ profileId: HOME })).refreshed).toBe(true)
})

test('a switch during a refresh leaves the token with the account it was asked for', async () => {
  useAccounts('xai', expired('work'), expired('home'))
  answerRefreshes()

  const pending = refreshXaiAccessTokenIfNeeded({ force: true })
  await Bun.sleep(2)
  useProfiles(HOME)
  await pending

  expect([tokenOf(WORK), tokenOf(HOME)]).toEqual(['fresh:work', 'old:home'])
})

test('the cached Kimi read follows the active profile', async () => {
  useAccounts('kimiCode', { accessToken: 'work' }, { accessToken: 'home' })

  expect((await readKimiCredentialsAsync())?.accessToken).toBe('work')
  useProfiles(HOME)
  expect((await readKimiCredentialsAsync())?.accessToken).toBe('home')
})

test('Codex credentials are the active profile\'s, or the named one\'s', () => {
  useAccounts('codex', { accessToken: 'work', accountId: 'acct_work' }, { accessToken: 'home', accountId: 'acct_home' })

  expect(resolveCodexApiCredentials({})).toMatchObject({ apiKey: 'work', accountId: 'acct_work' })
  expect(resolveCodexApiCredentials({}, { profileId: HOME })).toMatchObject({ apiKey: 'home', accountId: 'acct_home' })
})

test('a Copilot refresh writes the profile it was for and leaves the other account', async () => {
  useProfiles(HOME, { baseUrl: 'https://api.githubcopilot.com', extras: { githubToken: 'placeholder' } })
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: current.providerProfiles?.map(p => ({
      ...p,
      apiKey: `tid=${p.id};exp=1`,
      extras: { githubToken: `tid=${p.id};exp=1` },
    })),
  }))
  useAccounts(
    'githubModels',
    { accessToken: `tid=${WORK};exp=1`, oauthAccessToken: 'ghu_work' },
    { accessToken: `tid=${HOME};exp=1`, oauthAccessToken: 'ghu_home' },
  )
  const expiresAt = Math.floor(Date.now() / 1000) + 3600
  const authorizations: Array<string | null> = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    authorizations.push(new Headers(init?.headers).get('authorization'))
    return Response.json({
      token: `tid=fresh;exp=${expiresAt}`,
      expires_at: expiresAt,
      refresh_in: 1500,
      endpoints: { api: 'https://api.githubcopilot.com' },
    })
  }) as unknown as typeof fetch

  expect(await refreshGithubModelsTokenIfNeeded()).toBe(true)

  expect(authorizations.join()).toContain('ghu_home')
  expect(tokenOf(HOME)).toBe(`tid=fresh;exp=${expiresAt}`)
  expect(tokenOf(WORK)).toBe(`tid=${WORK};exp=1`)
  expect(getProviderProfiles().map(p => p.extras?.githubToken)).toEqual([`tid=${WORK};exp=1`, `tid=fresh;exp=${expiresAt}`])
})

describe('a 401 on a request that was out when the user switched accounts', () => {
  test('refreshes the account it was sent with, and the retry goes out as the new one', async () => {
    useProfiles(WORK, { baseUrl: DEFAULT_XAI_BASE_URL, model: 'grok-4' })
    useAccounts('xai', expired('work'), expired('home'))
    const asked = answerRefreshes()
    let attempts = 0
    const run = withRetry(
      async () => ({}) as never,
      async () => {
        attempts++
        if (attempts > 1) return 'ok'
        useProfiles(HOME, { baseUrl: DEFAULT_XAI_BASE_URL, model: 'grok-4' })
        throw new APIError(401, undefined, 'expired', new Headers({ 'retry-after-ms': '0' }))
      },
      { model: 'grok-4', thinkingConfig: { type: 'disabled' }, maxRetries: 2 },
    )
    let step = await run.next()
    while (!step.done) step = await run.next()

    expect(step.value).toBe('ok')
    expect(asked).toEqual(['work'])
    expect([tokenOf(WORK), tokenOf(HOME)]).toEqual(['fresh:work', 'old:home'])
  })
})

describe('claude.ai', () => {
  const ANTHROPIC = { provider: 'anthropic' as const, baseUrl: 'https://api.anthropic.com', model: '' }
  const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
  let configDir: string
  let post: ReturnType<typeof spyOn>
  let asked: string[]

  const login = (name: string) => ({
    ...expired(name),
    scopes: ['user:inference', 'user:profile'],
    subscriptionType: 'max' as const,
    rateLimitTier: 'default_claude_max_5x',
    account: {
      accountUuid: name,
      emailAddress: `${name}@example.test`,
      billingType: 'stripe_subscription',
      accountCreatedAt: 'a',
      subscriptionCreatedAt: 's',
    },
  })

  beforeEach(() => {
    // The refresh takes a lock on the config dir.
    configDir = mkdtempSync(join(tmpdir(), 'claudin-isolation-'))
    process.env.CLAUDIN_CONFIG_DIR = configDir
    useProfiles(WORK, ANTHROPIC)
    useAccounts('claudeAiOauth', login('work'), login('home'))
    asked = []
    post = spyOn(axios, 'post').mockImplementation((async (_url: string, body: unknown) => {
      const { refresh_token: refreshToken } = body as { refresh_token: string }
      asked.push(refreshToken)
      await Bun.sleep(10)
      return {
        status: 200,
        data: {
          access_token: `fresh:${refreshToken}`,
          refresh_token: `${refreshToken}+`,
          expires_in: 28_800,
          scope: 'user:inference user:profile',
        },
      }
    }) as unknown as typeof axios.post)
  })

  afterEach(() => {
    post.mockRestore()
    if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
    else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
    rmSync(configDir, { recursive: true, force: true })
  })

  test('two accounts refreshing at once each get their own token, and keep whose they are', async () => {
    await Promise.all([WORK, HOME].map(profileId => checkAndRefreshOAuthTokenIfNeeded({ profileId })))

    expect(asked.sort()).toEqual(['home', 'work'])
    expect(getClaudeAIOAuthTokens(WORK)).toMatchObject({ accessToken: 'fresh:work', account: { accountUuid: 'work' } })
    expect(getClaudeAIOAuthTokens(HOME)).toMatchObject({ accessToken: 'fresh:home', account: { accountUuid: 'home' } })
  }, 15_000)

  test('a switch during a refresh leaves the token with the account it was asked for', async () => {
    const pending = checkAndRefreshOAuthTokenIfNeeded()
    await Bun.sleep(2)
    useProfiles(HOME, ANTHROPIC)
    await pending

    expect([tokenOf(WORK), tokenOf(HOME)]).toEqual(['fresh:work', 'old:home'])
  })

  test('the token and the account are those of the profile in use', () => {
    expect([getClaudeAIOAuthTokens()?.accessToken, getOauthAccountInfo()?.emailAddress]).toEqual(['old:work', 'work@example.test'])
    useProfiles(HOME, ANTHROPIC)
    expect([getClaudeAIOAuthTokens()?.accessToken, getOauthAccountInfo()?.emailAddress]).toEqual(['old:home', 'home@example.test'])
  })

  test('a 401 that lands after a switch refreshes the account the request went out as', async () => {
    let attempts = 0
    const run = withRetry(
      async () => ({ authToken: getClaudeAIOAuthTokens()?.accessToken }) as never,
      async () => {
        attempts++
        if (attempts > 1) return 'ok'
        useProfiles(HOME, ANTHROPIC)
        throw new APIError(401, undefined, 'expired', new Headers({ 'retry-after-ms': '0' }))
      },
      { model: 'claude', thinkingConfig: { type: 'disabled' }, maxRetries: 2 },
    )
    let step = await run.next()
    while (!step.done) step = await run.next()

    expect(asked).toEqual(['work'])
    expect([tokenOf(WORK), tokenOf(HOME)]).toEqual(['fresh:work', 'old:home'])
  })

  test('so does a 401 on the account endpoints', async () => {
    let attempts = 0
    await withOAuth401Retry(async () => {
      attempts++
      if (attempts > 1) return
      useProfiles(HOME, ANTHROPIC)
      throw new axios.AxiosError('expired', undefined, undefined, undefined, { status: 401 } as never)
    })

    expect(asked).toEqual(['work'])
  })
})

describe('live limits', () => {
  afterEach(() => {
    clearProviderRateLimit()
    resetCodexLimitsForTesting()
  })

  test("one account's rate limit is not shown, nor cleared, by the other", () => {
    publishProviderRateLimit({
      kind: 'window',
      source: 'retry-after',
      resetsAtMs: Date.now() + 60_000,
      providerLabel: 'Codex · work',
      profileId: WORK,
      model: 'gpt-5',
      observedAtMs: Date.now(),
    })
    expect(getProviderRateLimit()).not.toBeNull()

    useProfiles(HOME)
    expect(getProviderRateLimit()).toBeNull()
    clearProviderRateLimitForModel('gpt-5', HOME)

    useProfiles(WORK)
    expect(getProviderRateLimit()?.profileId).toBe(WORK)
    clearProviderRateLimitForModel('gpt-5', WORK)
    expect(getProviderRateLimit()).toBeNull()
  })

  test("the Codex windows are the active account's", () => {
    const usage = (usedPercent: number) => ({
      snapshots: [{ limitName: 'codex', primary: { usedPercent, windowMinutes: 300 } }],
    })
    recordCodexLimits(usage(92))

    useProfiles(HOME)
    expect(getCodexLimits()).toBeUndefined()
    recordCodexLimits(usage(3))

    useProfiles(WORK)
    expect(getCodexLimits()).toEqual(usage(92))
  })
})
