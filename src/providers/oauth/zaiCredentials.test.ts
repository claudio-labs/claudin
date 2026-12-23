import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
  loginIn,
  storedLogins,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  clearZaiCredentials,
  invalidateZaiCredentialCache,
  readZaiCredentials,
  readZaiCredentialsAsync,
  refreshZaiAccessTokenIfNeeded,
  saveZaiCredentials,
  ZaiSessionExpiredError,
  type ZaiCredentialBlob,
} from 'src/providers/oauth/zaiCredentials.js'
import { resetZaiDeviceMidForTesting } from 'src/providers/oauth/zaiHeaders.js'

const KEYS_URL = 'https://api.z.ai/api/biz/v1/organization/org-1/projects/proj-1/api_keys'

function session(overrides: Partial<ZaiCredentialBlob> = {}): ZaiCredentialBlob {
  return {
    businessToken: 'business',
    businessExpiresAt: Date.now() + 100 * 24 * 3600_000,
    organizationId: 'org-1',
    projectId: 'proj-1',
    apiKeyId: 'key-1',
    accessToken: 'access-old',
    expiresAt: Date.now() + 3600_000,
    profileId: 'profile-zai',
    ...overrides,
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function mintedResponse(token = 'access-new'): Response {
  return json({ code: 200, data: { enabled: true, accessToken: token, expiresIn: 18_000 }, success: true })
}

let storage: MemorySecureStorage
const savedSimple = process.env.CLAUDIN_SIMPLE

beforeEach(() => {
  delete process.env.CLAUDIN_SIMPLE
  storage = createMemorySecureStorage({ zaiDeviceMid: 'mid' })
  _setSecureStorageForTesting(storage)
  invalidateZaiCredentialCache()
  resetZaiDeviceMidForTesting()
})

afterEach(() => {
  _setSecureStorageForTesting(null)
  invalidateZaiCredentialCache()
  if (savedSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = savedSimple
})

describe('the session store', () => {
  test('saves under its profile beside what is already stored, and reads it back', () => {
    storage.data = { kimiDeviceId: 'kimi' }

    expect(saveZaiCredentials(session()).success).toBe(true)

    expect(storage.data.kimiDeviceId).toBe('kimi')
    expect(readZaiCredentials()).toMatchObject({ apiKeyId: 'key-1', profileId: 'profile-zai' })
    expect(loginIn(storage.data, 'zaiCodingPlan')?.lastRefreshAt).toBeNumber()
  })

  test('refuses a session missing the business token', () => {
    const result = saveZaiCredentials({ ...session(), businessToken: ' ' })

    expect(result).toEqual({ success: false, warning: 'The Z.ai session is incomplete.' })
    expect(loginIn(storage.data, 'zaiCodingPlan')).toBeUndefined()
  })

  test('refuses a session that names no profile', () => {
    saveZaiCredentials(session())

    expect(saveZaiCredentials({ ...session(), profileId: ' ', accessToken: 'access-2' }).success).toBe(false)
    expect(readZaiCredentials()).toMatchObject({ accessToken: 'access-old', profileId: 'profile-zai' })
  })

  test('the async read is cached until a write', async () => {
    saveZaiCredentials(session())
    expect((await readZaiCredentialsAsync())?.accessToken).toBe('access-old')

    storage.data = storedLogins({ zaiCodingPlan: { ...session(), accessToken: 'changed-behind' } })
    expect((await readZaiCredentialsAsync())?.accessToken).toBe('access-old')

    saveZaiCredentials({ ...session(), accessToken: 'access-3' })
    expect((await readZaiCredentialsAsync())?.accessToken).toBe('access-3')
  })

  test('the cache lasts 30 seconds, then the vault is read again', async () => {
    const realNow = Date.now
    let now = realNow()
    Date.now = () => now
    try {
      saveZaiCredentials(session())
      await readZaiCredentialsAsync()
      storage.data = storedLogins({ zaiCodingPlan: { ...session(), accessToken: 'changed-behind' } })

      now += 29_000
      expect((await readZaiCredentialsAsync())?.accessToken).toBe('access-old')
      now += 2_000
      expect((await readZaiCredentialsAsync())?.accessToken).toBe('changed-behind')
    } finally {
      Date.now = realNow
    }
  })

  test('clear removes only the Z.ai session', () => {
    storage.data = { kimiDeviceId: 'kimi', zaiDeviceMid: 'mid', ...storedLogins({ zaiCodingPlan: session()  })}

    expect(clearZaiCredentials('profile-zai').success).toBe(true)

    expect(storage.data).toEqual({ kimiDeviceId: 'kimi', zaiDeviceMid: 'mid', accounts: {} })
    expect(readZaiCredentials()).toBeUndefined()
  })

  test('a clear the vault refuses reports why', () => {
    storage.data = storedLogins({ zaiCodingPlan: session()  })
    storage.failUpdates = true

    expect(clearZaiCredentials('profile-zai')).toEqual({ success: false, warning: 'memory store refused the update' })
  })

  test('bare mode stores and reads nothing', async () => {
    process.env.CLAUDIN_SIMPLE = '1'

    expect(saveZaiCredentials(session()).success).toBe(false)
    expect(readZaiCredentials()).toBeUndefined()
    expect(await readZaiCredentialsAsync()).toBeUndefined()
    expect(await refreshZaiAccessTokenIfNeeded()).toEqual({ refreshed: false })
  })
})

describe('refreshZaiAccessTokenIfNeeded', () => {
  test('no session: nothing to refresh, so a static-key 401 keeps its own path', async () => {
    const calls: string[] = []
    const fetchImpl = (async (url: string) => {
      calls.push(url)
      return mintedResponse()
    }) as unknown as typeof fetch

    expect(await refreshZaiAccessTokenIfNeeded({ force: true, fetchImpl })).toEqual({ refreshed: false })
    expect(calls).toEqual([])
  })

  test('a token with more than two minutes left is kept', async () => {
    saveZaiCredentials(session({ expiresAt: Date.now() + 150_000 }))
    const fetchImpl = (async () => {
      throw new Error('no request expected')
    }) as unknown as typeof fetch

    const result = await refreshZaiAccessTokenIfNeeded({ fetchImpl })

    expect(result.refreshed).toBe(false)
    expect(result.credentials?.accessToken).toBe('access-old')
  })

  test('a token within two minutes of expiry is re-minted from the business token and saved', async () => {
    saveZaiCredentials(session({ expiresAt: Date.now() + 110_000 }))
    const sent: Array<{ url: string; auth: string | null }> = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      sent.push({ url, auth: new Headers(init?.headers).get('authorization') })
      return mintedResponse()
    }) as unknown as typeof fetch

    const result = await refreshZaiAccessTokenIfNeeded({ fetchImpl })

    expect(result.refreshed).toBe(true)
    expect(sent).toEqual([{ url: `${KEYS_URL}/key-1/access_tokens`, auth: 'Bearer business' }])
    expect(readZaiCredentials()).toMatchObject({ accessToken: 'access-new', profileId: 'profile-zai' })
  })

  test('force re-mints a token the clock still calls fresh', async () => {
    saveZaiCredentials(session())
    const fetchImpl = (async () => mintedResponse('forced')) as unknown as typeof fetch

    const result = await refreshZaiAccessTokenIfNeeded({ force: true, fetchImpl })

    expect(result.credentials?.accessToken).toBe('forced')
  })

  test('concurrent refreshes share one request', async () => {
    saveZaiCredentials(session({ expiresAt: Date.now() }))
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      await Bun.sleep(5)
      return mintedResponse()
    }) as unknown as typeof fetch

    const [a, b] = await Promise.all([
      refreshZaiAccessTokenIfNeeded({ fetchImpl }),
      refreshZaiAccessTokenIfNeeded({ fetchImpl }),
    ])

    expect(calls).toBe(1)
    expect(a.credentials?.accessToken).toBe('access-new')
    expect(b.credentials?.accessToken).toBe('access-new')
  })

  test('a 401 on the mint means the login is over', async () => {
    saveZaiCredentials(session({ expiresAt: Date.now() }))
    const fetchImpl = (async () => json({ code: 401, msg: 'unauthorized' }, 401)) as unknown as typeof fetch

    await expect(refreshZaiAccessTokenIfNeeded({ fetchImpl })).rejects.toBeInstanceOf(ZaiSessionExpiredError)
  })

  test('an expired business token fails without a request', async () => {
    saveZaiCredentials(session({ businessExpiresAt: Date.now() - 1 }))
    let calls = 0
    const fetchImpl = (async () => {
      calls++
      return mintedResponse()
    }) as unknown as typeof fetch

    await expect(refreshZaiAccessTokenIfNeeded({ fetchImpl })).rejects.toThrow('/provider')
    expect(calls).toBe(0)
  })

  test('a deleted key is resolved again, once, and the new key is kept', async () => {
    saveZaiCredentials(session({ expiresAt: Date.now() }))
    const paths: string[] = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      paths.push(`${init?.method ?? 'GET'} ${path}`)
      if (path.endsWith('/key-1/access_tokens')) return json({ code: 404, msg: 'not found' }, 404)
      if (path.endsWith('getCustomerInfo')) {
        return json({ code: 200, data: { organizations: [{ organizationId: 'org-1', projects: [{ projectId: 'proj-1' }] }] } })
      }
      if (path.endsWith('/api_keys') && init?.method === 'GET') return json({ code: 200, data: [] })
      if (path.endsWith('/api_keys')) return json({ code: 200, data: { name: 'zcode-api-key', apiKey: 'key-2' } })
      if (path.endsWith('/key-2/access_tokens')) return mintedResponse('from-new-key')
      throw new Error(`unrouted ${path}`)
    }) as unknown as typeof fetch

    const result = await refreshZaiAccessTokenIfNeeded({ fetchImpl })

    expect(result.credentials).toMatchObject({ apiKeyId: 'key-2', accessToken: 'from-new-key' })
    expect(readZaiCredentials()?.apiKeyId).toBe('key-2')
    expect(paths.filter(p => p.endsWith('/access_tokens'))).toHaveLength(2)
  })

  test('a key deleted again after the re-resolve fails, and is not resolved a third time', async () => {
    saveZaiCredentials(session({ expiresAt: Date.now() }))
    const paths: string[] = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname
      paths.push(`${init?.method ?? 'GET'} ${path}`)
      if (path.endsWith('/access_tokens')) return json({ code: 404, msg: 'not found' }, 404)
      if (path.endsWith('getCustomerInfo')) {
        return json({ code: 200, data: { organizations: [{ organizationId: 'org-1', projects: [{ projectId: 'proj-1' }] }] } })
      }
      if (path.endsWith('/api_keys') && init?.method === 'GET') return json({ code: 200, data: [] })
      if (path.endsWith('/api_keys')) return json({ code: 200, data: { name: 'zcode-api-key', apiKey: 'key-2' } })
      throw new Error(`unrouted ${path}`)
    }) as unknown as typeof fetch

    await expect(refreshZaiAccessTokenIfNeeded({ fetchImpl })).rejects.toThrow('404')
    expect(paths.filter(p => p.endsWith('/access_tokens'))).toHaveLength(2)
    expect(paths.filter(p => p.endsWith('getCustomerInfo'))).toHaveLength(1)
  })

  test('a 401 while the key is resolved again also ends the login', async () => {
    saveZaiCredentials(session({ expiresAt: Date.now() }))
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname
      if (path.endsWith('/key-1/access_tokens')) return json({ code: 404, msg: 'not found' }, 404)
      return json({ code: 401, msg: 'unauthorized' }, 401)
    }) as unknown as typeof fetch

    await expect(refreshZaiAccessTokenIfNeeded({ fetchImpl })).rejects.toBeInstanceOf(ZaiSessionExpiredError)
  })

  test('a mint the vault cannot save still answers the new token', async () => {
    saveZaiCredentials(session({ expiresAt: Date.now() }))
    storage.failUpdates = true
    const fetchImpl = (async () => mintedResponse()) as unknown as typeof fetch

    const result = await refreshZaiAccessTokenIfNeeded({ fetchImpl })

    expect(result.credentials?.accessToken).toBe('access-new')
  })
})
