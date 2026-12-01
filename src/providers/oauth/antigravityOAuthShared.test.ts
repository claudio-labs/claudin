import { describe, expect, test } from 'bun:test'

import {
  antigravityClientFromEnv,
  antigravityClientFromExtras,
  antigravityOAuthClientSource,
  antigravityRedirectUri,
  asTrimmedString,
  DEFAULT_ANTIGRAVITY_OAUTH_CALLBACK_PORT,
  getAntigravityOAuthCallbackPort,
  goFormBody,
  googleTokenErrorMessage,
  isAntigravityOAuthClientId,
  resolveAntigravityOAuthClient,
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

// The client lives in the Antigravity profile's extras (config.json); the env
// pair is only the fallback for a profile that has none.
describe('the OAuth client: the profile first, the env pair as the fallback', () => {
  const PROFILE = { oauthClientId: ' p-id.apps.googleusercontent.com ', oauthClientSecret: ' p-secret ' }
  const ENV = { ANTIGRAVITY_OAUTH_CLIENT_ID: ' e-id ', ANTIGRAVITY_OAUTH_CLIENT_SECRET: 'e-secret' }
  const HALF_SET = [
    {},
    { ANTIGRAVITY_OAUTH_CLIENT_ID: 'id' },
    { ANTIGRAVITY_OAUTH_CLIENT_SECRET: 'secret' },
    { ANTIGRAVITY_OAUTH_CLIENT_ID: '  ', ANTIGRAVITY_OAUTH_CLIENT_SECRET: 'secret' },
  ]
  const NO_CLIENT =
    'Antigravity has no OAuth client: sign in again from /provider → Google → Sign in with Google (Antigravity) and enter it, or set ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET.'

  test('from the extras: both keys, trimmed; one alone, blank or none is no client', () => {
    expect(antigravityClientFromExtras(PROFILE)).toEqual({ clientId: 'p-id.apps.googleusercontent.com', clientSecret: 'p-secret' })
    expect(antigravityClientFromExtras({ oauthClientId: 'id' })).toBeUndefined()
    expect(antigravityClientFromExtras({ oauthClientSecret: 'secret' })).toBeUndefined()
    expect(antigravityClientFromExtras({ oauthClientId: ' ', oauthClientSecret: 'secret' })).toBeUndefined()
    expect(antigravityClientFromExtras(undefined)).toBeUndefined()
  })

  test('from the env: both variables, trimmed; a half-set pair counts as unset', () => {
    expect(antigravityClientFromEnv(ENV)).toEqual({ clientId: 'e-id', clientSecret: 'e-secret' })
    for (const env of HALF_SET) expect(antigravityClientFromEnv(env)).toBeUndefined()
  })

  test("resolve: the profile's pair wins over the env pair, which covers a profile without one", () => {
    expect(resolveAntigravityOAuthClient({ extras: PROFILE, env: ENV })).toEqual({
      clientId: 'p-id.apps.googleusercontent.com',
      clientSecret: 'p-secret',
    })
    expect(resolveAntigravityOAuthClient({ extras: { oauthClientId: 'only-id' }, env: ENV })).toEqual({
      clientId: 'e-id',
      clientSecret: 'e-secret',
    })
    expect(resolveAntigravityOAuthClient({ extras: undefined, env: ENV }).clientId).toBe('e-id')
  })

  test('resolve: neither → an error naming both fixes', () => {
    for (const env of HALF_SET) {
      expect(() => resolveAntigravityOAuthClient({ extras: undefined, env })).toThrow(NO_CLIENT)
    }
  })

  test('the source the doctor reports, never the values', () => {
    expect(antigravityOAuthClientSource(PROFILE, ENV)).toBe('profile')
    expect(antigravityOAuthClientSource(undefined, ENV)).toBe('env')
    expect(antigravityOAuthClientSource({ oauthClientId: 'id' }, {})).toBeUndefined()
  })

  test('a client id is a Google installed-app id', () => {
    expect(isAntigravityOAuthClientId('1071006060591-abc.apps.googleusercontent.com')).toBe(true)
    expect(isAntigravityOAuthClientId(' 1071006060591-abc.apps.googleusercontent.com ')).toBe(true)
    for (const id of ['', 'abc', 'GOCSPX-secret', 'x.apps.googleusercontent.com.evil', '.apps.googleusercontent.com']) {
      expect(isAntigravityOAuthClientId(id)).toBe(false)
    }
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
