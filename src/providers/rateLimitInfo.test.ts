import { describe, expect, test } from 'bun:test'

import {
  extractRateLimitInfo,
  getRateLimitResetDelayMs,
  getRetryAfterMs,
  isLongRateLimit,
  isQuotaExhaustedError,
  parseOpenAIDuration,
  parseRetryAfterValue,
  RATE_LIMIT_RESET_CAP_MS,
  RATE_LIMIT_STOP_THRESHOLD_MS,
} from 'src/providers/rateLimitInfo.js'

const NOW = 1_700_000_000_000

type ErrorShape = {
  status?: number
  message?: string
  headers?: Record<string, string>
  body?: unknown
}

/**
 * The shape the SDK hands us: a Fetch `Headers` instance, a status and a
 * message that embeds the raw response body on the OpenAI-compatible path.
 */
function makeError({ status = 429, message = '', headers = {}, body }: ErrorShape) {
  return {
    status,
    message,
    headers: new Headers(headers),
    ...(body === undefined ? {} : { error: body }),
  }
}

describe('extractRateLimitInfo — reader table', () => {
  test('reads the Anthropic unified reset header', () => {
    const info = extractRateLimitInfo(
      makeError({
        headers: {
          'anthropic-ratelimit-unified-reset': String(NOW / 1000 + 7200),
        },
      }),
      NOW,
    )
    expect(info).toMatchObject({ kind: 'window', source: 'anthropic-unified' })
    expect(info?.resetsAtMs).toBe(NOW + 7_200_000)
  })

  test('reads the OpenAI reset headers and takes the earlier of the two', () => {
    // OpenAI reports both buckets on every 429, so the larger value is usually
    // the one that did NOT trip. Taking it would end a turn over a ten-second
    // throttle that a single retry clears.
    const info = extractRateLimitInfo(
      makeError({
        headers: {
          'x-ratelimit-reset-requests': '10s',
          'x-ratelimit-reset-tokens': '1m0s',
        },
      }),
      NOW,
    )
    expect(info).toMatchObject({ kind: 'window', source: 'openai-reset' })
    expect(info?.resetsAtMs).toBe(NOW + 10_000)
  })

  test('prefers the bucket the remaining counters say is spent', () => {
    const info = extractRateLimitInfo(
      makeError({
        headers: {
          'x-ratelimit-reset-requests': '10s',
          'x-ratelimit-remaining-requests': '4900',
          'x-ratelimit-reset-tokens': '1m0s',
          'x-ratelimit-remaining-tokens': '0',
        },
      }),
      NOW,
    )
    expect(info?.resetsAtMs).toBe(NOW + 60_000)
  })

  test('falls back to the one bucket that reported a reset', () => {
    const info = extractRateLimitInfo(
      makeError({ headers: { 'x-ratelimit-reset-tokens': '90s' } }),
      NOW,
    )
    expect(info?.resetsAtMs).toBe(NOW + 90_000)
  })

  test("reads Google's RetryInfo out of the response body", () => {
    const info = extractRateLimitInfo(
      makeError({
        message:
          'OpenAI API error 429: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED",' +
          '"details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"42s"}]}}',
      }),
      NOW,
    )
    expect(info).toMatchObject({ kind: 'window', source: 'gemini-retry-info' })
    expect(info?.resetsAtMs).toBe(NOW + 42_000)
  })

  test('reads RetryInfo from a parsed body the SDK kept', () => {
    const info = extractRateLimitInfo(
      makeError({
        message: 'rate limited',
        body: {
          error: {
            status: 'RESOURCE_EXHAUSTED',
            details: [{ retryDelay: '1.5s' }],
          },
        },
      }),
      NOW,
    )
    expect(info?.source).toBe('gemini-retry-info')
    expect(info?.resetsAtMs).toBe(NOW + 1_500)
  })

  test('falls back to Retry-After when no specific header is present', () => {
    const info = extractRateLimitInfo(
      makeError({ headers: { 'retry-after': '30' } }),
      NOW,
    )
    expect(info).toMatchObject({ kind: 'window', source: 'retry-after' })
    expect(info?.resetsAtMs).toBe(NOW + 30_000)
  })

  test('a specific window header wins over a short Retry-After', () => {
    // The trap this ordering exists for: a multi-hour window limit that also
    // carries a two-second Retry-After. Honoring the generic header would
    // report a reset seconds away for a limit that clears in hours.
    const info = extractRateLimitInfo(
      makeError({
        headers: {
          'anthropic-ratelimit-unified-reset': String(NOW / 1000 + 14_400),
          'retry-after': '2',
        },
      }),
      NOW,
    )
    expect(info?.source).toBe('anthropic-unified')
    expect(info?.resetsAtMs).toBe(NOW + 14_400_000)
  })

  test('a header is read regardless of which provider sent it', () => {
    // No provider tag is consulted: a proxy in front of Bedrock that forwards
    // the header gets its reset honored rather than discarded.
    const info = extractRateLimitInfo(
      makeError({ headers: { 'x-ratelimit-reset-requests': '5s' } }),
      NOW,
    )
    expect(info?.resetsAtMs).toBe(NOW + 5_000)
  })

  test('reports a distant reset truthfully and caps only the wait', () => {
    // A weekly window is days out. Clamping the reported instant made the
    // message assert "resets in 6h" for a limit that clears on Thursday.
    const weekOut = 7 * 24 * 3_600_000
    const error = makeError({
      headers: {
        'anthropic-ratelimit-unified-reset': String(NOW / 1000 + weekOut / 1000),
      },
    })
    expect(extractRateLimitInfo(error, NOW)?.resetsAtMs).toBe(NOW + weekOut)
    expect(getRateLimitResetDelayMs(error as never, NOW)).toBe(
      RATE_LIMIT_RESET_CAP_MS,
    )
  })
})

describe("extractRateLimitInfo — the Codex plan's usage-limit 429", () => {
  const usageLimit = (fields: Record<string, unknown>) => ({
    error: { type: 'usage_limit_reached', message: 'The usage limit has been reached', ...fields },
  })

  test("the body's resets_at wins over a short retry-after, with the window it names", () => {
    const info = extractRateLimitInfo(
      makeError({
        body: usageLimit({ resets_at: NOW / 1000 + 3 * 3600, limit_window_minutes: 10080 }),
        headers: { 'retry-after': '5' },
      }),
      NOW,
    )
    expect(info).toMatchObject({ kind: 'window', source: 'codex-usage-limit', limitName: 'weekly limit' })
    expect(info?.resetsAtMs).toBe(NOW + 3 * 3_600_000)
  })

  test('resets_in_seconds when there is no resets_at', () => {
    const info = extractRateLimitInfo(makeError({ body: usageLimit({ resets_in_seconds: 600 }) }), NOW)
    expect(info?.resetsAtMs).toBe(NOW + 600_000)
    expect(info?.limitName).toBe('usage limit')
  })

  test('without either, the spent x-codex-* window supplies the reset and the name', () => {
    const info = extractRateLimitInfo(
      makeError({
        body: usageLimit({}),
        headers: {
          'x-codex-primary-used-percent': '40',
          'x-codex-primary-window-minutes': '300',
          'x-codex-secondary-used-percent': '100',
          'x-codex-secondary-window-minutes': '10080',
          'x-codex-secondary-reset-at': String(NOW / 1000 + 86_400),
        },
      }),
      NOW,
    )
    expect(info).toMatchObject({ kind: 'window', source: 'codex-usage-limit', limitName: 'weekly limit' })
    expect(info?.resetsAtMs).toBe(NOW + 86_400_000)
  })

  test('the body unwrapped one level, as the SDK keeps it', () => {
    const info = extractRateLimitInfo(
      makeError({ body: { type: 'usage_limit_reached', resets_in_seconds: 60 } }),
      NOW,
    )
    expect(info?.source).toBe('codex-usage-limit')
  })

  test('no reset anywhere is a burst that still names the limit', () => {
    const info = extractRateLimitInfo(makeError({ body: usageLimit({}) }), NOW)
    expect(info).toMatchObject({ kind: 'burst', source: 'none', limitName: 'usage limit' })
  })

  test('any other 429 names no limit', () => {
    const info = extractRateLimitInfo(makeError({ body: { error: { type: 'rate_limit_error' } } }), NOW)
    expect(info?.limitName).toBeUndefined()
  })
})

describe('extractRateLimitInfo — classification', () => {
  test('returns null for anything that is not a 429', () => {
    expect(extractRateLimitInfo(makeError({ status: 500 }), NOW)).toBeNull()
    expect(extractRateLimitInfo(makeError({ status: 401 }), NOW)).toBeNull()
    expect(extractRateLimitInfo({}, NOW)).toBeNull()
  })

  test('a 429 with no reset signal at all is a burst', () => {
    const info = extractRateLimitInfo(makeError({ message: 'slow down' }), NOW)
    expect(info).toMatchObject({ kind: 'burst', source: 'none' })
    expect(info?.resetsAtMs).toBeUndefined()
  })

  test('billing exhaustion is its own kind and never carries a reset', () => {
    const info = extractRateLimitInfo(
      makeError({
        message: 'You exceeded your current quota, please check your plan',
        headers: { 'retry-after': '30' },
      }),
      NOW,
    )
    expect(info).toMatchObject({ kind: 'exhausted', source: 'none' })
    expect(info?.resetsAtMs).toBeUndefined()
  })

  test('a reset already in the past is not treated as a window', () => {
    const info = extractRateLimitInfo(
      makeError({
        headers: {
          'anthropic-ratelimit-unified-reset': String(NOW / 1000 - 10),
        },
      }),
      NOW,
    )
    expect(info?.kind).toBe('burst')
  })

  test('strips the shim category marker and the status prefix from the detail', () => {
    const info = extractRateLimitInfo(
      makeError({
        message:
          '429 OpenAI API error 429: too many requests [openai_category=rate_limited]',
      }),
      NOW,
    )
    expect(info?.detail).toBe('OpenAI API error 429: too many requests')
  })

  test('pulls the inner message out of a JSON envelope', () => {
    const info = extractRateLimitInfo(
      makeError({ message: '429 {"type":"error","message":"quota per minute"}' }),
      NOW,
    )
    expect(info?.detail).toBe('quota per minute')
  })
})

describe('isQuotaExhaustedError', () => {
  test('matches the two provider wordings', () => {
    expect(
      isQuotaExhaustedError(makeError({ message: 'Rate limit reached, limit: 0' })),
    ).toBe(true)
    expect(
      isQuotaExhaustedError(
        makeError({ message: 'You exceeded your current quota' }),
      ),
    ).toBe(true)
  })

  test('does not match an ordinary 429 or a non-429', () => {
    expect(isQuotaExhaustedError(makeError({ message: 'too many requests' }))).toBe(
      false,
    )
    expect(
      isQuotaExhaustedError(makeError({ status: 500, message: 'limit: 0' })),
    ).toBe(false)
  })
})

// Google words every quota 429 like OpenAI's insufficient_quota ("You exceeded
// your current quota"), per-minute throttles included; its body says which
// quota tripped. Fixtures: gemini-cli googleQuotaErrors.test.ts:368-394.
describe("isQuotaExhaustedError — Google's quota bodies", () => {
  const QUOTA_WORDING =
    'You exceeded your current quota, please check your plan and billing details. ' +
    'For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.'

  function googleError(message: string, details: unknown[] = []) {
    const body = { error: { code: 429, message, status: 'RESOURCE_EXHAUSTED', details } }
    // How the SDK words an APIError whose body has no top-level `message`.
    return makeError({ message: `429 ${JSON.stringify(body)}`, body })
  }

  const perMinute = googleError(
    `${QUOTA_WORDING}\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 2\nPlease retry in 56.185908122s.`,
    [
      {
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '2' }],
      },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '56s' },
    ],
  )

  test('a per-minute quota is a window to wait out, not spent billing', () => {
    expect(isQuotaExhaustedError(perMinute)).toBe(false)
    expect(extractRateLimitInfo(perMinute, NOW)).toMatchObject({
      kind: 'window',
      source: 'gemini-retry-info',
      resetsAtMs: NOW + 56_000,
    })
  })

  test('the same body on the OpenAI-compatible endpoint', () => {
    const compat = makeError({
      message: `OpenAI API error 429: ${JSON.stringify([{ error: { code: 429, message: `${QUOTA_WORDING} limit: 15`, status: 'RESOURCE_EXHAUSTED' } }])}`,
    })
    expect(isQuotaExhaustedError(compat)).toBe(false)
  })

  test('a per-day quota is spent', () => {
    expect(
      isQuotaExhaustedError(
        googleError(`${QUOTA_WORDING}\n* limit: 250\nPlease retry in 7h12m3s.`, [
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
          },
        ]),
      ),
    ).toBe(true)
  })

  test('a Daily quota is spent too, and a QuotaFailure alone marks a Google body', () => {
    const dailyViolation = {
      '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
      violations: [{ quotaId: 'InputTokensDailyPerProject' }],
    }
    expect(isQuotaExhaustedError(googleError(`${QUOTA_WORDING}\n* limit: 1000000`, [dailyViolation]))).toBe(true)
    const noStatus = { error: { code: 429, message: `${QUOTA_WORDING} limit: 5`, details: [dailyViolation] } }
    const perMinuteNoStatus = {
      error: {
        code: 429,
        message: `${QUOTA_WORDING} limit: 5`,
        details: [{ ...dailyViolation, violations: [{ quotaId: 'RequestsPerMinutePerProject' }] }],
      },
    }
    expect(isQuotaExhaustedError(makeError({ message: `429 ${JSON.stringify(noStatus)}`, body: noStatus }))).toBe(true)
    expect(
      isQuotaExhaustedError(makeError({ message: `429 ${JSON.stringify(perMinuteNoStatus)}`, body: perMinuteNoStatus })),
    ).toBe(false)
  })

  test('a zero quota is spent, a ten is not', () => {
    expect(isQuotaExhaustedError(googleError(`${QUOTA_WORDING}\n* limit: 0, model: gemini-2.5-pro`))).toBe(true)
    expect(isQuotaExhaustedError(googleError(`${QUOTA_WORDING}\n* limit: 10, model: gemini-2.5-pro`))).toBe(false)
  })

  test('a spending cap is spent', () => {
    expect(isQuotaExhaustedError(googleError('Your project has reached its monthly spending cap.'))).toBe(true)
  })

  test("OpenAI's insufficient_quota keeps its meaning", () => {
    expect(isQuotaExhaustedError(makeError({ message: `429 ${QUOTA_WORDING}` }))).toBe(true)
  })

  // withRetry sleeps getRetryAfterMs; without the body's delay a per-minute
  // quota got exponential backoff and spent attempts on the same 429.
  test("the retry sleeps Google's RetryInfo when no header says otherwise", () => {
    expect(getRetryAfterMs(perMinute, NOW)).toBe(56_000)
    expect(
      getRetryAfterMs({ ...perMinute, headers: new Headers({ 'retry-after': '3' }) }, NOW),
    ).toBe(3_000)
  })

  // A proxy (OpenRouter's shape) relays Google's body as an escaped string,
  // through the OpenAI-compatible shim's error.
  function proxiedGoogleError(googleBody: unknown) {
    const body = {
      error: {
        message: 'Provider returned error',
        code: 429,
        metadata: { raw: JSON.stringify(googleBody, null, 2), provider_name: 'Google AI Studio' },
      },
    }
    return makeError({
      message: `429 OpenAI API error 429: ${JSON.stringify(body)} [openai_category=rate_limited]`,
      body,
    })
  }

  test('a per-day quota relayed by a proxy is still spent', () => {
    const daily = {
      error: {
        code: 429,
        message: `${QUOTA_WORDING}\n* limit: 250\nPlease retry in 7h12m3s.`,
        status: 'RESOURCE_EXHAUSTED',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }],
          },
        ],
      },
    }
    expect(isQuotaExhaustedError(proxiedGoogleError(daily))).toBe(true)
  })

  test("a per-minute quota relayed by a proxy waits out its RetryInfo", () => {
    expect(extractRateLimitInfo(proxiedGoogleError(perMinute.error), NOW)).toMatchObject({
      kind: 'window',
      resetsAtMs: NOW + 56_000,
    })
  })

  // gemini-cli reads the delay from the message when the body has no details
  // (googleQuotaErrors.ts, "Please retry in").
  test("a body without details waits out the message's 'Please retry in'", () => {
    const bare = googleError(`${QUOTA_WORDING}\n* limit: 15\nPlease retry in 33.5s.`)
    expect(isQuotaExhaustedError(bare)).toBe(false)
    expect(extractRateLimitInfo(bare, NOW)).toMatchObject({ kind: 'window', resetsAtMs: NOW + 33_500 })
    expect(isLongRateLimit(googleError(`${QUOTA_WORDING}\n* limit: 15\nPlease retry in 900s.`), NOW)).toBe(true)
  })

  // withRetry sleeps getRetryAfterMs for every status: a 5xx keeps its backoff,
  // since nothing past the 429 checks stops a long one.
  test("a 5xx with a RetryInfo keeps the backoff", () => {
    const body = {
      error: {
        code: 503,
        message: 'The model is overloaded.',
        status: 'UNAVAILABLE',
        details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '3600s' }],
      },
    }
    expect(getRetryAfterMs(makeError({ status: 503, message: `503 ${JSON.stringify(body)}`, body }), NOW)).toBeNull()
  })
})

describe('getRateLimitResetDelayMs', () => {
  test('returns the delay when a reader found one', () => {
    expect(
      getRateLimitResetDelayMs(
        makeError({ headers: { 'x-ratelimit-reset-requests': '30s' } }) as never,
        NOW,
      ),
    ).toBe(30_000)
  })

  test('returns null when nothing reported a reset', () => {
    expect(getRateLimitResetDelayMs(makeError({}) as never, NOW)).toBeNull()
  })

  test('returns null for a non-rate-limit error', () => {
    expect(
      getRateLimitResetDelayMs(makeError({ status: 500 }) as never, NOW),
    ).toBeNull()
  })
})

describe('isLongRateLimit', () => {
  test('a reset past the threshold is long', () => {
    expect(
      isLongRateLimit(
        makeError({
          headers: { 'retry-after': String(RATE_LIMIT_STOP_THRESHOLD_MS / 1000 + 1) },
        }),
        NOW,
      ),
    ).toBe(true)
  })

  test('a reset at or under the threshold is not', () => {
    expect(
      isLongRateLimit(
        makeError({
          headers: { 'retry-after': String(RATE_LIMIT_STOP_THRESHOLD_MS / 1000) },
        }),
        NOW,
      ),
    ).toBe(false)
    expect(
      isLongRateLimit(makeError({ headers: { 'retry-after': '3' } }), NOW),
    ).toBe(false)
  })

  test('an unreported reset is not long — backoff is still the best guess', () => {
    expect(isLongRateLimit(makeError({ message: 'slow down' }), NOW)).toBe(false)
  })

  test('billing exhaustion is not long — there is nothing to wait for', () => {
    expect(
      isLongRateLimit(
        makeError({
          message: 'You exceeded your current quota',
          headers: { 'retry-after': '7200' },
        }),
        NOW,
      ),
    ).toBe(false)
  })

  test('a non-429 is never long', () => {
    expect(
      isLongRateLimit(
        makeError({ status: 503, headers: { 'retry-after': '7200' } }),
        NOW,
      ),
    ).toBe(false)
  })
})

describe('parseRetryAfterValue', () => {
  test('parses integer and decimal seconds', () => {
    expect(parseRetryAfterValue('5', NOW)).toBe(5000)
    expect(parseRetryAfterValue('0.5', NOW)).toBe(500)
    expect(parseRetryAfterValue('0', NOW)).toBe(0)
  })

  test('parses an HTTP-date as a delta and clamps a past one at zero', () => {
    expect(parseRetryAfterValue(new Date(NOW + 30_000).toUTCString(), NOW)).toBe(
      30_000,
    )
    expect(parseRetryAfterValue(new Date(NOW - 60_000).toUTCString(), NOW)).toBe(0)
  })

  test('returns null for empty and unparseable input', () => {
    expect(parseRetryAfterValue(null, NOW)).toBeNull()
    expect(parseRetryAfterValue(undefined, NOW)).toBeNull()
    expect(parseRetryAfterValue('   ', NOW)).toBeNull()
    expect(parseRetryAfterValue('not-a-number', NOW)).toBeNull()
  })

  test('clamps a date-shaped value in the past to zero', () => {
    // "-5" fails the digits-only regex and Date.parse reads it as the year 5
    // BC, so this is the branch that actually runs for malformed input.
    expect(parseRetryAfterValue('-5', NOW)).toBe(0)
  })

  test('rejects a digit run long enough to overflow to Infinity', () => {
    expect(parseRetryAfterValue('9'.repeat(400), NOW)).toBeNull()
  })

  test('caps at six hours', () => {
    expect(parseRetryAfterValue('999999', NOW)).toBe(RATE_LIMIT_RESET_CAP_MS)
  })
})

describe('getRetryAfterMs', () => {
  test('prefers the millisecond extension over the RFC header', () => {
    expect(
      getRetryAfterMs(
        makeError({ headers: { 'retry-after-ms': '1500', 'retry-after': '30' } }),
        NOW,
      ),
    ).toBe(1500)
  })

  test('falls back to retry-after when the ms extension is absent', () => {
    expect(getRetryAfterMs(makeError({ headers: { 'retry-after': '30' } }), NOW)).toBe(
      30_000,
    )
  })
})

describe('parseOpenAIDuration', () => {
  test('parses the Go duration forms', () => {
    expect(parseOpenAIDuration('1s')).toBe(1000)
    expect(parseOpenAIDuration('6m0s')).toBe(360_000)
    expect(parseOpenAIDuration('1h30m0s')).toBe(5_400_000)
    expect(parseOpenAIDuration('500ms')).toBe(500)
    expect(parseOpenAIDuration('2m')).toBe(120_000)
  })

  test('returns null for empty and unrecognized input', () => {
    expect(parseOpenAIDuration('')).toBeNull()
    expect(parseOpenAIDuration('invalid')).toBeNull()
  })
})
