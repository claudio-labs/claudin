import { afterEach, describe, expect, test } from 'bun:test'

import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import { createMemorySecureStorage } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import type { AntigravityCredentialBlob } from 'src/providers/oauth/antigravityCredentials.js'
import type { QuotaBucket } from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import quotaSummaryFixture from 'src/providers/shims/gemini/antigravity/__fixtures__/quota-summary.json'
import {
  buildAntigravityLimitRows,
  fetchAntigravityLimits,
  type AntigravityLimitsDeps,
} from 'src/providers/usage/antigravityLimits.js'
import { getLimitsFetcher } from 'src/providers/usage/providerLimits.js'

const originalSimple = process.env.CLAUDIN_SIMPLE
afterEach(() => {
  _setSecureStorageForTesting(null)
  if (originalSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = originalSimple
})

/** The fixture as retrieveUserQuotaSummary hands it on (codeAssist.test.ts pins that step). */
const FIXTURE_BUCKETS: QuotaBucket[] = quotaSummaryFixture.groups.flatMap(group =>
  group.buckets.map(bucket => ({
    group: group.displayName,
    window: bucket.window,
    remainingFraction: bucket.remainingFraction,
    resetTime: bucket.resetTime,
  })),
)

describe('buildAntigravityLimitRows', () => {
  test('the captured quota: one window row per bucket, as used percent', () => {
    expect(buildAntigravityLimitRows(FIXTURE_BUCKETS)).toEqual([
      { kind: 'window', label: 'Gemini Models · weekly', usedPercent: 10, resetsAt: '2026-12-07T00:23:51Z' },
      { kind: 'window', label: 'Claude and GPT models · weekly', usedPercent: 12, resetsAt: '2026-12-07T01:40:09Z' },
      { kind: 'window', label: 'Claude and GPT models · 5h', usedPercent: 12, resetsAt: '2026-11-30T06:40:09Z' },
    ])
  })

  test('a bucket without a fraction is skipped; the fraction is clamped; unknown windows keep their name', () => {
    expect(
      buildAntigravityLimitRows([
        { group: 'G', window: 'weekly' },
        { group: 'G', window: 'daily', remainingFraction: 1.4 },
        { group: 'G', window: 'monthly', remainingFraction: -0.2 },
        { group: 'G', remainingFraction: 0.5 },
      ]),
    ).toEqual([
      { kind: 'window', label: 'G · daily', usedPercent: 0 },
      { kind: 'window', label: 'G · monthly', usedPercent: 100 },
      { kind: 'window', label: 'G · limit', usedPercent: 50 },
    ])
  })
})

describe('fetchAntigravityLimits', () => {
  function deps(credentials: AntigravityCredentialBlob | undefined) {
    const asked: string[] = []
    let loads = 0
    const d: AntigravityLimitsDeps = {
      readCredentials: async () => credentials,
      loadProject: async () => {
        loads++
        return 'loaded-project'
      },
      retrieveQuota: async project => {
        asked.push(project)
        return FIXTURE_BUCKETS
      },
    }
    return { d, asked, loads: () => loads }
  }

  test('not signed in → the explanation, nothing asked', async () => {
    const fake = deps(undefined)
    expect(await fetchAntigravityLimits({ profileId: 'p1' }, fake.d)).toEqual({
      rows: [],
      message: 'Not signed in to Antigravity: run /provider to sign in with Google.',
    })
    expect(fake.asked).toEqual([])
    expect(fake.loads()).toBe(0)
  })

  test('the stored project is asked, the tier name is the plan', async () => {
    const fake = deps({ profileId: 'p1', accessToken: 'a', project: 'aicode-consumers', tierName: 'Antigravity Starter Quota' })
    const limits = await fetchAntigravityLimits({ profileId: 'p1' }, fake.d)
    expect(fake.asked).toEqual(['aicode-consumers'])
    expect(fake.loads()).toBe(0)
    expect(limits.plan).toBe('Antigravity Starter Quota')
    expect(limits.rows).toHaveLength(3)
    expect(limits.message).toBe('Antigravity reported no limits for this account.')
  })

  test('no stored project → loaded first', async () => {
    const fake = deps({ profileId: 'p1', accessToken: 'a' })
    const limits = await fetchAntigravityLimits({ profileId: 'p1' }, fake.d)
    expect(fake.loads()).toBe(1)
    expect(fake.asked).toEqual(['loaded-project'])
    expect(limits.plan).toBeUndefined()
  })
})

test('/usage on an Antigravity profile reads the stored login (none here)', async () => {
  delete process.env.CLAUDIN_SIMPLE
  _setSecureStorageForTesting(createMemorySecureStorage())
  const baseUrl = 'https://daily-cloudcode-pa.googleapis.com/v1internal'
  const fetcher = getLimitsFetcher('gemini', baseUrl)!
  expect(await fetcher({ transport: 'gemini', baseUrl, model: 'gemini-4-hydrogen', name: 'Antigravity' })).toEqual({
    rows: [],
    message: 'Not signed in to Antigravity: run /provider to sign in with Google.',
  })
})
