import { describe, expect, test } from 'bun:test'

import {
  antigravityRedirectUri,
  asTrimmedString,
  DEFAULT_ANTIGRAVITY_OAUTH_CALLBACK_PORT,
  getAntigravityOAuthClient,
  getAntigravityOAuthCallbackPort,
  goFormBody,
  googleTokenErrorMessage,
} from 'src/providers/oauth/antigravityOAuthShared.js'

describe('getAntigravityOAuthCallbackPort', () => {
  test('unset → the agy loopback port', () => {
    expect(getAntigravityOAuthCallbackPort({})).toBe(DEFAULT_ANTIGRAVITY_OAUTH_CALLBACK_PORT)
    expect(DEFAULT_ANTIGRAVITY_OAUTH_CALLBACK_PORT).toBe(51121)
  })

  test('a valid port is used, 0 included (an OS-assigned port)', () => {
    expect(getAntigravityOAuthCallbackPort({ ANTIGRAVITY_OAUTH_CALLBACK_PORT: '8085' })).toBe(8085)
    expect(getAntigravityOAuthCallbackPort({ ANTIGRAVITY_OAUTH_CALLBACK_PORT: ' 8085 ' })).toBe(8085)
    expect(getAntigravityOAuthCallbackPort({ ANTIGRAVITY_OAUTH_CALLBACK_PORT: '0' })).toBe(0)
    expect(getAntigravityOAuthCallbackPort({ ANTIGRAVITY_OAUTH_CALLBACK_PORT: '65535' })).toBe(65535)
  })

  test.each(['', '   ', 'abc', '-1', '65536', '80.5', 'NaN'])('%p falls back to the default', value => {
    expect(getAntigravityOAuthCallbackPort({ ANTIGRAVITY_OAUTH_CALLBACK_PORT: value })).toBe(
      DEFAULT_ANTIGRAVITY_OAUTH_CALLBACK_PORT,
    )
  })
})

test('antigravityRedirectUri is a localhost loopback on /oauth-callback', () => {
  expect(antigravityRedirectUri(51121)).toBe('http://localhost:51121/oauth-callback')
})

test('goFormBody writes the keys sorted, as Go url.Values.Encode does', () => {
  expect(goFormBody({ zeta: '1', alpha: 'a b', mid: 'x&y' })).toBe('alpha=a+b&mid=x%26y&zeta=1')
})

test('asTrimmedString keeps a non-empty trimmed string only', () => {
  expect(asTrimmedString('  a ')).toBe('a')
  expect(asTrimmedString('   ')).toBeUndefined()
  expect(asTrimmedString(5)).toBeUndefined()
})

describe('getAntigravityOAuthClient', () => {
  const MISSING =
    "Antigravity sign-in needs the Antigravity app's OAuth client: set ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET."

  test('both variables, trimmed', () => {
    expect(getAntigravityOAuthClient({ ANTIGRAVITY_OAUTH_CLIENT_ID: ' id ', ANTIGRAVITY_OAUTH_CLIENT_SECRET: 'secret' })).toEqual({
      clientId: 'id',
      clientSecret: 'secret',
    })
  })

  test.each([
    {},
    { ANTIGRAVITY_OAUTH_CLIENT_ID: 'id' },
    { ANTIGRAVITY_OAUTH_CLIENT_SECRET: 'secret' },
    { ANTIGRAVITY_OAUTH_CLIENT_ID: '  ', ANTIGRAVITY_OAUTH_CLIENT_SECRET: 'secret' },
  ])('either one missing names both: %p', env => {
    expect(() => getAntigravityOAuthClient(env)).toThrow(MISSING)
  })
})

describe('googleTokenErrorMessage', () => {
  test('a JSON error with a description', () => {
    expect(
      googleTokenErrorMessage('token refresh', 400, '{"error":"invalid_grant","error_description":"Token has been expired or revoked."}'),
    ).toBe('Antigravity token refresh failed (invalid_grant): Token has been expired or revoked.')
  })

  test('a JSON error without a description', () => {
    expect(googleTokenErrorMessage('sign-in', 400, '{"error":"invalid_client"}')).toBe(
      'Antigravity sign-in failed (invalid_client)',
    )
  })

  test('JSON without an error code falls back to the body text', () => {
    expect(googleTokenErrorMessage('sign-in', 500, '{"message":"x"}')).toBe(
      'Antigravity sign-in failed with status 500: {"message":"x"}',
    )
  })

  test('a text body', () => {
    expect(googleTokenErrorMessage('sign-in', 502, ' Bad Gateway \n')).toBe(
      'Antigravity sign-in failed with status 502: Bad Gateway',
    )
  })

  test('an empty body', () => {
    expect(googleTokenErrorMessage('token refresh', 503, '  ')).toBe('Antigravity token refresh failed with status 503.')
  })
})
