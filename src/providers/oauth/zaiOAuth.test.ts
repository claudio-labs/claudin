import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import { createMemorySecureStorage } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  completeZaiLogin,
  exchangeZaiBusinessToken,
  mintZaiAccessToken,
  pollZaiLogin,
  resolveZaiProjectKey,
  startZaiLogin,
  ZaiOAuthService,
  ZaiRequestError,
  type ZaiLoginFlow,
} from 'src/providers/oauth/zaiOAuth.js'
import { resetZaiDeviceMidForTesting } from 'src/providers/oauth/zaiHeaders.js'

type Sent = { url: string; method: string; headers: Headers; body: string }
type Route = (url: string, sent: Sent) => Response | undefined

const HOUR_S = 3600

function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}.signature`
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function fakeFetch(routes: Route[]): { fetchImpl: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const entry: Sent = {
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    }
    sent.push(entry)
    for (const route of routes) {
      const response = route(url, entry)
      if (response) return response
    }
    throw new Error(`unrouted ${entry.method} ${url}`)
  }) as typeof fetch
  return { fetchImpl, sent }
}

const savedSimple = process.env.CLAUDIN_SIMPLE
const savedVersion = process.env.CLAUDIN_ZAI_ZCODE_VERSION

beforeEach(() => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_ZAI_ZCODE_VERSION
  _setSecureStorageForTesting(createMemorySecureStorage({ zaiDeviceMid: 'device-mid-1' }))
  resetZaiDeviceMidForTesting()
})

afterEach(() => {
  _setSecureStorageForTesting(null)
  resetZaiDeviceMidForTesting()
  if (savedSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = savedSimple
  if (savedVersion === undefined) delete process.env.CLAUDIN_ZAI_ZCODE_VERSION
  else process.env.CLAUDIN_ZAI_ZCODE_VERSION = savedVersion
})

const INIT_OK = {
  code: 0,
  msg: '',
  data: {
    flow_id: 'flow-1',
    authorize_url: 'https://chat.z.ai/api/oauth/authorize?client_id=client_P8X5CMWmlaRO9gyO-KSqtg&response_type=code',
    expires_at: 2_000_000_000,
    poll_interval_sec: 2,
  },
}

describe('startZaiLogin', () => {
  test('opens a flow for a 32-byte hex poll token with ZCode headers', async () => {
    const { fetchImpl, sent } = fakeFetch([url => (url.endsWith('/oauth/cli/init') ? json(INIT_OK) : undefined)])

    const flow = await startZaiLogin({ fetchImpl })

    const request = sent[0]!
    expect(request.url).toBe('https://zcode.z.ai/api/v1/oauth/cli/init')
    expect(request.method).toBe('POST')
    expect(JSON.parse(request.body)).toEqual({ provider: 'zai' })
    expect(request.headers.get('authorization')).toBe(`Bearer ${flow.pollToken}`)
    expect(flow.pollToken).toMatch(/^[0-9a-f]{64}$/)
    expect(request.headers.get('user-agent')).toBe('ZCode/4.0.0')
    expect(request.headers.get('x-title')).toBe('Z Code@electron')
    expect(request.headers.get('x-zcode-app-version')).toBe('4.0.0')
    expect(request.headers.get('x-release-channel')).toBe('production')
    expect(request.headers.get('x-device-mid')).toBe('device-mid-1')
    expect(request.headers.get('http-referer')).toBe('https://zcode.z.ai')
    expect(request.headers.get('x-platform')).toBe(`${process.platform}-${process.arch}`)
    expect(flow).toMatchObject({
      flowId: 'flow-1',
      authorizeUrl: INIT_OK.data.authorize_url,
      expiresAt: 2_000_000_000_000,
      pollIntervalMs: 2000,
    })
  })

  test("polls at the server's interval, never faster than once a second", async () => {
    const interval = async (sec: unknown) => {
      const body = { ...INIT_OK, data: { ...INIT_OK.data, poll_interval_sec: sec } }
      const { fetchImpl } = fakeFetch([() => json(body)])
      return (await startZaiLogin({ fetchImpl })).pollIntervalMs
    }

    expect(await interval(5)).toBe(5000)
    expect(await interval(0.2)).toBe(1000)
    expect(await interval('2')).toBe(2000)
  })

  test('advertises the version CLAUDIN_ZAI_ZCODE_VERSION names', async () => {
    process.env.CLAUDIN_ZAI_ZCODE_VERSION = '4.1.0'
    const { fetchImpl, sent } = fakeFetch([() => json(INIT_OK)])

    await startZaiLogin({ fetchImpl })

    expect(sent[0]!.headers.get('user-agent')).toBe('ZCode/4.1.0')
    expect(sent[0]!.headers.get('x-zcode-app-version')).toBe('4.1.0')
  })

  test('refuses an authorize URL that is not https', async () => {
    const { fetchImpl } = fakeFetch([
      () => json({ ...INIT_OK, data: { ...INIT_OK.data, authorize_url: 'http://chat.z.ai/x' } }),
    ])

    await expect(startZaiLogin({ fetchImpl })).rejects.toThrow('https authorize URL')
  })

  test('a business error carries the server message', async () => {
    const { fetchImpl } = fakeFetch([() => json({ code: 3001, msg: 'provider not supported' })])

    await expect(startZaiLogin({ fetchImpl })).rejects.toThrow('provider not supported')
  })
})

describe('pollZaiLogin', () => {
  const flow: ZaiLoginFlow = {
    flowId: 'flow-1',
    pollToken: 'poll-token',
    authorizeUrl: 'https://chat.z.ai/x',
    expiresAt: 10_000,
    pollIntervalMs: 2000,
  }

  // A clock the fake sleep moves: a poll that misses its exit ends at expiry
  // instead of looping on real timers.
  function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void>; sleeps: number[] } {
    let clock = 0
    const sleeps: number[] = []
    return {
      now: () => clock,
      sleep: async ms => {
        sleeps.push(ms)
        clock += ms
      },
      sleeps,
    }
  }

  test('waits through pending and returns the Z.ai token on ready', async () => {
    const answers = [
      { code: 0, data: { status: 'pending' } },
      {
        code: 0,
        data: {
          status: 'ready',
          token: 'zcode-jwt',
          user: { user_id: 'user-1', email: 'a@b.c', name: 'A' },
          zai: { access_token: 'zai-access', user_id: 'user-1' },
        },
      },
    ]
    const { fetchImpl, sent } = fakeFetch([() => json(answers.shift() ?? { code: 0, data: { status: 'pending' } })])
    const { now, sleep, sleeps } = fakeClock()

    const result = await pollZaiLogin(flow, { fetchImpl, now, sleep })

    expect(result).toEqual({ zaiAccessToken: 'zai-access', userId: 'user-1', email: 'a@b.c', name: 'A' })
    expect(sleeps).toEqual([2000])
    expect(sent[0]!.url).toBe('https://zcode.z.ai/api/v1/oauth/cli/poll/flow-1')
    expect(sent[0]!.method).toBe('GET')
    expect(sent[0]!.headers.get('authorization')).toBe('Bearer poll-token')
    expect(sent[0]!.headers.get('user-agent')).toBe('ZCode/4.0.0')
  })

  test('a failed flow stops with an error', async () => {
    const { fetchImpl } = fakeFetch([() => json({ code: 0, data: { status: 'failed' } })])

    await expect(pollZaiLogin(flow, { fetchImpl, ...fakeClock() })).rejects.toThrow('Z.ai login failed')
  })

  test('a ready flow without a Z.ai token is an error', async () => {
    const { fetchImpl } = fakeFetch([() => json({ code: 0, data: { status: 'ready', zai: {} } })])

    await expect(pollZaiLogin(flow, { fetchImpl, ...fakeClock() })).rejects.toThrow('without a Z.ai access token')
  })

  test('gives up once the flow expires', async () => {
    const { fetchImpl, sent } = fakeFetch([() => json({ code: 0, data: { status: 'pending' } })])

    await expect(pollZaiLogin(flow, { fetchImpl, ...fakeClock() })).rejects.toThrow('expired')
    expect(sent).toHaveLength(5)
  })

  test('a cancelled poll stops before the next request', async () => {
    const controller = new AbortController()
    controller.abort()
    const { fetchImpl, sent } = fakeFetch([() => json({ code: 0, data: { status: 'pending' } })])

    await expect(pollZaiLogin(flow, { fetchImpl, ...fakeClock(), signal: controller.signal })).rejects.toThrow(
      'cancelled',
    )
    expect(sent).toHaveLength(0)
  })
})

describe('exchangeZaiBusinessToken', () => {
  test('posts the Z.ai token as undici, no Authorization, and keeps the earliest expiry', async () => {
    const now = Date.now()
    const business = jwt({ exp: Math.floor(now / 1000) + HOUR_S })
    const { fetchImpl, sent } = fakeFetch([
      () => json({ code: 200, msg: 'Operation successful', data: { access_token: business, expires_in: 15_552_000 }, success: true }),
    ])

    const result = await exchangeZaiBusinessToken('zai-access', { fetchImpl })

    const request = sent[0]!
    expect(request.url).toBe('https://api.z.ai/api/auth/z/login')
    expect(JSON.parse(request.body)).toEqual({ token: 'zai-access' })
    expect(request.headers.get('authorization')).toBeNull()
    expect(request.headers.get('user-agent')).toBe('undici')
    expect(request.headers.get('content-type')).toBe('application/json')
    expect(request.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/)
    expect(result.token).toBe(business)
    expect(Math.abs(result.expiresAt - (now + HOUR_S * 1000))).toBeLessThan(2000)
  })

  test('success:false is an error even with a 200 code', async () => {
    const { fetchImpl } = fakeFetch([() => json({ code: 200, msg: 'denied', success: false })])

    await expect(exchangeZaiBusinessToken('zai-access', { fetchImpl })).rejects.toThrow('denied')
  })
})

const CUSTOMER = {
  code: 200,
  data: {
    organizations: [
      { organizationId: 'org-other', organizationName: 'Team', projects: [{ projectId: 'proj-x' }] },
      {
        organizationId: 'org-default',
        organizationName: '默认机构',
        projects: [
          { projectId: 'proj-first', projectName: 'first' },
          { projectId: 'proj-default', projectName: '默认项目' },
        ],
      },
    ],
  },
  success: true,
}
const KEYS_URL = 'https://api.z.ai/api/biz/v1/organization/org-default/projects/proj-default/api_keys'

describe('resolveZaiProjectKey', () => {
  test('picks the default organization and project and reuses zcode-api-key', async () => {
    const { fetchImpl, sent } = fakeFetch([
      url => (url.endsWith('getCustomerInfo') ? json(CUSTOMER) : undefined),
      (url, s) =>
        url === KEYS_URL && s.method === 'GET'
          ? json({ code: 200, data: [{ name: 'other', apiKey: 'k0' }, { name: 'zcode-api-key', apiKey: 'key-1' }] })
          : undefined,
    ])

    const key = await resolveZaiProjectKey('business', { fetchImpl })

    expect(key).toEqual({ organizationId: 'org-default', projectId: 'proj-default', apiKeyId: 'key-1' })
    expect(sent[0]!.headers.get('authorization')).toBe('business')
    expect(sent[1]!.headers.get('authorization')).toBe('Bearer business')
    expect(sent.map(s => s.method)).toEqual(['GET', 'GET'])
  })

  test('creates zcode-api-key as a Coding Plan key when it is missing', async () => {
    const { fetchImpl, sent } = fakeFetch([
      url => (url.endsWith('getCustomerInfo') ? json(CUSTOMER) : undefined),
      (url, s) => (url === KEYS_URL && s.method === 'GET' ? json({ code: 200, data: [] }) : undefined),
      (url, s) => (url === KEYS_URL && s.method === 'POST' ? json({ code: 200, data: { name: 'zcode-api-key', apiKey: 'key-new' } }) : undefined),
    ])

    const key = await resolveZaiProjectKey('business', { fetchImpl })

    expect(key.apiKeyId).toBe('key-new')
    expect(JSON.parse(sent[2]!.body)).toEqual({ name: 'zcode-api-key', usageScene: 1 })
    expect(sent[2]!.headers.get('authorization')).toBe('Bearer business')
  })

  test('falls back to the first organization and project', async () => {
    const { fetchImpl } = fakeFetch([
      url =>
        url.endsWith('getCustomerInfo')
          ? json({ code: 200, data: { organizations: [{ organizationId: 'org-a', projects: [{ projectId: 'proj-a' }] }] } })
          : undefined,
      url => (url.includes('/organization/org-a/projects/proj-a/api_keys') ? json({ code: 200, data: [{ name: 'zcode-api-key', apiKey: 'k' }] }) : undefined),
    ])

    expect(await resolveZaiProjectKey('business', { fetchImpl })).toEqual({
      organizationId: 'org-a',
      projectId: 'proj-a',
      apiKeyId: 'k',
    })
  })

  test('an account with no project is an error', async () => {
    const { fetchImpl } = fakeFetch([() => json({ code: 200, data: { organizations: [] } })])

    await expect(resolveZaiProjectKey('business', { fetchImpl })).rejects.toThrow('no organization or project')
  })
})

describe('mintZaiAccessToken', () => {
  const key = { organizationId: 'org-default', projectId: 'proj-default', apiKeyId: 'key-1' }

  test('mints for the key as ZCode, keeping the earliest expiry', async () => {
    const now = Date.now()
    const access = jwt({ exp: Math.floor(now / 1000) + 5 * HOUR_S })
    const { fetchImpl, sent } = fakeFetch([
      () =>
        json({
          code: 200,
          data: { enabled: true, accessToken: access, tokenType: 'Bearer', expiresIn: 3600, expiresAt: Math.floor(now / 1000) + HOUR_S },
          success: true,
        }),
    ])

    const result = await mintZaiAccessToken('business', key, { fetchImpl })

    expect(sent[0]!.url).toBe(`${KEYS_URL}/key-1/access_tokens`)
    expect(JSON.parse(sent[0]!.body)).toEqual({ clientType: 'zcode', clientVersion: '4.0.0' })
    expect(sent[0]!.headers.get('authorization')).toBe('Bearer business')
    expect(result.token).toBe(access)
    expect(Math.abs(result.expiresAt - (now + HOUR_S * 1000))).toBeLessThan(2000)
  })

  test('a disabled key is an error naming it', async () => {
    const { fetchImpl } = fakeFetch([() => json({ code: 200, data: { enabled: false } })])

    await expect(mintZaiAccessToken('business', key, { fetchImpl })).rejects.toThrow('zcode-api-key is disabled')
  })

  test('a rejected business token surfaces its status', async () => {
    const { fetchImpl } = fakeFetch([() => json({ code: 401, msg: 'token expired' }, 401)])

    const error = await mintZaiAccessToken('business', key, { fetchImpl }).catch(e => e)
    expect(error).toBeInstanceOf(ZaiRequestError)
    expect((error as ZaiRequestError).status).toBe(401)
  })
})

function chainRoutes(): Route[] {
  return [
    url => (url.endsWith('/oauth/cli/init') ? json(INIT_OK) : undefined),
    url =>
      url.includes('/oauth/cli/poll/')
        ? json({ code: 0, data: { status: 'ready', user: { user_id: 'u', email: 'e@x' }, zai: { access_token: 'zai-access' } } })
        : undefined,
    url => (url.endsWith('/auth/z/login') ? json({ code: 200, data: { access_token: 'business', expires_in: 100 } }) : undefined),
    url => (url.endsWith('getCustomerInfo') ? json(CUSTOMER) : undefined),
    (url, s) => (url === KEYS_URL && s.method === 'GET' ? json({ code: 200, data: [{ name: 'zcode-api-key', apiKey: 'key-1' }] }) : undefined),
    url => (url.endsWith('/access_tokens') ? json({ code: 200, data: { enabled: true, accessToken: 'access', expiresIn: 60 } }) : undefined),
  ]
}

describe('the whole login', () => {
  test('completeZaiLogin chains the account hops into one session', async () => {
    const { fetchImpl } = fakeFetch(chainRoutes())

    const session = await completeZaiLogin({ zaiAccessToken: 'zai-access', userId: 'u', email: 'e@x' }, { fetchImpl })

    expect(session).toMatchObject({
      businessToken: 'business',
      organizationId: 'org-default',
      projectId: 'proj-default',
      apiKeyId: 'key-1',
      accessToken: 'access',
      userId: 'u',
      email: 'e@x',
    })
    expect(session.expiresAt).toBeGreaterThan(Date.now())
  })

  test('ZaiOAuthService hands out the authorize URL, then the session', async () => {
    const { fetchImpl, sent } = fakeFetch(chainRoutes())
    const urls: string[] = []

    const session = await new ZaiOAuthService(fetchImpl).startLogin(url => {
      urls.push(url)
    })

    expect(urls).toEqual([INIT_OK.data.authorize_url])
    expect(session.accessToken).toBe('access')
    expect(sent.map(s => new URL(s.url).pathname)).toEqual([
      '/api/v1/oauth/cli/init',
      '/api/v1/oauth/cli/poll/flow-1',
      '/api/auth/z/login',
      '/api/biz/customer/getCustomerInfo',
      '/api/biz/v1/organization/org-default/projects/proj-default/api_keys',
      '/api/biz/v1/organization/org-default/projects/proj-default/api_keys/key-1/access_tokens',
    ])
  })

  test('cleanup cancels a login still polling', async () => {
    const service = new ZaiOAuthService(
      fakeFetch([
        url => (url.endsWith('/oauth/cli/init') ? json(INIT_OK) : undefined),
        () => json({ code: 0, data: { status: 'pending' } }),
      ]).fetchImpl,
    )

    const login = service.startLogin(() => {
      service.cleanup()
    })

    await expect(login).rejects.toThrow('cancelled')
  })
})
