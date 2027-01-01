// A claude.ai token the API refuses while the retry loop runs. On a Mac that
// slept between attempts the loop outlived its token, and the turn ended with
// "Please run /login" although the login was fine: five times in ten days.
//
// The client, the loop and the refresh are the real ones; only the network is
// faked. Each answer carries `x-should-retry: false` like the API's own 401 and
// 403 (checked against api.anthropic.com, 2027-01-01).
import { APIError } from '@anthropic-ai/sdk'
import axios from 'axios'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'

import { saveGlobalConfig } from 'src/platform/config/config.js'
import type { SecureStorageData } from 'src/platform/secureStorage/index.js'
import { type AnthropicAccounts, HOME, installAnthropicAccounts, OTHER, WORK } from 'src/providers/oauth/__testutils__/anthropicAccounts.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import { getAnthropicClient } from 'src/providers/transport/client.js'
import { CannotRetryError, withRetry } from 'src/providers/transport/withRetry.js'

const ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_REMOTE', 'CLAUDIN_MAX_RETRIES'] as const
const savedEnv = ENV.map(key => [key, process.env[key]] as const)
const build = globalThis as { MACRO?: unknown }
const savedMacro = build.MACRO
const realFetch = globalThis.fetch

const EXPIRED = [401, 'OAuth access token has expired. Re-authenticate to continue.'] as const
const REVOKED = [403, 'OAuth token has been revoked. Please obtain a new token.'] as const

type Answer = readonly [status: number, message: string] | 'ok'

let accounts: AnthropicAccounts
/** The credential of each request, in order. */
let sent: string[]
/** The refresh token of each renewal asked for. */
let renewals: string[]
let post: ReturnType<typeof spyOn>
/** What the token endpoint does; the default hands out `fresh:<refresh token>`. */
let onRenewal: (refreshToken: string) => unknown

function stored(profileId = WORK) {
  const account = accounts.storage.data.accounts![profileId]!
  return account.credentials as NonNullable<SecureStorageData['claudeAiOauth']>
}

/** Time passes: the token the running loop was given is over. */
const expire = () => void (stored().expiresAt = 1)

/** Another session renews the login. */
const renewElsewhere = () =>
  void Object.assign(stored(), { accessToken: 'token:elsewhere', refreshToken: 'work+', expiresAt: 4_102_444_800_000 })

const answer = (status: number, message: string): Response =>
  Response.json(
    { type: 'error', error: { type: status === 401 ? 'authentication_error' : 'permission_error', message } },
    { status, headers: { 'x-should-retry': status < 500 ? 'false' : 'true', 'retry-after-ms': '0' } },
  )

/** One request through the loop. Each answer is for one attempt; `before` runs when its request arrives. */
async function ask(answers: Answer[], before: Partial<Record<number, () => void>> = {}) {
  // Replaced, not handed to the client: pickFetch goes past an override to the network.
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    const attempt = sent.push(headers.get('authorization') ?? `key ${headers.get('x-api-key')}`)
    before[attempt]?.()
    const next = answers[attempt - 1] ?? 'ok'
    return next === 'ok' ? Response.json({ type: 'message', content: [] }) : answer(...next)
  }) as unknown as typeof fetch
  const loop = withRetry(
    () => getAnthropicClient({ maxRetries: 0, model: 'claude-opus-4-7' }),
    client => client.messages.create({ model: 'claude-opus-4-7', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
    { model: 'claude-opus-4-7', thinkingConfig: { type: 'disabled' } },
  )
  const notices: number[] = []
  try {
    for (;;) {
      const step = await loop.next()
      if (step.done) return { answered: step.value.type === 'message', notices }
      notices.push((step.value.error as { status?: number }).status ?? 0)
    }
  } catch (error) {
    return { answered: false, error, notices }
  }
}

beforeEach(() => {
  for (const key of ENV) delete process.env[key]
  build.MACRO = { VERSION: 'test' }
  accounts = installAnthropicAccounts(WORK)
  // With the account known in full, a refresh asks for no profile.
  Object.assign(stored().account!, { billingType: 'stripe', accountCreatedAt: 'a', subscriptionCreatedAt: 's' })
  stored().rateLimitTier = 'default_claude_max_5x'
  sent = []
  renewals = []
  onRenewal = refreshToken => ({
    status: 200,
    data: {
      access_token: `fresh:${refreshToken}`,
      refresh_token: `${refreshToken}+`,
      expires_in: 28_800,
      scope: 'user:inference user:profile user:mcp_servers',
    },
  })
  post = spyOn(axios, 'post').mockImplementation((async (_url: string, body: { refresh_token: string }) => {
    renewals.push(body.refresh_token)
    return onRenewal(body.refresh_token)
  }) as unknown as typeof axios.post)
})

afterEach(() => {
  globalThis.fetch = realFetch
  post.mockRestore()
  accounts.restore()
  build.MACRO = savedMacro
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('a token past its time, refused in the middle of the loop', () => {
  test.each([
    ['expired', EXPIRED],
    ['revoked', REVOKED],
  ] as const)('as %s is renewed, and the request goes out again', async (_why, refusal) => {
    const result = await ask([[500, 'down'], refusal], { 1: expire })

    expect(result).toEqual({ answered: true, notices: [500] })
    expect(sent).toEqual(['Bearer token:work', 'Bearer token:work', 'Bearer fresh:work'])
    expect(renewals).toEqual(['work'])
    expect(stored().accessToken).toBe('fresh:work')
  })

  test('is replaced by the one another session renewed, without asking for a third', async () => {
    const result = await ask([[500, 'down'], EXPIRED], { 2: renewElsewhere })

    expect(result.answered).toBe(true)
    expect(sent.at(-1)).toBe('Bearer token:elsewhere')
    expect(renewals).toEqual([])
  })

  test('is replaced by it too when the other session gets there first by a moment', async () => {
    // It renews between this one's look at the stored login and its own renewal.
    const { readAsync } = accounts.storage
    let looks = 0
    const result = await ask([[500, 'down'], EXPIRED], {
      1: expire,
      2: () => {
        accounts.storage.readAsync = async () => {
          const seen = await readAsync()
          if (++looks === 1) renewElsewhere()
          return seen
        }
      },
    })

    expect(result.answered).toBe(true)
    expect(sent.at(-1)).toBe('Bearer token:elsewhere')
    expect(renewals).toEqual([])
  })
})

describe('what still ends on the first refusal', () => {
  test('a login that cannot be renewed', async () => {
    onRenewal = () => {
      throw new axios.AxiosError('invalid_grant')
    }

    const result = await ask([[500, 'down'], EXPIRED], { 1: expire })

    expect(result.error).toBeInstanceOf(CannotRetryError)
    expect((result.error as Error).message).toContain('OAuth access token has expired')
    expect(sent).toHaveLength(2)
    expect(renewals).toEqual(['work'])
  })

  test('a server that refuses the renewed token as well', async () => {
    const result = await ask([EXPIRED, EXPIRED, EXPIRED], { 1: expire })

    expect(result.error).toBeInstanceOf(CannotRetryError)
    expect(sent).toEqual(['Bearer token:work', 'Bearer fresh:work'])
    expect(renewals).toEqual(['work'])
  })

  test('any other refusal of a good token', async () => {
    const result = await ask([[403, 'Your organization does not allow this.']])

    expect(result.error).toBeInstanceOf(CannotRetryError)
    expect(sent).toHaveLength(1)
    expect(renewals).toEqual([])
  })

  test.each([
    ['an API key', undefined, 'key sk-ant-user'],
    // The SDK reads this one by itself, into the field a login's token is in.
    ['a token of the environment', 'from-the-env', 'Bearer from-the-env'],
  ])('%s, with a claude.ai login stored beside it', async (_what, authToken, credential) => {
    saveGlobalConfig(current => ({
      ...current,
      providerProfiles: current.providerProfiles?.map(profile => ({ ...profile, apiKey: 'sk-ant-user' })),
    }))
    invalidateActiveProviderCache()
    if (authToken) process.env.ANTHROPIC_AUTH_TOKEN = authToken

    const result = await ask([[401, 'invalid credential']])

    expect(result.error).toBeInstanceOf(CannotRetryError)
    expect(sent).toEqual([credential])
    expect(renewals).toEqual([])
  })
})

test("another provider's refused token is not taken for the claude.ai one", async () => {
  // With one account stored, a profile with no login of its own goes by it.
  delete accounts.storage.data.accounts![HOME]
  accounts.switchTo(OTHER)
  const refused = APIError.generate(401, undefined, 'bad token', new Headers({ 'x-should-retry': 'false' }))
  let requests = 0
  const loop = withRetry(
    // What the Copilot lane builds: the same SDK client, with a token of its own.
    async () => ({ authToken: 'copilot' }) as never,
    async () => {
      requests++
      throw refused
    },
    { model: 'm', thinkingConfig: { type: 'disabled' } },
  )

  await expect(loop.next()).rejects.toBeInstanceOf(CannotRetryError)

  expect(requests).toBe(1)
  expect(renewals).toEqual([])
})
