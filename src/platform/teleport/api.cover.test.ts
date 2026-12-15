// Cover for teleport/api.ts, written ahead of the slice-ownership round, which
// deletes the remote-session client and with it this module's last three
// exports (the message-content type, and the event and title writers it used).
// Nothing here calls, imports or asserts on those three: this suite pins what
// survives — the transient-error test, the GET retry loop and its backoff, the
// CodeSession schema, the OAuth headers, the auth preflight both fetchers run
// first, the SessionResource → CodeSession mapping, fetchSession's status
// handling, and the branch read off a session's outcomes.
//
// Everything is stubbed at the boundary the module already crosses: axios.get
// (spied, restored after each test, and failing loudly when a test did not
// script it), `sleep` (so the 2/4/8/16 s backoff is recorded, not waited),
// `getClaudeAIOAuthTokens` and `getOrganizationUUID`. The config dir is a temp
// dir and `fetch` is trapped, so neither the network nor the developer's
// credentials are ever reached. What stays uncovered is the loop's trailing
// `throw lastError` and the `?? 2000` delay fallback, which no attempt count
// can reach (the last attempt always throws inside the catch).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import axios, { AxiosError, AxiosHeaders, type AxiosRequestConfig, type AxiosResponse } from 'axios'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  axiosGetWithRetry,
  type CodeSession,
  CodeSessionSchema,
  fetchCodeSessionsFromSessionsAPI,
  fetchSession,
  getBranchFromSession,
  getOAuthHeaders,
  isTransientNetworkError,
  type ListSessionsResponse,
  type Outcome,
  type SessionContextSource,
  type SessionResource,
} from 'src/platform/teleport/api.js'
import * as auth from 'src/providers/auth/auth.js'
import * as oauthClient from 'src/providers/oauth/client.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'
import { getOauthConfig } from 'src/shared/constants/oauth.js'
import * as log from 'src/shared/log.js'
import * as sleepModule from 'src/shared/sleep.js'

const LOGIN_REQUIRED_RE = /^Claude Code web sessions require authentication with a Claude\.ai account\. API key authentication is not sufficient\. Please run \/login to authenticate, or check your authentication status with \/status\.$/
const NO_ORG_RE = /^Unable to get organization UUID$/

const TOKENS: OAuthTokens = {
  accessToken: 'sk-ant-oat-cover',
  refreshToken: null,
  expiresAt: null,
  scopes: [],
  subscriptionType: null,
  rateLimitTier: null,
}
const ORG = 'org-0000-cover'

const EXPECTED_HEADERS = {
  Authorization: 'Bearer sk-ant-oat-cover',
  'Content-Type': 'application/json',
  'anthropic-version': '2023-06-01',
  'anthropic-beta': 'ccr-byoc-2025-07-29',
  'x-organization-uuid': ORG,
}

function response<T>(status: number, data: T, statusText = ''): AxiosResponse<T> {
  return { data, status, statusText, headers: {}, config: { headers: new AxiosHeaders() } }
}

function networkError(message = 'socket hang up'): AxiosError {
  return new AxiosError(message, 'ERR_NETWORK')
}

function statusError(status: number, message = `status ${status}`): AxiosError {
  return new AxiosError(message, 'ERR_BAD_RESPONSE', undefined, undefined, response(status, null))
}

function session(overrides: Partial<SessionResource> & { sources?: SessionContextSource[]; outcomes?: Outcome[] | null }): SessionResource {
  const { sources = [], outcomes = null, ...rest } = overrides
  return {
    type: 'session',
    id: 'sess_1',
    title: 'A session',
    session_status: 'idle',
    environment_id: 'env_1',
    created_at: '2026-12-01T00:00:00Z',
    updated_at: '2026-12-02T00:00:00Z',
    session_context: {
      sources,
      cwd: '/workspace',
      outcomes,
      custom_system_prompt: null,
      append_system_prompt: null,
      model: null,
    },
    ...rest,
  }
}

function list(data: SessionResource[]): ListSessionsResponse {
  return { data, has_more: false, first_id: null, last_id: null }
}

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
const savedFetch = globalThis.fetch
let configDir = ''

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'teleport-api-cover-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  globalThis.fetch = (async () => {
    throw new Error('teleport api cover: unexpected network access')
  }) as unknown as typeof fetch
})

afterAll(() => {
  globalThis.fetch = savedFetch
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

let getSpy: ReturnType<typeof spyOn<typeof axios, 'get'>>
let sleepSpy: ReturnType<typeof spyOn<typeof sleepModule, 'sleep'>>
let tokensSpy: ReturnType<typeof spyOn<typeof auth, 'getClaudeAIOAuthTokens'>>
let orgSpy: ReturnType<typeof spyOn<typeof oauthClient, 'getOrganizationUUID'>>
let logErrorSpy: ReturnType<typeof spyOn<typeof log, 'logError'>>
let delays: number[] = []

beforeEach(() => {
  delays = []
  getSpy = spyOn(axios, 'get').mockImplementation(async (url: string) => {
    throw new Error(`teleport api cover: unscripted axios.get(${url})`)
  })
  sleepSpy = spyOn(sleepModule, 'sleep').mockImplementation(async (ms: number) => {
    delays.push(ms)
  })
  tokensSpy = spyOn(auth, 'getClaudeAIOAuthTokens').mockReturnValue(TOKENS)
  orgSpy = spyOn(oauthClient, 'getOrganizationUUID').mockResolvedValue(ORG)
  logErrorSpy = spyOn(log, 'logError').mockImplementation(() => {})
})

afterEach(() => {
  getSpy.mockRestore()
  sleepSpy.mockRestore()
  tokensSpy.mockRestore()
  orgSpy.mockRestore()
  logErrorSpy.mockRestore()
})

describe('isTransientNetworkError', () => {
  test('anything that is not an axios error is never retried', () => {
    expect(isTransientNetworkError(new Error('boom'))).toBe(false)
    expect(isTransientNetworkError('boom')).toBe(false)
    expect(isTransientNetworkError(undefined)).toBe(false)
  })

  test('an axios error with no response (the request never landed) is transient', () => {
    expect(isTransientNetworkError(networkError())).toBe(true)
  })

  test('a 5xx is transient from 500 up; a 4xx is not', () => {
    expect(isTransientNetworkError(statusError(500))).toBe(true)
    expect(isTransientNetworkError(statusError(503))).toBe(true)
    expect(isTransientNetworkError(statusError(499))).toBe(false)
    expect(isTransientNetworkError(statusError(404))).toBe(false)
    expect(isTransientNetworkError(statusError(401))).toBe(false)
  })
})

describe('axiosGetWithRetry', () => {
  test('a first-try success returns that response and never sleeps', async () => {
    const ok = response(200, { hello: 'world' })
    getSpy.mockResolvedValueOnce(ok)
    const config: AxiosRequestConfig = { headers: { 'x-a': '1' } }
    await expect(axiosGetWithRetry('https://example.test/a', config)).resolves.toBe(ok)
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(getSpy.mock.calls[0]).toEqual(['https://example.test/a', config])
    expect(getSpy.mock.calls[0]?.[1]).toBe(config)
    expect(delays).toEqual([])
  })

  test('the config is optional and handed to axios as undefined', async () => {
    getSpy.mockResolvedValueOnce(response(200, null))
    await axiosGetWithRetry('https://example.test/b')
    expect(getSpy.mock.calls[0]).toEqual(['https://example.test/b', undefined])
  })

  test('a client error is rethrown at once, untouched', async () => {
    const notFound = statusError(404)
    getSpy.mockRejectedValueOnce(notFound)
    await expect(axiosGetWithRetry('https://example.test/c')).rejects.toBe(notFound)
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(delays).toEqual([])
  })

  test('a non-axios error is rethrown at once', async () => {
    const plain = new Error('not axios')
    getSpy.mockRejectedValueOnce(plain)
    await expect(axiosGetWithRetry('https://example.test/d')).rejects.toBe(plain)
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(delays).toEqual([])
  })

  test('transient failures back off 2s then 4s before the success that ends the loop', async () => {
    const ok = response(200, 'third time')
    getSpy
      .mockRejectedValueOnce(networkError())
      .mockRejectedValueOnce(statusError(502))
      .mockResolvedValueOnce(ok)
    await expect(axiosGetWithRetry('https://example.test/e')).resolves.toBe(ok)
    expect(getSpy).toHaveBeenCalledTimes(3)
    expect(delays).toEqual([2000, 4000])
  })

  test('a transient failure followed by a client error stops retrying there', async () => {
    const forbidden = statusError(403)
    getSpy.mockRejectedValueOnce(statusError(500)).mockRejectedValueOnce(forbidden)
    await expect(axiosGetWithRetry('https://example.test/f')).rejects.toBe(forbidden)
    expect(getSpy).toHaveBeenCalledTimes(2)
    expect(delays).toEqual([2000])
  })

  test('five transient failures (four retries) throw the LAST error after 2/4/8/16s', async () => {
    const errors = [1, 2, 3, 4, 5].map(n => networkError(`attempt ${n}`))
    for (const e of errors) getSpy.mockRejectedValueOnce(e)
    getSpy.mockResolvedValueOnce(response(200, 'never reached'))
    await expect(axiosGetWithRetry('https://example.test/g')).rejects.toBe(errors[4])
    expect(getSpy).toHaveBeenCalledTimes(5)
    expect(delays).toEqual([2000, 4000, 8000, 16000])
  })
})

describe('CodeSessionSchema', () => {
  const valid: CodeSession = {
    id: 'cs_1',
    title: 'Title',
    description: '',
    status: 'working',
    repo: { name: 'widgets', owner: { login: 'acme' }, default_branch: 'main' },
    turns: ['t1'],
    created_at: '2026-12-01',
    updated_at: '2026-12-02',
  }

  test('is built once and reused', () => {
    expect(CodeSessionSchema()).toBe(CodeSessionSchema())
  })

  test('accepts a full session, and a null repo or one without a default branch', () => {
    expect(CodeSessionSchema().parse(valid)).toEqual(valid)
    expect(CodeSessionSchema().safeParse({ ...valid, repo: null }).success).toBe(true)
    expect(
      CodeSessionSchema().safeParse({ ...valid, repo: { name: 'w', owner: { login: 'a' } } }).success,
    ).toBe(true)
  })

  test('accepts exactly the seven statuses it lists', () => {
    for (const status of ['idle', 'working', 'waiting', 'completed', 'archived', 'cancelled', 'rejected']) {
      expect(CodeSessionSchema().safeParse({ ...valid, status }).success).toBe(true)
    }
    // The Sessions API's own statuses are not all in that list.
    expect(CodeSessionSchema().safeParse({ ...valid, status: 'running' }).success).toBe(false)
    expect(CodeSessionSchema().safeParse({ ...valid, status: 'requires_action' }).success).toBe(false)
  })

  test('rejects a missing field and strips an unknown one', () => {
    const { turns: _turns, ...noTurns } = valid
    expect(CodeSessionSchema().safeParse(noTurns).success).toBe(false)
    expect(CodeSessionSchema().safeParse({ ...valid, repo: undefined }).success).toBe(false)
    expect(CodeSessionSchema().parse({ ...valid, extra: 1 })).toEqual(valid)
  })
})

describe('getOAuthHeaders', () => {
  test('is the bearer token plus JSON and the pinned anthropic-version', () => {
    expect(getOAuthHeaders('tok')).toEqual({
      Authorization: 'Bearer tok',
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
    })
  })
})

// Both fetchers run the same preflight before any request goes out.
describe.each([
  ['fetchCodeSessionsFromSessionsAPI', () => fetchCodeSessionsFromSessionsAPI()],
  ['fetchSession', () => fetchSession('sess_1')],
])('%s auth preflight', (_name, run) => {
  test('no claude.ai token: asks for /login, never resolves the org nor sends anything', async () => {
    tokensSpy.mockReturnValue(null)
    await expect(run()).rejects.toThrow(LOGIN_REQUIRED_RE)
    expect(orgSpy).not.toHaveBeenCalled()
    expect(getSpy).not.toHaveBeenCalled()
    expect(logErrorSpy).not.toHaveBeenCalled()
  })

  test('no organization UUID: refuses before any request', async () => {
    orgSpy.mockResolvedValue(null)
    await expect(run()).rejects.toThrow(NO_ORG_RE)
    expect(getSpy).not.toHaveBeenCalled()
  })

  test('an empty organization UUID is refused too', async () => {
    orgSpy.mockResolvedValue('')
    await expect(run()).rejects.toThrow(NO_ORG_RE)
    expect(getSpy).not.toHaveBeenCalled()
  })
})

describe('fetchCodeSessionsFromSessionsAPI', () => {
  test('GETs /v1/sessions with the OAuth, beta and org headers and nothing else', async () => {
    getSpy.mockResolvedValueOnce(response(200, list([])))
    await expect(fetchCodeSessionsFromSessionsAPI()).resolves.toEqual([])
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(getSpy.mock.calls[0]).toEqual([
      `${getOauthConfig().BASE_API_URL}/v1/sessions`,
      { headers: EXPECTED_HEADERS },
    ])
  })

  test('maps each SessionResource to a CodeSession, repo read off the first git source', async () => {
    const data = list([
      session({
        id: 'sess_a',
        title: 'Fix the bug',
        session_status: 'running',
        sources: [
          { type: 'knowledge_base', knowledge_base_id: 'kb_1' },
          { type: 'git_repository', url: 'https://github.com/acme/widgets', revision: 'feature/x' },
          { type: 'git_repository', url: 'https://github.com/other/second', revision: 'ignored' },
        ],
      }),
      session({
        id: 'sess_b',
        title: null,
        session_status: 'archived',
        sources: [{ type: 'git_repository', url: 'git@github.com:acme/api.git', revision: null }],
      }),
      session({ id: 'sess_c', title: '', sources: [{ type: 'git_repository', url: 'https://github.com/acme/x', revision: '' }] }),
      session({ id: 'sess_d', sources: [{ type: 'knowledge_base', knowledge_base_id: 'kb_2' }] }),
      session({ id: 'sess_e', sources: [{ type: 'git_repository', url: 'https://gitlab.com/acme/widgets' }] }),
      session({ id: 'sess_f', sources: [{ type: 'git_repository', url: '' }] }),
    ])
    getSpy.mockResolvedValueOnce(response(200, data))

    const sessions = await fetchCodeSessionsFromSessionsAPI()

    expect(sessions).toEqual([
      {
        id: 'sess_a',
        title: 'Fix the bug',
        description: '',
        // session_status is cast, not mapped: 'running' is not a CodeSession status.
        status: 'running' as never,
        repo: { name: 'widgets', owner: { login: 'acme' }, default_branch: 'feature/x' },
        turns: [],
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-02T00:00:00Z',
      },
      {
        id: 'sess_b',
        title: 'Untitled',
        description: '',
        status: 'archived',
        repo: { name: 'api', owner: { login: 'acme' }, default_branch: undefined },
        turns: [],
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-02T00:00:00Z',
      },
      {
        id: 'sess_c',
        title: 'Untitled',
        description: '',
        status: 'idle',
        repo: { name: 'x', owner: { login: 'acme' }, default_branch: undefined },
        turns: [],
        created_at: '2026-12-01T00:00:00Z',
        updated_at: '2026-12-02T00:00:00Z',
      },
      expect.objectContaining({ id: 'sess_d', repo: null }),
      expect.objectContaining({ id: 'sess_e', repo: null }),
      expect.objectContaining({ id: 'sess_f', repo: null }),
    ])
    expect(Object.keys(sessions[0] ?? {})).toEqual([
      'id',
      'title',
      'description',
      'status',
      'repo',
      'turns',
      'created_at',
      'updated_at',
    ])
  })

  test('an owner/name source without a host still parses as GitHub', async () => {
    getSpy.mockResolvedValueOnce(
      response(200, list([session({ sources: [{ type: 'git_repository', url: 'acme/widgets.git' }] })])),
    )
    const [only] = await fetchCodeSessionsFromSessionsAPI()
    expect(only?.repo).toEqual({ name: 'widgets', owner: { login: 'acme' }, default_branch: undefined })
  })

  test('goes through the retry loop: a transient failure is retried after 2s', async () => {
    getSpy.mockRejectedValueOnce(networkError()).mockResolvedValueOnce(response(200, list([session({})])))
    const sessions = await fetchCodeSessionsFromSessionsAPI()
    expect(sessions).toHaveLength(1)
    expect(getSpy).toHaveBeenCalledTimes(2)
    expect(delays).toEqual([2000])
  })

  test('a 2xx other than 200 is an error, logged and rethrown', async () => {
    getSpy.mockResolvedValueOnce(response(203, list([session({})]), 'Non-Authoritative Information'))
    await expect(fetchCodeSessionsFromSessionsAPI()).rejects.toThrow(
      'Failed to fetch code sessions: Non-Authoritative Information',
    )
    expect(logErrorSpy).toHaveBeenCalledTimes(1)
    const logged = logErrorSpy.mock.calls[0]?.[0]
    expect(logged).toBeInstanceOf(Error)
    expect((logged as Error).message).toBe('Failed to fetch code sessions: Non-Authoritative Information')
  })

  test('a request error is logged and rethrown as the same object', async () => {
    const unauthorized = statusError(401, 'Request failed with status code 401')
    getSpy.mockRejectedValueOnce(unauthorized)
    await expect(fetchCodeSessionsFromSessionsAPI()).rejects.toBe(unauthorized)
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(logErrorSpy).toHaveBeenCalledTimes(1)
    expect(logErrorSpy.mock.calls[0]?.[0]).toBe(unauthorized)
  })
})

describe('fetchSession', () => {
  test('GETs /v1/sessions/<id> once, 15s timeout, accepting every status below 500', async () => {
    const body = session({ id: 'sess_42' })
    getSpy.mockResolvedValueOnce(response(200, body))
    await expect(fetchSession('sess_42')).resolves.toBe(body)
    expect(getSpy).toHaveBeenCalledTimes(1)
    const [url, config] = getSpy.mock.calls[0] ?? []
    expect(url).toBe(`${getOauthConfig().BASE_API_URL}/v1/sessions/sess_42`)
    expect(config?.headers).toEqual(EXPECTED_HEADERS)
    expect(config?.timeout).toBe(15000)
    expect(Object.keys(config ?? {}).sort()).toEqual(['headers', 'timeout', 'validateStatus'])
    const validateStatus = config?.validateStatus
    expect(validateStatus?.(200)).toBe(true)
    expect(validateStatus?.(404)).toBe(true)
    expect(validateStatus?.(499)).toBe(true)
    expect(validateStatus?.(500)).toBe(false)
  })

  test('404 is "Session not found", ahead of any message the API sent', async () => {
    getSpy.mockResolvedValueOnce(response(404, { error: { message: 'api says gone' } }, 'Not Found'))
    await expect(fetchSession('sess_x')).rejects.toThrow(/^Session not found: sess_x$/)
  })

  test('401 asks to /login again, ahead of any message the API sent', async () => {
    getSpy.mockResolvedValueOnce(response(401, { error: { message: 'api says expired' } }, 'Unauthorized'))
    await expect(fetchSession('sess_x')).rejects.toThrow(/^Session expired\. Please run \/login to sign in again\.$/)
  })

  test('any other status surfaces the API error message when there is one', async () => {
    getSpy.mockResolvedValueOnce(response(403, { error: { message: 'Org not allowed' } }, 'Forbidden'))
    await expect(fetchSession('sess_x')).rejects.toThrow(/^Org not allowed$/)
  })

  test('otherwise it names the status and its text', async () => {
    getSpy.mockResolvedValueOnce(response(403, {}, 'Forbidden'))
    await expect(fetchSession('sess_x')).rejects.toThrow(/^Failed to fetch session: 403 Forbidden$/)
    getSpy.mockResolvedValueOnce(response(400, null, 'Bad Request'))
    await expect(fetchSession('sess_x')).rejects.toThrow(/^Failed to fetch session: 400 Bad Request$/)
    getSpy.mockResolvedValueOnce(response(204, { error: { message: '' } }, 'No Content'))
    await expect(fetchSession('sess_x')).rejects.toThrow(/^Failed to fetch session: 204 No Content$/)
  })

  test('a thrown request error propagates as is, with no retry and no log', async () => {
    const serverDown = statusError(503)
    getSpy.mockRejectedValueOnce(serverDown)
    await expect(fetchSession('sess_x')).rejects.toBe(serverDown)
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(delays).toEqual([])
    expect(logErrorSpy).not.toHaveBeenCalled()
  })
})

describe('getBranchFromSession', () => {
  const git = (branches: string[]): Outcome => ({
    type: 'git_repository',
    git_info: { type: 'github', repo: 'acme/widgets', branches },
  })

  test('no outcomes, or an empty list, has no branch', () => {
    expect(getBranchFromSession(session({ outcomes: null }))).toBeUndefined()
    expect(getBranchFromSession(session({ outcomes: [] }))).toBeUndefined()
  })

  test('the first branch of the first git outcome', () => {
    expect(getBranchFromSession(session({ outcomes: [git(['claude/one', 'claude/two'])] }))).toBe('claude/one')
    expect(getBranchFromSession(session({ outcomes: [git(['first']), git(['second'])] }))).toBe('first')
  })

  test('skips an outcome of another type to reach the git one', () => {
    const other = { type: 'artifact', git_info: { type: 'github', repo: 'x/y', branches: ['wrong'] } } as unknown as Outcome
    expect(getBranchFromSession(session({ outcomes: [other, git(['right'])] }))).toBe('right')
    expect(getBranchFromSession(session({ outcomes: [other] }))).toBeUndefined()
  })

  test('a git outcome with no branches, or no git_info, has no branch', () => {
    expect(getBranchFromSession(session({ outcomes: [git([])] }))).toBeUndefined()
    const bare = { type: 'git_repository' } as unknown as Outcome
    expect(getBranchFromSession(session({ outcomes: [bare] }))).toBeUndefined()
  })
})
