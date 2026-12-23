import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'

import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
  loginIn,
  storedLogins,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  AntigravityTokenRefreshError,
  readAntigravityCredentialsAsync,
  replaceAntigravityLogin,
  saveAntigravityCredentials,
  type AntigravityRefreshResult,
} from 'src/providers/oauth/antigravityCredentials.js'
import { getDiscoveredContextWindow } from 'src/providers/model/openaiModelDiscovery.js'
import type { AntigravityHttpRequest } from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'
import {
  getAntigravityCatalog,
  setAntigravityCatalog,
} from 'src/providers/shims/gemini/antigravity/catalog.js'
import {
  _resetAntigravityAccountForTesting,
  AntigravityAuthError,
  AntigravityQuotaError,
  AntigravityRefusedError,
  antigravityApiError,
  ensureAntigravityAccount,
  fetchAntigravityCatalog,
  loadAntigravityLogin,
  loadCodeAssist,
  postCodeAssist,
  refreshAntigravityCatalog,
  retrieveUserQuotaSummary,
  type CodeAssistDeps,
} from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import { ANTIGRAVITY_BASE_URL, antigravityUserAgent } from 'src/providers/shims/gemini/antigravity/identity.js'
import loadCodeAssistFixture from 'src/providers/shims/gemini/antigravity/__fixtures__/load-code-assist.json'
import availableModelsFixture from 'src/providers/shims/gemini/antigravity/__fixtures__/available-models.json'
import quotaSummaryFixture from 'src/providers/shims/gemini/antigravity/__fixtures__/quota-summary.json'
import { ClaudeError, isSdkApiConnectionError, isSdkApiError } from 'src/shared/errors.js'

const NOT_SIGNED_IN = 'Antigravity is not signed in. Run /provider and choose Google → Antigravity.'
const SESSION_EXPIRED =
  'The Antigravity sign-in expired and could not be renewed. Run /provider to sign in with Google again.'
const NO_PROJECT =
  'This Google account has no Antigravity project yet. Open the official agy CLI once to set it up, then try again.'

const originalSimple = process.env.CLAUDIN_SIMPLE
let store: MemorySecureStorage

beforeEach(() => {
  delete process.env.CLAUDIN_SIMPLE
  store = createMemorySecureStorage()
  _setSecureStorageForTesting(store)
  _resetAntigravityAccountForTesting()
})

afterEach(() => {
  if (originalSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = originalSimple
  _setSecureStorageForTesting(null)
  _resetAntigravityAccountForTesting()
})

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

type Handler = (req: AntigravityHttpRequest) => Response | Promise<Response>

/** Code Assist by method name, and a token source that counts its forced refreshes. */
function fakeCodeAssist(
  handlers: Record<string, Handler | Handler[]>,
  refresh: (options?: { force?: boolean }) => Promise<AntigravityRefreshResult> = async options => ({
    refreshed: Boolean(options?.force),
    credentials: { profileId: 'p1', accessToken: options?.force ? 'forced-token' : 'token' },
  }),
) {
  const requests: AntigravityHttpRequest[] = []
  const refreshes: Array<boolean | undefined> = []
  const methodOf = (url: string) => url.slice(ANTIGRAVITY_BASE_URL.length + 1).split('?')[0]!
  const deps: CodeAssistDeps = {
    fetch: async req => {
      requests.push(req)
      const handler = handlers[methodOf(req.url)]
      if (!handler) return new Response('no handler', { status: 404 })
      if (Array.isArray(handler)) return handler.shift()!(req)
      return handler(req)
    },
    refresh: options => {
      refreshes.push(options?.force)
      return refresh(options)
    },
    readCredentials: readAntigravityCredentialsAsync,
    saveCredentials: saveAntigravityCredentials,
  }
  const calls = (method: string) => requests.filter(req => methodOf(req.url) === method)
  return { deps, requests, refreshes, calls }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 5))

const SMALL_CATALOG = {
  models: {
    'agtest-fam-low': { displayName: 'Fam (Low)', maxTokens: 1000, maxOutputTokens: 100, apiProvider: 'API_PROVIDER_GOOGLE_GEMINI' },
    'agtest-fam-high': { displayName: 'Fam (High)', maxTokens: 2000, maxOutputTokens: 200, apiProvider: 'API_PROVIDER_GOOGLE_GEMINI' },
    'agtest-solo': { displayName: 'Solo', maxTokens: 3000, apiProvider: 'API_PROVIDER_ANTHROPIC_VERTEX' },
  },
  groupedModels: {
    'agtest-fam': { displayName: 'Fam', supportedThinkingLevels: [{ thinkingSuffix: 'low' }, { thinkingSuffix: 'high' }] },
  },
  agentModelSorts: [{ groups: [{ modelIds: ['agtest-fam-high', 'agtest-fam-low', 'agtest-solo'] }] }],
  defaultAgentModelId: 'agtest-fam-high',
}

describe('postCodeAssist', () => {
  test('POSTs v1internal:<method> with agy’s User-Agent and the login’s token', async () => {
    const fake = fakeCodeAssist({ streamGenerateContent: () => json({}) })
    const signal = new AbortController().signal
    const response = await postCodeAssist('streamGenerateContent', '{"a":1}', { signal, query: '?alt=sse' }, fake.deps)
    expect(response.status).toBe(200)
    expect(fake.requests).toEqual([
      {
        method: 'POST',
        url: `${ANTIGRAVITY_BASE_URL}:streamGenerateContent?alt=sse`,
        userAgent: antigravityUserAgent(),
        authorization: 'Bearer token',
        body: '{"a":1}',
        signal,
      },
    ])
    expect(fake.requests[0]!.url).toBe('https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse')
    expect(fake.refreshes).toEqual([false])
  })

  test('a 401 forces a refresh and retries once with the new token', async () => {
    const fake = fakeCodeAssist({ m: [() => new Response('expired', { status: 401 }), () => json({ ok: true })] })
    const response = await postCodeAssist('m', '{}', {}, fake.deps)
    expect(await response.json()).toEqual({ ok: true })
    expect(fake.refreshes).toEqual([false, true])
    expect(fake.requests.map(req => req.authorization)).toEqual(['Bearer token', 'Bearer forced-token'])
  })

  test('a second 401 ends the session with an error no retry repeats', async () => {
    const fake = fakeCodeAssist({ m: () => new Response('expired', { status: 401 }) })
    const error = await postCodeAssist('m', '{}', {}, fake.deps).catch(e => e)
    expect(error).toBeInstanceOf(AntigravityAuthError)
    expect(error).not.toBeInstanceOf(APIError)
    expect(error.message).toBe(SESSION_EXPIRED)
    expect(error.name).toBe('AntigravityAuthError')
    expect(fake.requests).toHaveLength(2)
  })

  function forcedRefreshFails(error: Error) {
    return fakeCodeAssist({ m: () => new Response('', { status: 401 }) }, async options => {
      if (options?.force) throw error
      return { refreshed: false, credentials: { profileId: 'p1', accessToken: 'token' } }
    })
  }

  test('a forced refresh Google turns down (a 4xx from the token endpoint) is the session-expired error', async () => {
    for (const status of [400, 401]) {
      const fake = forcedRefreshFails(new AntigravityTokenRefreshError('Antigravity token refresh failed (invalid_grant)', status))
      await expect(postCodeAssist('m', '{}', {}, fake.deps)).rejects.toThrow(SESSION_EXPIRED)
      expect(fake.requests).toHaveLength(1)
    }
  })

  test('a forced refresh that fails for any other reason is not reported as an expired login', async () => {
    const settle = (error: Error) => postCodeAssist('m', '{}', {}, forcedRefreshFails(error).deps).catch((e: unknown) => e)
    // The token endpoint down or throttling: an APIError with its status, for the retry layer.
    for (const status of [429, 503]) {
      const down = await settle(new AntigravityTokenRefreshError(`Antigravity token refresh failed with status ${status}.`, status))
      expect(isSdkApiError(down)).toBe(true)
      expect((down as APIError).status).toBe(status)
      expect(down).not.toBeInstanceOf(AntigravityAuthError)
    }
    // No answer at all: a connection error, which it retries as well.
    const offline = await settle(new Error('socket hang up'))
    expect(isSdkApiConnectionError(offline)).toBe(true)
    expect((offline as Error).message).toContain('socket hang up')
    // A misconfigured client keeps its own message: it names the fix.
    const config = await settle(new ClaudeError('Antigravity sign-in: set ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET.'))
    expect(config).not.toBeInstanceOf(AntigravityAuthError)
    expect((config as Error).message).toContain('set ANTIGRAVITY_OAUTH_CLIENT_ID')
  })

  test('an unforced refresh that fails falls back to the stored token', async () => {
    store.data = storedLogins({ antigravity: { accessToken: 'stored-token' } })
    const fake = fakeCodeAssist({ m: () => json({}) }, async () => {
      throw new Error('network down')
    })
    await postCodeAssist('m', '{}', {}, fake.deps)
    expect(fake.requests[0]!.authorization).toBe('Bearer stored-token')
  })

  test('no login → the not-signed-in error, before any request', async () => {
    const throwing = fakeCodeAssist({ m: () => json({}) }, async () => {
      throw new Error('no store')
    })
    await expect(postCodeAssist('m', '{}', {}, throwing.deps)).rejects.toThrow(NOT_SIGNED_IN)
    const empty = fakeCodeAssist({ m: () => json({}) }, async () => ({ refreshed: false }))
    const error = await postCodeAssist('m', '{}', {}, empty.deps).catch(e => e)
    expect(error).toBeInstanceOf(AntigravityAuthError)
    expect(error.message).toBe(NOT_SIGNED_IN)
    expect(throwing.requests).toHaveLength(0)
    expect(empty.requests).toHaveLength(0)
  })

  test('any other error status is handed back as is', async () => {
    const fake = fakeCodeAssist({ m: () => new Response('busy', { status: 503 }) })
    expect((await postCodeAssist('m', '{}', {}, fake.deps)).status).toBe(503)
    expect(fake.refreshes).toEqual([false])
  })
})

describe('antigravityApiError', () => {
  test('a 403 for the Terms of Service names the suspension', () => {
    const body = '{"error":{"code":403,"message":"TOS_VIOLATION","status":"PERMISSION_DENIED"}}'
    const error = antigravityApiError(403, body, new Headers())
    expect(error).toBeInstanceOf(APIError)
    expect(error.status).toBe(403)
    expect(error.message).toContain(`Google suspended Antigravity for this account 403: ${body}`)
    expect(antigravityApiError(403, 'This is a violation of Terms of Service', new Headers()).message).toContain(
      'Google suspended Antigravity',
    )
  })

  test('any other error is a generic API error, raw text kept', () => {
    // A JSON body is kept as the error (quota rules read it); since SDK 1.17
    // the message is the body's own message rather than the whole body.
    const body = '{"error":{"message":"PERMISSION_DENIED"}}'
    const forbidden = antigravityApiError(403, body, new Headers())
    expect(forbidden.error).toEqual(JSON.parse(body))
    expect(forbidden.message).toBe('403 PERMISSION_DENIED')
    expect(forbidden.message).not.toContain('suspended')
    const tos500 = antigravityApiError(500, 'TOS_VIOLATION', new Headers())
    expect(tos500.message).toContain('Antigravity API error 500: TOS_VIOLATION')
    const raw = antigravityApiError(429, 'not json', new Headers({ 'retry-after': '3' }))
    expect(raw.status).toBe(429)
    expect(raw.message).toContain('Antigravity API error 429: not json')
  })

  test('a bare 429 while the model still has quota is a refusal: thrown, final, not an APIError', () => {
    const body =
      '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}'
    const refused = () => antigravityApiError(429, body, new Headers(), { id: 'gemini-4-hydrogen-xhigh', quotaRemainingFraction: 0.986 })
    expect(refused).toThrow(AntigravityRefusedError)
    expect(refused).toThrow("Claude Code's wording")
    const error = (() => {
      try {
        refused()
      } catch (e) {
        return e
      }
    })() as Error
    expect(error).not.toBeInstanceOf(APIError)
    expect(error.message).toContain('gemini-4-hydrogen-xhigh still has 99% of its quota')
  })

  test('a 429 stays an APIError when the quota is spent or unknown, or the body names a real limit', () => {
    const bare =
      '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}'
    const almostSpent = antigravityApiError(429, bare, new Headers(), { id: 'm', quotaRemainingFraction: 0.02 })
    expect(almostSpent).toBeInstanceOf(APIError)
    expect(almostSpent.status).toBe(429)
    expect(antigravityApiError(429, bare, new Headers(), { id: 'm' })).toBeInstanceOf(APIError)
    // The shape of a real limit: a Reset and a RATE_LIMIT_EXCEEDED detail.
    const limit =
      '{"error":{"code":429,"message":"You have exhausted your capacity on this model. Resets in 0s.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"RATE_LIMIT_EXCEEDED"}]}}'
    expect(antigravityApiError(429, limit, new Headers(), { id: 'm', quotaRemainingFraction: 0.9 })).toBeInstanceOf(APIError)
    // A 503 with the same words is not a 429 at all.
    expect(antigravityApiError(503, bare, new Headers(), { id: 'm', quotaRemainingFraction: 0.9 })).toBeInstanceOf(APIError)
  })

  // agy fails these at once: NON_RETRYABLE_QUOTA_EXCEEDED since 1.5.28, "third-party quota
  // reached" with or without a detail since 1.5.32. QUOTA_LIMITED is the weekly window this
  // account hit on 2026-12-01, "Resets in 165h".
  const info = (reason: string) => `"details":[{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"${reason}"}]`
  test.each([
    ['NON_RETRYABLE_QUOTA_EXCEEDED', `{"error":{"code":429,"message":"Quota exceeded for this model.","status":"RESOURCE_EXHAUSTED",${info('NON_RETRYABLE_QUOTA_EXCEEDED')}}}`, 'Quota exceeded for this model.'],
    ['QUOTA_LIMITED', `{"error":{"code":429,"message":"Individual quota reached. Please upgrade your subscription. Resets in 165h.","status":"RESOURCE_EXHAUSTED",${info('QUOTA_LIMITED')}}}`, 'Resets in 165h.'],
    ['third-party quota reached, no detail', '{"error":{"code":429,"message":"third-party quota reached","status":"RESOURCE_EXHAUSTED"}}', 'third-party quota reached'],
  ])("a hard-quota 429 (%s) is final: thrown, not an APIError nor a refusal, in Google's words", (_name, body, words) => {
    // The list still shows quota left, so a bare one would otherwise read as the prompt refusal.
    const thrown = (() => {
      try {
        return antigravityApiError(429, body, new Headers(), { id: 'm', quotaRemainingFraction: 0.9 })
      } catch (error) {
        return error
      }
    })() as Error
    expect(thrown).toBeInstanceOf(AntigravityQuotaError)
    expect(thrown).toBeInstanceOf(ClaudeError)
    expect(thrown).not.toBeInstanceOf(APIError)
    expect(thrown).not.toBeInstanceOf(AntigravityRefusedError)
    expect(thrown.message).toContain(words)
  })
})

describe('loadCodeAssist', () => {
  test('the captured answer: project, and the paid tier over the current one', async () => {
    const fake = fakeCodeAssist({ loadCodeAssist: () => json(loadCodeAssistFixture) })
    expect(await loadCodeAssist(fake.deps)).toEqual({
      project: 'aicode-consumers',
      tierId: 'free-tier',
      tierName: 'Antigravity Starter Quota',
    })
    expect(JSON.parse(fake.requests[0]!.body!)).toEqual({ metadata: { ideType: 'ANTIGRAVITY' } })
  })

  test('without a paid tier, the current one; without either, no tier', async () => {
    const { paidTier: _paid, ...noPaid } = loadCodeAssistFixture
    expect(await loadCodeAssist(fakeCodeAssist({ loadCodeAssist: () => json(noPaid) }).deps)).toEqual({
      project: 'aicode-consumers',
      tierId: 'free-tier',
      tierName: 'Antigravity',
    })
    expect(
      await loadCodeAssist(fakeCodeAssist({ loadCodeAssist: () => json({ cloudaicompanionProject: ' p ' }) }).deps),
    ).toEqual({ project: 'p' })
  })

  test('no project → open agy once', async () => {
    const { cloudaicompanionProject: _p, ...noProject } = loadCodeAssistFixture
    const error = await loadCodeAssist(fakeCodeAssist({ loadCodeAssist: () => json(noProject) }).deps).catch(e => e)
    expect(error).toBeInstanceOf(AntigravityAuthError)
    expect(error.message).toBe(NO_PROJECT)
  })

  test('an error answer is an APIError', async () => {
    const fake = fakeCodeAssist({ loadCodeAssist: () => new Response('{"error":{"message":"boom"}}', { status: 500 }) })
    const error = await loadCodeAssist(fake.deps).catch(e => e)
    expect(error).toBeInstanceOf(APIError)
    expect(error.status).toBe(500)
  })
})

describe('fetchAntigravityCatalog', () => {
  test('the captured model list, read for the project', async () => {
    const fake = fakeCodeAssist({ fetchAvailableModels: () => json(availableModelsFixture) })
    const catalog = await fetchAntigravityCatalog('aicode-consumers', fake.deps)
    expect(JSON.parse(fake.requests[0]!.body!)).toEqual({ project: 'aicode-consumers' })
    expect(catalog.entries.map(entry => entry.value)).toEqual([
      'gemini-4-hydrogen',
      'gemini-3.8-flash',
      'claude-sonnet-4-6',
      'claude-opus-4-6-thinking',
      'gpt-oss-120b-medium',
    ])
    expect(catalog.defaultModel).toBe('gemini-4-hydrogen')
    expect(catalog.smallFastModel).toBe('gemini-3.5-flash-lite')
    expect(catalog.models.get('claude-sonnet-4-6')).toMatchObject({ family: 'claude', contextWindow: 250000 })
  })
})

describe('retrieveUserQuotaSummary', () => {
  test('the captured quota, one bucket per row', async () => {
    const fake = fakeCodeAssist({ retrieveUserQuotaSummary: () => json(quotaSummaryFixture) })
    expect(await retrieveUserQuotaSummary('aicode-consumers', fake.deps)).toEqual([
      { group: 'Gemini Models', window: 'weekly', remainingFraction: 0.89708, resetTime: '2026-12-07T00:23:51Z' },
      { group: 'Claude and GPT models', window: 'weekly', remainingFraction: 0.8846389, resetTime: '2026-12-07T01:40:09Z' },
      { group: 'Claude and GPT models', window: '5h', remainingFraction: 0.8846389, resetTime: '2026-11-30T06:40:09Z' },
    ])
    expect(JSON.parse(fake.requests[0]!.body!)).toEqual({ project: 'aicode-consumers' })
  })

  test('missing names and fields are left out; no groups is no buckets', async () => {
    const fake = fakeCodeAssist({
      retrieveUserQuotaSummary: [
        () => json({ groups: [{ buckets: [{ remainingFraction: '0.5', window: '' }] }, { displayName: 'Empty' }] }),
        () => json({}),
      ],
    })
    expect(await retrieveUserQuotaSummary('p', fake.deps)).toEqual([{ group: 'Models' }])
    expect(await retrieveUserQuotaSummary('p', fake.deps)).toEqual([])
  })
})

describe('loadAntigravityLogin', () => {
  test("a new sign-in's account and default model, read with its own token; nothing stored", async () => {
    store.data = storedLogins({ antigravity: { accessToken: 'old', project: 'old-project' } })
    const requests: AntigravityHttpRequest[] = []
    const login = await loadAntigravityLogin(
      { accessToken: 'ya29.new', refreshToken: '1//new' },
      {
        fetch: async req => {
          requests.push(req)
          return json(req.url.endsWith(':loadCodeAssist') ? loadCodeAssistFixture : SMALL_CATALOG)
        },
      },
    )
    expect(login).toEqual({ project: 'aicode-consumers', tierId: 'free-tier', tierName: 'Antigravity Starter Quota', defaultModel: 'agtest-fam' })
    expect(requests.map(req => req.authorization)).toEqual(['Bearer ya29.new', 'Bearer ya29.new'])
    expect(store.updates).toBe(0)
  })

  test('an account with no project fails, and no catalog is asked for', async () => {
    const requests: AntigravityHttpRequest[] = []
    const error = await loadAntigravityLogin(
      { accessToken: 'ya29.new' },
      {
        fetch: async req => {
          requests.push(req)
          return json({ currentTier: { id: 'free-tier' } })
        },
      },
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(AntigravityAuthError)
    expect(requests).toHaveLength(1)
  })
})

describe('ensureAntigravityAccount', () => {
  function account(overrides: Record<string, Handler | Handler[]> = {}) {
    return fakeCodeAssist({
      loadCodeAssist: () => json(loadCodeAssistFixture),
      fetchAvailableModels: () => json(SMALL_CATALOG),
      fetchUserInfo: () => json({ userSettings: {}, regionCode: 'BR' }),
      listExperiments: () => json({}),
      ...overrides,
    })
  }

  test('loads the account and its catalog once per login; no limits go to the process-wide table', async () => {
    store.data = storedLogins({ antigravity: { accessToken: 'a', refreshToken: 'r' } })
    const fake = account()
    const [first, second] = await Promise.all([ensureAntigravityAccount(fake.deps), ensureAntigravityAccount(fake.deps)])
    const third = await ensureAntigravityAccount(fake.deps)
    expect(first).toEqual({ project: 'aicode-consumers', tierId: 'free-tier', tierName: 'Antigravity Starter Quota' })
    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(fake.calls('loadCodeAssist')).toHaveLength(1)
    expect(fake.calls('fetchAvailableModels')).toHaveLength(1)
    expect(getAntigravityCatalog()?.defaultModel).toBe('agtest-fam')
    expect(getDiscoveredContextWindow('agtest-fam')).toBeUndefined()
  })

  test('fires fetchUserInfo and listExperiments for the project, without waiting on them', async () => {
    const fake = account({
      fetchUserInfo: () => new Response('nope', { status: 500 }),
    })
    await ensureAntigravityAccount(fake.deps)
    await tick()
    for (const method of ['fetchUserInfo', 'listExperiments']) {
      const calls = fake.calls(method)
      expect(calls).toHaveLength(1)
      expect(JSON.parse(calls[0]!.body!)).toEqual({ project: 'aicode-consumers' })
    }
  })

  test('the project and tier are saved into the stored login', async () => {
    store.data = storedLogins({ antigravity: { accessToken: 'a', refreshToken: 'r', email: 'user@example.com' } })
    await ensureAntigravityAccount(account().deps)
    expect(loginIn(store.data, 'antigravity')).toMatchObject({
      accessToken: 'a',
      refreshToken: 'r',
      email: 'user@example.com',
      project: 'aicode-consumers',
      tierId: 'free-tier',
      tierName: 'Antigravity Starter Quota',
    })
  })

  test('nothing is written when the stored project and tier already match, or nothing is stored', async () => {
    store.data = storedLogins({ antigravity: { accessToken: 'a', project: 'aicode-consumers', tierId: 'free-tier' } })
    await ensureAntigravityAccount(account().deps)
    expect(store.updates).toBe(0)
    _resetAntigravityAccountForTesting()
    store.data = {}
    await ensureAntigravityAccount(account().deps)
    expect(store.updates).toBe(0)
  })

  test("a load that ends after a new sign-in does not write the old account's project into it", async () => {
    store.data = storedLogins({ antigravity: { accessToken: 'a', refreshToken: 'r-old', email: 'a@example.com' } })
    const fake = account({
      loadCodeAssist: () => {
        replaceAntigravityLogin({ profileId: 'p1', accessToken: 'new', refreshToken: 'r-new', email: 'b@example.com' })
        return json(loadCodeAssistFixture)
      },
    })
    await ensureAntigravityAccount(fake.deps)
    expect(loginIn(store.data, 'antigravity')).toMatchObject({ accessToken: 'new', refreshToken: 'r-new', email: 'b@example.com' })
    expect((loginIn(store.data, 'antigravity') as Record<string, unknown>).project).toBeUndefined()
  })

  test('a failure is not kept: the next call loads again', async () => {
    const fake = account({
      loadCodeAssist: [() => new Response('{"error":{}}', { status: 500 }), () => json(loadCodeAssistFixture)],
    })
    await expect(ensureAntigravityAccount(fake.deps)).rejects.toBeInstanceOf(APIError)
    expect(await ensureAntigravityAccount(fake.deps)).toMatchObject({ project: 'aicode-consumers' })
    expect(fake.calls('loadCodeAssist')).toHaveLength(2)
  })
})

describe('refreshAntigravityCatalog', () => {
  const spies: Array<{ mockRestore: () => void }> = []
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore()
  })

  function account() {
    return fakeCodeAssist({
      loadCodeAssist: () => json(loadCodeAssistFixture),
      fetchAvailableModels: () => json(SMALL_CATALOG),
      fetchUserInfo: () => json({}),
      listExperiments: () => json({}),
    })
  }

  test('the first call uses the catalog the account load just fetched', async () => {
    const fake = account()
    const catalog = await refreshAntigravityCatalog(fake.deps)
    expect(catalog).toBe(getAntigravityCatalog()!)
    expect(fake.calls('fetchAvailableModels')).toHaveLength(1)
  })

  test('a catalog under a minute old is kept; an older one is fetched again', async () => {
    const fake = account()
    const start = Date.now()
    await ensureAntigravityAccount(fake.deps)
    const loaded = getAntigravityCatalog()
    const now = spyOn(Date, 'now')
    spies.push(now)

    now.mockReturnValue(start + 30_000)
    expect(await refreshAntigravityCatalog(fake.deps)).toBe(loaded!)
    expect(fake.calls('fetchAvailableModels')).toHaveLength(1)

    now.mockReturnValue(start + 120_000)
    const refreshed = await refreshAntigravityCatalog(fake.deps)
    expect(refreshed).not.toBe(loaded!)
    expect(getAntigravityCatalog()).toBe(refreshed)
    expect(fake.calls('fetchAvailableModels')).toHaveLength(2)

    // Fresh again from the new fetch's time.
    now.mockReturnValue(start + 150_000)
    expect(await refreshAntigravityCatalog(fake.deps)).toBe(refreshed)
    expect(fake.calls('fetchAvailableModels')).toHaveLength(2)
  })

  test('no catalog in memory after the load → fetched', async () => {
    const fake = account()
    await ensureAntigravityAccount(fake.deps)
    setAntigravityCatalog(null)
    const catalog = await refreshAntigravityCatalog(fake.deps)
    expect(catalog.defaultModel).toBe('agtest-fam')
    expect(fake.calls('fetchAvailableModels')).toHaveLength(2)
  })
})
