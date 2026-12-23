import { describe, expect, test } from 'bun:test'

import { ZaiSessionExpiredError, type ZaiCredentialBlob } from 'src/providers/oauth/zaiCredentials.js'
import {
  buildZaiLimitRows,
  fetchZaiLimits,
  fetchZaiQuota,
  type ZaiLimitsDeps,
} from 'src/providers/usage/zaiLimits.js'

const SESSION: ZaiCredentialBlob = {
  profileId: 'p1',
  businessToken: 'b',
  businessExpiresAt: 2_000_000_000_000,
  organizationId: 'org',
  projectId: 'proj',
  apiKeyId: 'key',
  accessToken: 'access',
  expiresAt: 2_000_000_000_000,
}

describe('fetchZaiQuota', () => {
  test('reads the windows with the access token bare, as ZCode does, skipping malformed rows', async () => {
    let sent: { url: string; headers: Headers } | undefined
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      sent = { url, headers: new Headers(init?.headers) }
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            level: 'pro',
            limits: [
              { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 1, nextResetTime: 1_796_068_551_611 },
              { type: 'CREDIT_LIMIT', unit: 6, percentage: 40 },
              { type: 'CREDIT_LIMIT', number: 1 },
            ],
          },
          success: true,
        }),
      )
    }) as unknown as typeof fetch

    const quota = await fetchZaiQuota('access', fetchImpl)

    expect(sent?.url).toBe('https://api.z.ai/api/monitor/usage/quota/limit')
    expect(sent?.headers.get('authorization')).toBe('access')
    expect(sent?.headers.get('user-agent')).toBe('undici')
    expect(quota).toEqual({
      level: 'pro',
      limits: [
        { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 1, nextResetTime: 1_796_068_551_611 },
        { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: 40, nextResetTime: undefined },
      ],
    })
  })

  test('a null or non-object row is skipped, not a crash', async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({ code: 200, data: { limits: [null, 'x', { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 2 }] } }),
      )) as unknown as typeof fetch

    const quota = await fetchZaiQuota('access', fetchImpl)

    expect(quota.limits).toEqual([{ type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 2, nextResetTime: undefined }])
  })

  test('a rejected token throws with the status', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ code: 401, msg: 'token expired' }), { status: 401 })) as unknown as typeof fetch

    await expect(fetchZaiQuota('access', fetchImpl)).rejects.toThrow('Z.ai quota failed (401')
  })
})

describe('buildZaiLimitRows', () => {
  test('names each window by its unit and marks the tool quota', () => {
    const rows = buildZaiLimitRows([
      { type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 12, nextResetTime: 0 },
      { type: 'CREDIT_LIMIT', unit: 6, number: 1, percentage: 140 },
      { type: 'CREDIT_LIMIT', unit: 6, number: 2, percentage: -3 },
      { type: 'TIME_LIMIT', unit: 5, number: 1, percentage: 7 },
      { type: 'TIME_LIMIT', unit: 5, number: 3, percentage: 7 },
      { type: 'CREDIT_LIMIT', unit: 9, number: 1, percentage: 7 },
    ])

    expect(rows).toEqual([
      { kind: 'window', label: '5h', usedPercent: 12, resetsAt: '1970-01-01T00:00:00.000Z' },
      { kind: 'window', label: 'weekly', usedPercent: 100 },
      { kind: 'window', label: '2 weeks', usedPercent: 0 },
      { kind: 'window', label: 'tools · monthly', usedPercent: 7 },
      { kind: 'window', label: 'tools · 3 months', usedPercent: 7 },
      { kind: 'window', label: 'limit', usedPercent: 7 },
    ])
  })
})

describe('fetchZaiLimits', () => {
  function deps(overrides: Partial<ZaiLimitsDeps> = {}): ZaiLimitsDeps {
    return {
      refresh: async () => ({ refreshed: false, credentials: SESSION }),
      readCredentials: async () => SESSION,
      fetchQuota: async () => ({ level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 9 }] }),
      ...overrides,
    }
  }

  test('a login reads its quota with the fresh token and names the plan', async () => {
    const tokens: string[] = []
    const limits = await fetchZaiLimits(
      {},
      deps({
        fetchQuota: async token => {
          tokens.push(token)
          return { level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 9 }] }
        },
      }),
    )

    expect(tokens).toEqual(['access'])
    expect(limits).toMatchObject({ plan: 'GLM Coding Pro', rows: [{ label: '5h', usedPercent: 9 }] })
  })

  test('without a level there is no plan name', async () => {
    const limits = await fetchZaiLimits({}, deps({ fetchQuota: async () => ({ limits: [] }) }))

    expect(limits.plan).toBeUndefined()
    expect(limits.message).toBe('Z.ai reported no limits for this key.')
  })

  test('a key profile is pointed at the login instead', async () => {
    const limits = await fetchZaiLimits({ apiKey: 'zai-static' }, deps())

    expect(limits).toEqual({ rows: [], message: 'Log in with Z.ai in /provider to see the Coding Plan quota.' })
  })

  test('no session says how to log in', async () => {
    const limits = await fetchZaiLimits(
      {},
      deps({ refresh: async () => ({ refreshed: false }), readCredentials: async () => undefined }),
    )

    expect(limits.message).toBe('Not logged in to Z.ai: run /provider → Z.AI → Log in with Z.ai.')
  })

  test('an expired login says so without asking for the quota', async () => {
    let asked = false
    const limits = await fetchZaiLimits(
      {},
      deps({
        refresh: async () => {
          throw new ZaiSessionExpiredError()
        },
        fetchQuota: async () => {
          asked = true
          return { limits: [] }
        },
      }),
    )

    expect(limits.message).toContain('The Z.ai login has expired')
    expect(asked).toBe(false)
  })

  test('a mint that fails otherwise falls back to the stored token', async () => {
    const tokens: string[] = []
    await fetchZaiLimits(
      {},
      deps({
        refresh: async () => {
          throw new Error('network down')
        },
        readCredentials: async () => ({ ...SESSION, accessToken: 'stored' }),
        fetchQuota: async token => {
          tokens.push(token)
          return { limits: [] }
        },
      }),
    )

    expect(tokens).toEqual(['stored'])
  })
})
