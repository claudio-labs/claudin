import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { resetGlobalConfigForTests, saveGlobalConfig } from 'src/platform/config/config.js'
import {
  _setSecureStorageForTesting,
  type LegacyAccountSlots,
  type SecureStorage,
} from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
  loginIn,
  storedLogins,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  _resetAntigravityRefreshStateForTesting,
  AntigravityTokenRefreshError,
  clearAntigravityCredentials,
  credentialsFromTokenResponse,
  readAntigravityCredentials,
  readAntigravityCredentialsAsync,
  refreshAntigravityAccessTokenIfNeeded,
  replaceAntigravityLogin,
  saveAntigravityCredentials,
  type AntigravityCredentialBlob,
} from 'src/providers/oauth/antigravityCredentials.js'
import type { GoogleTokenResponse } from 'src/providers/oauth/antigravityOAuthShared.js'
import * as antigravityHttp from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'
import { ANTIGRAVITY_BASE_URL } from 'src/providers/shims/gemini/antigravity/identity.js'

const originalSimple = process.env.CLAUDIN_SIMPLE
let store: MemorySecureStorage

function useStore(blob?: Record<string, unknown>, others: LegacyAccountSlots = {}): MemorySecureStorage {
  store = createMemorySecureStorage(
    storedLogins({ ...others, ...(blob && { antigravity: blob as AntigravityCredentialBlob }) }),
  )
  _setSecureStorageForTesting(store)
  return store
}

function stored(): Record<string, unknown> | undefined {
  return loginIn(store.data, 'antigravity')
}

function throwingStore(error: unknown): SecureStorage {
  return {
    name: 'throwing',
    read: () => {
      throw error
    },
    readAsync: async () => {
      throw error
    },
    update: () => ({ success: true }),
    delete: () => true,
  }
}

beforeEach(() => {
  delete process.env.CLAUDIN_SIMPLE
  _resetAntigravityRefreshStateForTesting()
  useStore()
})

afterEach(() => {
  if (originalSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = originalSimple
  _setSecureStorageForTesting(null)
  _resetAntigravityRefreshStateForTesting()
})

describe('read', () => {
  test('normalize keeps the well-formed fields and drops the rest', async () => {
    useStore({
      accessToken: '  tok  ',
      refreshToken: '',
      email: 5,
      project: ' aicode-consumers ',
      tierId: 'free-tier',
      tierName: '   ',
      profileId: 'p1',
      expiresAt: 'soon',
      lastRefreshAt: Number.NaN,
      lastRefreshFailureAt: Number.POSITIVE_INFINITY,
      unknown: 'x',
    })
    const expected = { accessToken: 'tok', project: 'aicode-consumers', tierId: 'free-tier', profileId: 'p1' }
    expect(readAntigravityCredentials()).toEqual(expected)
    expect(await readAntigravityCredentialsAsync()).toEqual(expected)
  })

  test('numbers that are finite are kept', () => {
    useStore({ accessToken: 't', expiresAt: 10, lastRefreshAt: 20, lastRefreshFailureAt: 30 })
    expect(readAntigravityCredentials()).toEqual({ profileId: 'p1', accessToken: 't', expiresAt: 10, lastRefreshAt: 20, lastRefreshFailureAt: 30 })
  })

  test('no access token, no blob, or not an object → undefined', async () => {
    useStore({ refreshToken: 'r' })
    expect(readAntigravityCredentials()).toBeUndefined()
    useStore()
    expect(readAntigravityCredentials()).toBeUndefined()
    expect(await readAntigravityCredentialsAsync()).toBeUndefined()
    useStore('a string' as unknown as Record<string, unknown>)
    expect(readAntigravityCredentials()).toBeUndefined()
  })

  test('a storage that throws reads as signed out (ENOENT and any other error)', async () => {
    const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' })
    _setSecureStorageForTesting(throwingStore(enoent))
    expect(readAntigravityCredentials()).toBeUndefined()
    expect(await readAntigravityCredentialsAsync()).toBeUndefined()
    _setSecureStorageForTesting(throwingStore(new Error('vault locked')))
    expect(readAntigravityCredentials()).toBeUndefined()
    expect(await readAntigravityCredentialsAsync()).toBeUndefined()
  })

  test('bare mode reads nothing', async () => {
    useStore({ accessToken: 't' })
    process.env.CLAUDIN_SIMPLE = '1'
    expect(readAntigravityCredentials()).toBeUndefined()
    expect(await readAntigravityCredentialsAsync()).toBeUndefined()
  })
})

describe('save', () => {
  test('merges over the stored blob and keeps the other providers', () => {
    useStore(
      { accessToken: 'old', refreshToken: 'r', email: 'user@example.com', project: 'p', lastRefreshFailureAt: 5 },
      { xai: { profileId: 'p-xai', accessToken: 'xai-token' } },
    )
    expect(saveAntigravityCredentials({ profileId: 'p1', accessToken: 'new', lastRefreshAt: 10 })).toEqual({ success: true })
    expect(stored()).toEqual({
      profileId: 'p1',
      accessToken: 'new',
      refreshToken: 'r',
      email: 'user@example.com',
      project: 'p',
      lastRefreshAt: 10,
      lastRefreshFailureAt: undefined,
    })
    expect(loginIn(store.data, 'xai')).toEqual({ profileId: 'p-xai', accessToken: 'xai-token' })
  })

  test('the refresh failure comes only from the new blob', () => {
    useStore({ accessToken: 'a' })
    saveAntigravityCredentials({ profileId: 'p1', accessToken: 'a', lastRefreshFailureAt: 42 })
    expect(stored()?.lastRefreshFailureAt).toBe(42)
    saveAntigravityCredentials({ profileId: 'p1', accessToken: 'b' })
    expect(stored()?.lastRefreshFailureAt).toBeUndefined()
  })

  test('lastRefreshAt defaults to now', () => {
    const before = Date.now()
    saveAntigravityCredentials({ profileId: 'p1', accessToken: 'a' })
    expect(stored()?.lastRefreshAt as number).toBeGreaterThanOrEqual(before)
  })

  test('incomplete credentials are refused without writing', () => {
    expect(saveAntigravityCredentials({ profileId: 'p1', accessToken: '  ' })).toEqual({
      success: false,
      warning: 'Antigravity credentials are incomplete.',
    })
    expect(store.updates).toBe(0)
  })

  test('a failed update is returned as is', () => {
    store.failUpdates = true
    expect(saveAntigravityCredentials({ profileId: 'p1', accessToken: 'a' })).toEqual({
      success: false,
      warning: 'memory store refused the update',
    })
  })

  test('bare mode does not write', () => {
    process.env.CLAUDIN_SIMPLE = '1'
    expect(saveAntigravityCredentials({ profileId: 'p1', accessToken: 'a' })).toEqual({
      success: false,
      warning: 'Bare mode: secure storage is disabled.',
    })
    expect(store.updates).toBe(0)
  })
})

describe('clear', () => {
  test('removes only the Antigravity entry', () => {
    useStore({ accessToken: 'a' }, { xai: { profileId: 'p-xai', accessToken: 'x' } })
    expect(clearAntigravityCredentials('p1')).toEqual({ success: true })
    expect(stored()).toBeUndefined()
    expect(loginIn(store.data, 'xai')).toEqual({ profileId: 'p-xai', accessToken: 'x' })
  })

  test('a failed update says why', () => {
    useStore({ accessToken: 'a' })
    store.failUpdates = true
    expect(clearAntigravityCredentials('p1')).toEqual({ success: false, warning: 'memory store refused the update' })
    expect(stored()).toEqual({ profileId: 'p1', accessToken: 'a' })
  })

  test('a failed update with no warning gets a generic one', () => {
    _setSecureStorageForTesting({
      name: 'silent-failure',
      read: () => storedLogins({ antigravity: { accessToken: 'a' } }),
      readAsync: async () => ({}),
      update: () => ({ success: false }),
      delete: () => true,
    })
    expect(clearAntigravityCredentials('p1')).toEqual({ success: false, warning: 'secure storage update failed' })
  })

  test('bare mode succeeds without touching storage', () => {
    useStore({ accessToken: 'a' })
    process.env.CLAUDIN_SIMPLE = '1'
    expect(clearAntigravityCredentials('p1')).toEqual({ success: true })
    expect(store.updates).toBe(0)
  })
})

describe('credentialsFromTokenResponse', () => {
  const now = 1_000_000

  test('expiry is now plus expires_in seconds', () => {
    const blob = credentialsFromTokenResponse({ access_token: ' a ', refresh_token: 'r', expires_in: 120 }, {}, now)
    expect(blob).toEqual({
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: now + 120_000,
      lastRefreshAt: now,
      lastRefreshFailureAt: undefined,
    })
  })

  test.each([undefined, 0, -5, Number.NaN])('expires_in %p → an hour', expiresIn => {
    const blob = credentialsFromTokenResponse({ access_token: 'a', expires_in: expiresIn }, {}, now)
    expect(blob.expiresAt).toBe(now + 3_600_000)
  })

  test('the refresh token and account fields carry over; a new refresh token wins', () => {
    const previous = { accessToken: 'old', refreshToken: 'old-r', email: 'e', project: 'p', lastRefreshFailureAt: 9 }
    const carried = credentialsFromTokenResponse({ access_token: 'new' }, previous, now)
    expect(carried).toMatchObject({ accessToken: 'new', refreshToken: 'old-r', email: 'e', project: 'p' })
    expect(carried.lastRefreshFailureAt).toBeUndefined()
    expect(credentialsFromTokenResponse({ access_token: 'new', refresh_token: 'new-r' }, previous, now).refreshToken).toBe(
      'new-r',
    )
  })

  test('no access token is an error', () => {
    expect(() => credentialsFromTokenResponse({ refresh_token: 'r' })).toThrow('Antigravity sign-in returned no access token.')
  })
})

describe('refreshAntigravityAccessTokenIfNeeded', () => {
  function deps(impl: (refreshToken: string) => Promise<GoogleTokenResponse>) {
    const calls: string[] = []
    return {
      calls,
      deps: {
        requestRefresh: (refreshToken: string) => {
          calls.push(refreshToken)
          return impl(refreshToken)
        },
      },
    }
  }
  const ok = async (): Promise<GoogleTokenResponse> => ({ access_token: 'fresh', expires_in: 3600 })

  test('no stored login → nothing to refresh', async () => {
    const d = deps(ok)
    expect(await refreshAntigravityAccessTokenIfNeeded({}, d.deps)).toEqual({ refreshed: false })
    expect(d.calls).toEqual([])
  })

  test('no refresh token → the stored login as is, even forced', async () => {
    useStore({ accessToken: 'a', expiresAt: 0 })
    const d = deps(ok)
    expect(await refreshAntigravityAccessTokenIfNeeded({ force: true }, d.deps)).toEqual({
      refreshed: false,
      credentials: { profileId: 'p1', accessToken: 'a', expiresAt: 0 },
    })
    expect(d.calls).toEqual([])
  })

  test('not due (far expiry, or none recorded) → no refresh', async () => {
    const d = deps(ok)
    useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 10 * 60_000 })
    expect((await refreshAntigravityAccessTokenIfNeeded({}, d.deps)).refreshed).toBe(false)
    useStore({ accessToken: 'a', refreshToken: 'r' })
    expect((await refreshAntigravityAccessTokenIfNeeded({}, d.deps)).refreshed).toBe(false)
    expect(d.calls).toEqual([])
  })

  test('due within the minute of skew → refreshed and saved, account fields kept', async () => {
    useStore({ accessToken: 'a', refreshToken: 'r', email: 'user@example.com', expiresAt: Date.now() + 30_000 })
    const d = deps(ok)
    const result = await refreshAntigravityAccessTokenIfNeeded({}, d.deps)
    expect(d.calls).toEqual(['r'])
    expect(result.refreshed).toBe(true)
    expect(result.credentials).toMatchObject({ accessToken: 'fresh', refreshToken: 'r', email: 'user@example.com' })
    expect(stored()).toMatchObject({ accessToken: 'fresh', refreshToken: 'r', email: 'user@example.com' })
    expect(stored()?.expiresAt as number).toBeGreaterThan(Date.now() + 3_000_000)
  })

  test('refreshed but not saved still hands back the new token', async () => {
    useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
    store.failUpdates = true
    const result = await refreshAntigravityAccessTokenIfNeeded({}, deps(ok).deps)
    expect(result).toMatchObject({ refreshed: true, credentials: { accessToken: 'fresh' } })
  })

  test('a recent failure holds the refresh off; an old one does not', async () => {
    const d = deps(ok)
    useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0, lastRefreshFailureAt: Date.now() - 10_000 })
    expect(await refreshAntigravityAccessTokenIfNeeded({}, d.deps)).toMatchObject({ refreshed: false })
    expect(d.calls).toEqual([])
    useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0, lastRefreshFailureAt: Date.now() - 61_000 })
    expect(await refreshAntigravityAccessTokenIfNeeded({}, d.deps)).toMatchObject({ refreshed: true })
    expect(d.calls).toEqual(['r'])
  })

  test('force skips the cooldown and the clock', async () => {
    const d = deps(ok)
    useStore({
      accessToken: 'a',
      refreshToken: 'r',
      expiresAt: Date.now() + 60 * 60_000,
      lastRefreshFailureAt: Date.now() - 1_000,
    })
    expect(await refreshAntigravityAccessTokenIfNeeded({ force: true }, d.deps)).toMatchObject({ refreshed: true })
    expect(d.calls).toEqual(['r'])
    expect(stored()?.lastRefreshFailureAt).toBeUndefined()
  })

  test('concurrent calls share one refresh', async () => {
    useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
    let release!: (value: GoogleTokenResponse) => void
    const d = deps(() => new Promise(resolve => (release = resolve)))
    const first = refreshAntigravityAccessTokenIfNeeded({}, d.deps)
    // Let the first call reach the request before the second one reads.
    while (d.calls.length === 0) await new Promise(resolve => setTimeout(resolve, 1))
    const second = refreshAntigravityAccessTokenIfNeeded({ force: true }, d.deps)
    // And the second one reach the in-flight check while the first is pending.
    await new Promise(resolve => setTimeout(resolve, 5))
    release({ access_token: 'shared' })
    const [a, b] = await Promise.all([first, second])
    expect(d.calls).toEqual(['r'])
    expect(a).toBe(b)
    expect(a.credentials?.accessToken).toBe('shared')
  })

  test('a failure is stored, rethrown, and starts the cooldown', async () => {
    useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
    const d = deps(async () => {
      throw new Error('invalid_grant')
    })
    const before = Date.now()
    await expect(refreshAntigravityAccessTokenIfNeeded({}, d.deps)).rejects.toThrow('invalid_grant')
    expect(stored()).toMatchObject({ accessToken: 'a', refreshToken: 'r' })
    expect(stored()?.lastRefreshFailureAt as number).toBeGreaterThanOrEqual(before)
    expect(await refreshAntigravityAccessTokenIfNeeded({}, d.deps)).toMatchObject({ refreshed: false })
    expect(d.calls).toEqual(['r'])
  })

  test('a failure the store cannot record still holds the refresh off in memory', async () => {
    useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
    store.failUpdates = true
    const d = deps(async () => {
      throw new Error('network down')
    })
    await expect(refreshAntigravityAccessTokenIfNeeded({}, d.deps)).rejects.toThrow('network down')
    expect(stored()?.lastRefreshFailureAt).toBeUndefined()
    expect(await refreshAntigravityAccessTokenIfNeeded({}, d.deps)).toMatchObject({ refreshed: false })
    expect(d.calls).toEqual(['r'])
  })

  test('a successful save clears the in-memory cooldown', async () => {
    useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
    store.failUpdates = true
    await expect(
      refreshAntigravityAccessTokenIfNeeded({}, { requestRefresh: async () => Promise.reject(new Error('x')) }),
    ).rejects.toThrow('x')
    store.failUpdates = false
    saveAntigravityCredentials({ profileId: 'p1', accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
    const d = deps(ok)
    expect(await refreshAntigravityAccessTokenIfNeeded({}, d.deps)).toMatchObject({ refreshed: true })
  })

  test('the default refresh goes out on the agy HTTP client (stopped before any socket)', async () => {
    // An unparseable proxy URL makes the client's agent lookup throw while the
    // request options are built, before a connection exists, so nothing
    // reaches Google and the failure path runs as for a real network error.
    const proxyKeys = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'no_proxy', 'NO_PROXY'] as const
    const clientKeys = ['ANTIGRAVITY_OAUTH_CLIENT_ID', 'ANTIGRAVITY_OAUTH_CLIENT_SECRET'] as const
    const saved = [...proxyKeys, ...clientKeys].map(key => [key, process.env[key]] as const)
    for (const key of proxyKeys) delete process.env[key]
    process.env.https_proxy = 'http://[not-a-proxy'
    process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = 'test-client'
    process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = 'test-secret'
    try {
      useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
      await expect(refreshAntigravityAccessTokenIfNeeded({ force: true })).rejects.toThrow(/cannot be parsed as a URL|Invalid URL/)
      expect(stored()?.lastRefreshFailureAt).toBeNumber()

      // Without the OAuth client the default refresh fails before any request.
      for (const key of clientKeys) delete process.env[key]
      useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
      await expect(refreshAntigravityAccessTokenIfNeeded({ force: true })).rejects.toThrow(
        'set ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET',
      )
      expect(stored()?.lastRefreshFailureAt).toBeNumber()
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test('bare mode never refreshes', async () => {
    useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
    process.env.CLAUDIN_SIMPLE = '1'
    const d = deps(ok)
    expect(await refreshAntigravityAccessTokenIfNeeded({ force: true }, d.deps)).toEqual({ refreshed: false })
    expect(d.calls).toEqual([])
  })

  test("the token endpoint's refusal keeps its status, for codeAssist to tell a dead login from a down endpoint", async () => {
    const clientKeys = ['ANTIGRAVITY_OAUTH_CLIENT_ID', 'ANTIGRAVITY_OAUTH_CLIENT_SECRET'] as const
    const saved = clientKeys.map(key => [key, process.env[key]] as const)
    process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = 'test-client'
    process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = 'test-secret'
    const fetchSpy = spyOn(antigravityHttp, 'antigravityFetch').mockImplementation(async () =>
      Response.json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, { status: 400 }),
    )
    try {
      useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
      const error = (await refreshAntigravityAccessTokenIfNeeded({ force: true }).catch((e: unknown) => e)) as Error
      expect(error).toBeInstanceOf(AntigravityTokenRefreshError)
      expect((error as AntigravityTokenRefreshError).status).toBe(400)
      expect(error.message).toBe('Antigravity token refresh failed (invalid_grant): Token has been expired or revoked.')
    } finally {
      fetchSpy.mockRestore()
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  // A sign-in or a sign-out that lands while the token request is out: the
  // token that comes back belongs to the login that was replaced, so it must
  // not be written over the new one, nor bring a cleared one back.
  describe('the login changes while the request is out', () => {
    const NEW_LOGIN = { profileId: 'p1', accessToken: 'new', refreshToken: 'r-new', email: 'b@example.com' }

    beforeEach(() => {
      useStore({ accessToken: 'old', refreshToken: 'r-old', email: 'a@example.com', project: 'p-a', expiresAt: 0 })
    })

    test('a new sign-in is kept, and handed back instead of the old account', async () => {
      const d = deps(async () => {
        replaceAntigravityLogin(NEW_LOGIN)
        return { access_token: 'old-fresh', expires_in: 3600 }
      })
      const result = await refreshAntigravityAccessTokenIfNeeded({ force: true }, d.deps)
      expect(stored()).toMatchObject(NEW_LOGIN)
      expect(stored()?.project).toBeUndefined()
      expect(result.refreshed).toBe(false)
      expect(result.credentials).toMatchObject(NEW_LOGIN)
    })

    test('a sign-out is not undone', async () => {
      const d = deps(async () => {
        clearAntigravityCredentials('p1')
        return { access_token: 'old-fresh', expires_in: 3600 }
      })
      const result = await refreshAntigravityAccessTokenIfNeeded({ force: true }, d.deps)
      expect(stored()).toBeUndefined()
      expect(result).toEqual({ refreshed: false })
    })

    test("the old login's failed refresh neither marks the new one nor holds its refresh off", async () => {
      const d = deps(async () => {
        replaceAntigravityLogin(NEW_LOGIN)
        throw new Error('network down')
      })
      const result = await refreshAntigravityAccessTokenIfNeeded({ force: true }, d.deps)
      expect(stored()).toMatchObject(NEW_LOGIN)
      expect(stored()?.lastRefreshFailureAt).toBeUndefined()
      expect(result.credentials).toMatchObject(NEW_LOGIN)
      // Written straight to the store, so nothing resets the in-memory cooldown.
      store.data = storedLogins({ antigravity: { ...NEW_LOGIN, expiresAt: 0 } })
      expect(await refreshAntigravityAccessTokenIfNeeded({}, deps(ok).deps)).toMatchObject({ refreshed: true })
    })
  })

  // The pair that issued the login is the one its profile keeps in
  // config.json (extras.oauthClientId / oauthClientSecret); the env pair is
  // only the fallback for a profile without one.
  describe("the default refresh's OAuth client", () => {
    const clientKeys = ['ANTIGRAVITY_OAUTH_CLIENT_ID', 'ANTIGRAVITY_OAUTH_CLIENT_SECRET'] as const
    const savedEnv = clientKeys.map(key => [key, process.env[key]] as const)
    let clientIds: Array<string | null> = []
    let secrets: Array<string | null> = []
    let fetchSpy: ReturnType<typeof spyOn<typeof antigravityHttp, 'antigravityFetch'>>

    beforeEach(() => {
      process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = 'env-id.apps.googleusercontent.com'
      process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = 'env-secret'
      clientIds = []
      secrets = []
      fetchSpy = spyOn(antigravityHttp, 'antigravityFetch').mockImplementation(async req => {
        const form = new URLSearchParams(String(req.body))
        clientIds.push(form.get('client_id'))
        secrets.push(form.get('client_secret'))
        return Response.json({ access_token: 'fresh', expires_in: 3600 })
      })
    })

    afterEach(() => {
      fetchSpy.mockRestore()
      resetGlobalConfigForTests()
      for (const [key, value] of savedEnv) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    })

    function seedProfile(extras?: Record<string, string>): void {
      saveGlobalConfig(current => ({
        ...current,
        providerProfiles: [
          {
            id: 'ag',
            name: 'Google Antigravity',
            provider: 'gemini',
            baseUrl: ANTIGRAVITY_BASE_URL,
            model: 'gemini-4-hydrogen',
            ...(extras && { extras }),
          },
        ],
      }))
    }

    test("the login's profile pair, not the env pair", async () => {
      seedProfile({ oauthClientId: 'profile-id.apps.googleusercontent.com', oauthClientSecret: 'profile-secret' })
      useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0, profileId: 'ag' })
      expect(await refreshAntigravityAccessTokenIfNeeded({ force: true })).toMatchObject({ refreshed: true })
      expect(clientIds).toEqual(['profile-id.apps.googleusercontent.com'])
      expect(secrets).toEqual(['profile-secret'])
    })

    test('a profile without a pair, or a login naming no profile, falls back to the env pair', async () => {
      seedProfile()
      useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0, profileId: 'ag' })
      await refreshAntigravityAccessTokenIfNeeded({ force: true })
      useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0 })
      await refreshAntigravityAccessTokenIfNeeded({ force: true })
      expect(clientIds).toEqual(['env-id.apps.googleusercontent.com', 'env-id.apps.googleusercontent.com'])
    })

    test('no pair anywhere fails before any request, naming both fixes', async () => {
      for (const key of clientKeys) delete process.env[key]
      seedProfile()
      useStore({ accessToken: 'a', refreshToken: 'r', expiresAt: 0, profileId: 'ag' })
      await expect(refreshAntigravityAccessTokenIfNeeded({ force: true })).rejects.toThrow('Antigravity has no OAuth client')
      expect(clientIds).toEqual([])
    })
  })
})
