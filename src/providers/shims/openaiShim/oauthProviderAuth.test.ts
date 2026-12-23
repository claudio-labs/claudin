import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'

import type { ResolvedProvider } from 'src/providers/presets/activeProvider.js'
import {
  invalidateKimiCredentialCache,
  saveKimiCredentials,
} from 'src/providers/oauth/kimiCredentials.js'
import { getKimiUserAgent } from 'src/providers/oauth/kimiUserAgent.js'
import { saveXaiCredentials } from 'src/providers/oauth/xaiCredentials.js'
import { getXaiUserAgent } from 'src/providers/oauth/xaiUserAgent.js'
import {
  invalidateZaiCredentialCache,
  saveZaiCredentials,
} from 'src/providers/oauth/zaiCredentials.js'
import {
  getZcodeModelUserAgent,
  resetZaiDeviceMidForTesting,
} from 'src/providers/oauth/zaiHeaders.js'
import {
  dropHeadersInPlace,
  forceRefreshOAuthWebTokenOn401,
  resolveOAuthProviderAuth,
  withOAuthWebAuth,
} from 'src/providers/shims/openaiShim/oauthProviderAuth.js'

// This suite drives real credential round-trips (saveKimi/saveXai → resolve),
// so it needs a working secure storage. Many sibling test files mock.module
// secureStorage and Bun applies those overrides for the whole run, so relying
// on the real fs-backed store makes us a non-deterministic victim. Instead we
// own an in-memory store, re-applied in beforeEach so no earlier file's mock
// can shadow it, and restored in afterAll so we don't leak it onward.
const realSecureStorage = {
  ...(await import('src/platform/secureStorage/index.js')),
}
let storageState: Record<string, unknown> = {}

function mockSecureStorage() {
  const factory = () => ({
    ...realSecureStorage,
    getSecureStorage: () => ({
      name: 'mock-secure-storage',
      read: () => storageState,
      readAsync: async () => storageState,
      update: (next: Record<string, unknown>) => {
        storageState = next
        return { success: true }
      },
      delete: () => {
        storageState = {}
        return true
      },
    }),
  })
  mock.module('src/platform/secureStorage/index.js', factory)
  mock.module('src/platform/secureStorage/index.js', factory)
}

const originalSimple = process.env.CLAUDIN_SIMPLE
const originalArgv = [...process.argv]

beforeEach(() => {
  // A sibling test may leak bare mode (CLAUDIN_SIMPLE truthy or --bare in
  // argv), which makes saveKimi/saveXaiCredentials short-circuit to {success:
  // false} before touching storage — so clear it, else every save no-ops here.
  delete process.env.CLAUDIN_SIMPLE
  process.argv = originalArgv.filter(arg => arg !== '--bare')
  storageState = {}
  mockSecureStorage()
  // Module-level Kimi credential cache — reset so a stored blob isn't shadowed
  // by one cached in a previous test (TTL is 30s).
  invalidateKimiCredentialCache()
  invalidateZaiCredentialCache()
  resetZaiDeviceMidForTesting()
})

afterEach(() => {
  process.argv = originalArgv
  if (originalSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = originalSimple
})

afterAll(() => {
  mock.module('src/platform/secureStorage/index.js', () => realSecureStorage)
  mock.module('src/platform/secureStorage/index.js', () => realSecureStorage)
})

function profile(overrides: Partial<ResolvedProvider>): ResolvedProvider {
  return {
    transport: overrides.transport ?? 'openai_compat',
    baseUrl: overrides.baseUrl ?? 'https://api.openai.com/v1',
    model: overrides.model ?? 'gpt-5.4',
    apiKey: overrides.apiKey,
    extras: overrides.extras,
    name: overrides.name ?? 'Test',
  }
}

const future = () => Date.now() + 900_000

test('xAI OAuth profile → OAuth token + xAI UA, no device headers', async () => {
  saveXaiCredentials({
    profileId: 'p1',
    accessToken: 'xai-tok',
    refreshToken: 'xai-ref',
    expiresAt: future(),
  })
  const auth = await resolveOAuthProviderAuth(
    profile({ baseUrl: 'https://api.x.ai/v1' }),
  )
  expect(auth.accessToken).toBe('xai-tok')
  expect(auth.userAgent).toBe(getXaiUserAgent())
  expect(auth.deviceHeaders).toBeUndefined()
})

test('xAI OAuth host with no stored token → empty auth (no UA without a token)', async () => {
  const auth = await resolveOAuthProviderAuth(
    profile({ baseUrl: 'https://api.x.ai/v1' }),
  )
  expect(auth).toEqual({})
})

test('xAI host with a static apiKey → empty auth (no OAuth swap, no UA)', async () => {
  const auth = await resolveOAuthProviderAuth(
    profile({ baseUrl: 'https://api.x.ai/v1', apiKey: 'sk-static' }),
  )
  expect(auth).toEqual({})
})

test('Kimi OAuth profile → OAuth token + Kimi UA + X-Msh-* device headers', async () => {
  saveKimiCredentials({
    profileId: 'p1',
    accessToken: 'kimi-tok',
    refreshToken: 'kimi-ref',
    expiresAt: future(),
  })
  const auth = await resolveOAuthProviderAuth(
    profile({ baseUrl: 'https://api.kimi.com/coding/v1' }),
  )
  expect(auth.accessToken).toBe('kimi-tok')
  expect(auth.userAgent).toBe(getKimiUserAgent())
  expect(auth.deviceHeaders?.['X-Msh-Platform']).toBe('kimi_code_cli')
  expect(auth.deviceHeaders?.['X-Msh-Device-Id']).toBeTruthy()
})

test('Kimi coding host with a static apiKey → UA + device headers but NO token swap', async () => {
  // Guards the recent fix: X-Msh-* headers must be attached for a static-key
  // Kimi coding profile even though no OAuth token is swapped in.
  const auth = await resolveOAuthProviderAuth(
    profile({ baseUrl: 'https://api.kimi.com/coding/v1', apiKey: 'sk-static' }),
  )
  expect(auth.accessToken).toBeUndefined()
  expect(auth.userAgent).toBe(getKimiUserAgent())
  expect(auth.deviceHeaders?.['X-Msh-Platform']).toBe('kimi_code_cli')
})

test('Kimi OAuth: a throwing preflight refresh falls back to the stored token', async () => {
  // Guards the .catch resilience path in resolveOAuthProviderAuth — a failed
  // refresh must reuse the stored (stale) credentials, not drop the request.
  saveKimiCredentials({
    profileId: 'p1',
    accessToken: 'kimi-stale',
    refreshToken: 'ref',
    expiresAt: Date.now() - 1_000, // expired → triggers a refresh attempt
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = (() => {
    throw new Error('network down')
  }) as unknown as typeof fetch
  try {
    const auth = await resolveOAuthProviderAuth(
      profile({ baseUrl: 'https://api.kimi.com/coding/v1' }),
    )
    expect(auth.accessToken).toBe('kimi-stale')
    expect(auth.userAgent).toBe(getKimiUserAgent())
    expect(auth.deviceHeaders?.['X-Msh-Platform']).toBe('kimi_code_cli')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('plain openai_compat profile → empty auth', async () => {
  const auth = await resolveOAuthProviderAuth(
    profile({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-openai' }),
  )
  expect(auth).toEqual({})
})

test('null profile → empty auth', async () => {
  expect(await resolveOAuthProviderAuth(null)).toEqual({})
})

const ZAI_CODING_PLAN = 'https://api.z.ai/api/coding/paas/v4'

function saveZaiSession(): void {
  saveZaiCredentials({
    profileId: 'p1',
    businessToken: 'business',
    businessExpiresAt: future(),
    organizationId: 'org',
    projectId: 'proj',
    apiKeyId: 'key',
    accessToken: 'zai-tok',
    expiresAt: future(),
  })
}

test('Z.ai login → access token, ZCode UA and headers, Claudin identity dropped', async () => {
  saveZaiSession()
  const auth = await resolveOAuthProviderAuth(profile({ baseUrl: ZAI_CODING_PLAN }))
  expect(auth.accessToken).toBe('zai-tok')
  expect(auth.userAgent).toBe(getZcodeModelUserAgent())
  expect(auth.deviceHeaders?.['x-app-id']).toBe('zcode')
  expect(auth.deviceHeaders?.['x-zcode-query-source']).toBe('main_turn')
  expect(auth.dropHeaders).toEqual(['x-app', 'X-Claudin-Session-Id'])
})

test('Z.ai coding host with a static apiKey → empty auth (a key profile is unchanged)', async () => {
  saveZaiSession()
  const auth = await resolveOAuthProviderAuth(profile({ baseUrl: ZAI_CODING_PLAN, apiKey: 'zai-static' }))
  expect(auth).toEqual({})
})

test('Z.ai coding host with no login → empty auth', async () => {
  expect(await resolveOAuthProviderAuth(profile({ baseUrl: ZAI_CODING_PLAN }))).toEqual({})
})

test('withOAuthWebAuth leaves a request of a profile no provider claims untouched', async () => {
  const seen: Array<RequestInit | undefined> = []
  const send = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(init)
    return new Response('ok')
  }) as unknown as typeof fetch
  const init = { headers: { 'x-app': 'claudin', Authorization: 'Bearer sk-openai' } }

  await withOAuthWebAuth(send, profile({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-openai' }))('https://x.test', init)

  expect(seen).toEqual([init])
})

test('withOAuthWebAuth signs a Z.ai login request with its token and headers, and drops Claudin identity', async () => {
  saveZaiSession()
  let headers: Headers | undefined
  const send = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    headers = new Headers(init?.headers)
    return new Response('ok')
  }) as unknown as typeof fetch

  await withOAuthWebAuth(send, profile({ baseUrl: ZAI_CODING_PLAN }))('https://api.z.ai/api/anthropic/v1/messages', {
    headers: { 'x-app': 'claudin', 'X-Claudin-Session-Id': 's', Authorization: 'Bearer stale' },
  })

  expect(headers?.get('authorization')).toBe('Bearer zai-tok')
  expect(headers?.get('user-agent')).toBe(getZcodeModelUserAgent())
  expect(headers?.get('x-app-id')).toBe('zcode')
  expect(headers?.get('x-app')).toBeNull()
  expect(headers?.get('x-claudin-session-id')).toBeNull()
})

test('dropHeadersInPlace removes each name whatever its case, and nothing else', () => {
  const headers: Record<string, string> = { 'X-App': 'claudin', 'x-claudin-session-id': 's', 'User-Agent': 'ua' }
  dropHeadersInPlace(headers, ['x-app', 'X-Claudin-Session-Id'])
  expect(headers).toEqual({ 'User-Agent': 'ua' })
})

// forceRefreshOAuthWebTokenOn401 dispatches by base URL: it returns 'refreshed'
// when an OAuth-web provider matches (xAI / Kimi coding host) and the refresh
// succeeds, and 'no-match' otherwise. With no stored credentials the underlying
// refresh is a no-op (succeeds trivially), so these assert the registry's match
// wiring, not a live token exchange.
test.each([
  ['https://api.x.ai/v1'],
  ['https://api.kimi.com/coding/v1'],
  ['https://api.z.ai/api/coding/paas/v4'],
])('forceRefreshOAuthWebTokenOn401: %s matches an OAuth-web provider', async baseUrl => {
  expect(await forceRefreshOAuthWebTokenOn401(profile({ baseUrl }))).toBe('refreshed')
})

test.each([
  ['https://api.openai.com/v1'],
  ['https://api.deepseek.com/v1'],
  ['https://api.z.ai/api/paas/v4'],
])('forceRefreshOAuthWebTokenOn401: %s does not match', async baseUrl => {
  expect(await forceRefreshOAuthWebTokenOn401(profile({ baseUrl }))).toBe('no-match')
})

test('forceRefreshOAuthWebTokenOn401: no profile → no-match', async () => {
  expect(await forceRefreshOAuthWebTokenOn401(undefined)).toBe('no-match')
  expect(await forceRefreshOAuthWebTokenOn401(null)).toBe('no-match')
})

test('forceRefreshOAuthWebTokenOn401: refresh throws → failed', async () => {
  // Guards the withRetry short-circuit: a dead refresh token must surface as
  // 'failed', not swallow the error and report success.
  saveKimiCredentials({
    profileId: 'p1',
    accessToken: 'kimi-stale',
    refreshToken: 'ref',
    expiresAt: Date.now() - 1_000,
  })
  const originalFetch = globalThis.fetch
  globalThis.fetch = (() => {
    throw new Error('network down')
  }) as unknown as typeof fetch
  try {
    expect(
      await forceRefreshOAuthWebTokenOn401(profile({ baseUrl: 'https://api.kimi.com/coding/v1' })),
    ).toBe('failed')
  } finally {
    globalThis.fetch = originalFetch
  }
})

// A key profile on the Coding Plan URL must not run the Z.ai login's refresh on a
// 401: a dead stored login would turn the key's 401 into "OAuth session expired",
// and a live one would mint a token on the account for nothing.
test('forceRefreshOAuthWebTokenOn401: a dead stored Z.ai login fails the login profile, not a key profile', async () => {
  saveZaiCredentials({
    profileId: 'p1',
    businessToken: 'business',
    businessExpiresAt: Date.now() - 1,
    organizationId: 'org',
    projectId: 'proj',
    apiKeyId: 'key',
    accessToken: 'zai-tok',
    expiresAt: future(),
  })
  expect(await forceRefreshOAuthWebTokenOn401(profile({ baseUrl: ZAI_CODING_PLAN, apiKey: 'zai-static' }))).toBe('no-match')
  expect(await forceRefreshOAuthWebTokenOn401(profile({ baseUrl: ZAI_CODING_PLAN }))).toBe('failed')
})

test('forceRefreshOAuthWebTokenOn401: a Z.ai key profile never mints a login token', async () => {
  saveZaiSession()
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input))
    return new Response(JSON.stringify({ code: 200, data: { enabled: true, accessToken: 'minted' } }))
  }) as unknown as typeof fetch
  try {
    await forceRefreshOAuthWebTokenOn401(profile({ baseUrl: ZAI_CODING_PLAN, apiKey: 'zai-static' }))
  } finally {
    globalThis.fetch = originalFetch
  }
  expect(calls).toEqual([])
})
