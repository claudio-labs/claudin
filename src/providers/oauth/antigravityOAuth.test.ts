import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:net'

import {
  AntigravityOAuthService,
  buildAntigravityAuthorizeUrl,
  fetchGoogleAccountEmail,
} from 'src/providers/oauth/antigravityOAuth.js'
import {
  ANTIGRAVITY_OAUTH_SCOPES,
  ANTIGRAVITY_OAUTH_TOKEN_URL,
  ANTIGRAVITY_USERINFO_URL,
} from 'src/providers/oauth/antigravityOAuthShared.js'
import type { AntigravityHttpRequest } from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'

const originalPort = process.env.ANTIGRAVITY_OAUTH_CALLBACK_PORT
const originalClientId = process.env.ANTIGRAVITY_OAUTH_CLIENT_ID
const originalClientSecret = process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET
const CANCELLED = 'Antigravity sign-in was cancelled.'
// The client is the service's argument (ProviderManager resolves it from the
// profile, then the env); these stand in for the app's.
const CLIENT_ID = 'test-client.apps.googleusercontent.com'
const CLIENT_SECRET = 'test-client-secret'
const CLIENT = { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET }

beforeEach(() => {
  process.env.ANTIGRAVITY_OAUTH_CALLBACK_PORT = '0'
  // A different pair in the env: the service must not read it.
  process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = 'env-client.apps.googleusercontent.com'
  process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = 'env-secret'
})

afterEach(() => {
  for (const [name, value] of [
    ['ANTIGRAVITY_OAUTH_CALLBACK_PORT', originalPort],
    ['ANTIGRAVITY_OAUTH_CLIENT_ID', originalClientId],
    ['ANTIGRAVITY_OAUTH_CLIENT_SECRET', originalClientSecret],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

type FakeGoogle = {
  requests: AntigravityHttpRequest[]
  fetch: (req: AntigravityHttpRequest) => Promise<Response>
}

function fakeGoogle(options: {
  token?: (req: AntigravityHttpRequest) => Promise<Response>
  userinfo?: (req: AntigravityHttpRequest) => Promise<Response>
} = {}): FakeGoogle {
  const requests: AntigravityHttpRequest[] = []
  return {
    requests,
    fetch: async req => {
      requests.push(req)
      if (req.url === ANTIGRAVITY_OAUTH_TOKEN_URL) {
        return (options.token ?? (async () => json({ access_token: 'at', refresh_token: 'rt', expires_in: 3599 })))(req)
      }
      if (req.url === ANTIGRAVITY_USERINFO_URL) {
        return (options.userinfo ?? (async () => json({ email: 'user@example.com' })))(req)
      }
      return new Response('unexpected', { status: 404 })
    },
  }
}

/**
 * The browser: reads the authorize URL `openUrl` gets, and comes back to its
 * redirect URI with a code and that state, as Google would.
 */
function browser(code = 'auth-code') {
  const seen: { authUrl?: URL; page?: Promise<{ status: number; body: string }> } = {}
  const openUrl = async (url: string) => {
    const authUrl = new URL(url)
    seen.authUrl = authUrl
    const redirect = new URL(authUrl.searchParams.get('redirect_uri')!)
    const callback = `http://127.0.0.1:${redirect.port}${redirect.pathname}?code=${code}&state=${authUrl.searchParams.get('state')}`
    seen.page = fetch(callback).then(async res => ({ status: res.status, body: await res.text() }))
  }
  return { seen, openUrl }
}

function s256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

describe('buildAntigravityAuthorizeUrl', () => {
  test("Google's authorize endpoint, the params sorted by key", () => {
    const url = new URL(buildAntigravityAuthorizeUrl({ clientId: CLIENT_ID, port: 51121, codeChallenge: 'chal', state: 'st' }))
    expect(`${url.origin}${url.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect([...url.searchParams.keys()]).toEqual([
      'access_type',
      'client_id',
      'code_challenge',
      'code_challenge_method',
      'prompt',
      'redirect_uri',
      'response_type',
      'scope',
      'state',
    ])
    expect(Object.fromEntries(url.searchParams)).toEqual({
      access_type: 'offline',
      client_id: CLIENT_ID,
      code_challenge: 'chal',
      code_challenge_method: 'S256',
      prompt: 'consent',
      redirect_uri: 'http://localhost:51121/oauth-callback',
      response_type: 'code',
      scope: ANTIGRAVITY_OAUTH_SCOPES.join(' '),
      state: 'st',
    })
  })
})

describe('fetchGoogleAccountEmail', () => {
  test('GETs userinfo with the token and Go’s User-Agent', async () => {
    const google = fakeGoogle({ userinfo: async () => json({ email: ' user@example.com ' }) })
    expect(await fetchGoogleAccountEmail('tok', google.fetch)).toBe('user@example.com')
    expect(google.requests[0]).toMatchObject({
      method: 'GET',
      url: ANTIGRAVITY_USERINFO_URL,
      userAgent: 'Go-http-client/1.1',
      authorization: 'Bearer tok',
    })
    expect(google.requests[0]!.body).toBeUndefined()
  })

  test.each([
    ['an error status', async () => json({ email: 'x@example.com' }, 401)],
    ['a body that is not JSON', async () => new Response('<html>', { status: 200 })],
    ['no e-mail', async () => json({ name: 'x' })],
    ['a network failure', async () => Promise.reject(new Error('ECONNRESET'))],
  ])('undefined on %s', async (_label, userinfo) => {
    expect(await fetchGoogleAccountEmail('tok', fakeGoogle({ userinfo }).fetch)).toBeUndefined()
  })
})

describe('AntigravityOAuthService', () => {
  test('signs in: code exchanged with PKCE, e-mail read, the browser told it is done', async () => {
    const google = fakeGoogle()
    const { seen, openUrl } = browser()
    const before = Date.now()
    const login = await new AntigravityOAuthService({ fetch: google.fetch }).startOAuthFlow(openUrl, CLIENT)

    expect(login).toMatchObject({ accessToken: 'at', refreshToken: 'rt', email: 'user@example.com' })
    expect(login.expiresAt!).toBeGreaterThanOrEqual(before + 3_599_000)
    expect(seen.authUrl!.searchParams.get('client_id')).toBe(CLIENT_ID)

    const [tokenReq, userinfoReq] = google.requests
    expect(tokenReq).toMatchObject({
      method: 'POST',
      url: ANTIGRAVITY_OAUTH_TOKEN_URL,
      userAgent: 'Go-http-client/1.1',
      contentType: 'application/x-www-form-urlencoded',
    })
    const form = new URLSearchParams(tokenReq!.body)
    expect([...form.keys()]).toEqual(['client_id', 'client_secret', 'code', 'code_verifier', 'grant_type', 'redirect_uri'])
    expect(form.get('client_id')).toBe(CLIENT_ID)
    expect(form.get('client_secret')).toBe(CLIENT_SECRET)
    expect(form.get('code')).toBe('auth-code')
    expect(form.get('grant_type')).toBe('authorization_code')
    expect(form.get('redirect_uri')).toBe(seen.authUrl!.searchParams.get('redirect_uri'))
    expect(s256(form.get('code_verifier')!)).toBe(seen.authUrl!.searchParams.get('code_challenge')!)
    expect(userinfoReq).toMatchObject({ url: ANTIGRAVITY_USERINFO_URL, authorization: 'Bearer at' })

    const page = await seen.page!
    expect(page.status).toBe(200)
    expect(page.body).toContain('Antigravity sign-in complete')
  })

  test('no e-mail from userinfo → the login without one', async () => {
    const google = fakeGoogle({ userinfo: async () => new Response('', { status: 500 }) })
    const { seen, openUrl } = browser()
    const login = await new AntigravityOAuthService({ fetch: google.fetch }).startOAuthFlow(openUrl, CLIENT)
    expect(login.accessToken).toBe('at')
    expect('email' in login).toBe(false)
    expect((await seen.page!).status).toBe(200)
  })

  test('a token answer with no refresh token is an error, on the page too', async () => {
    const google = fakeGoogle({ token: async () => json({ access_token: 'at', expires_in: 3600 }) })
    const { seen, openUrl } = browser()
    await expect(new AntigravityOAuthService({ fetch: google.fetch }).startOAuthFlow(openUrl, CLIENT)).rejects.toThrow(
      'Antigravity sign-in returned no refresh token.',
    )
    const page = await seen.page!
    expect(page.status).toBe(400)
    expect(page.body).toContain('Antigravity sign-in failed')
    expect(page.body).toContain('returned no refresh token')
  })

  test('a token-exchange error is thrown and shown, HTML-escaped, on the error page', async () => {
    const google = fakeGoogle({
      token: async () => json({ error: 'invalid_grant', error_description: 'Bad <code> & "state"' }, 400),
    })
    const { seen, openUrl } = browser()
    await expect(new AntigravityOAuthService({ fetch: google.fetch }).startOAuthFlow(openUrl, CLIENT)).rejects.toThrow(
      'Antigravity sign-in failed (invalid_grant): Bad <code> & "state"',
    )
    const page = await seen.page!
    expect(page.status).toBe(400)
    expect(page.body).toContain('Bad &#60;code&#62; &#38; &#34;state&#34;')
    expect(page.body).not.toContain('<code>')
  })

  test('cleanup() while waiting for the browser cancels the flow', async () => {
    const service = new AntigravityOAuthService({ fetch: fakeGoogle().fetch })
    await expect(
      service.startOAuthFlow(async () => {
        service.cleanup()
      }, CLIENT),
    ).rejects.toThrow(CANCELLED)
  })

  test('cleanup() during the token exchange aborts it and tells the browser', async () => {
    let service!: AntigravityOAuthService
    let exchangeSignal: AbortSignal | undefined
    const google = fakeGoogle({
      token: req =>
        new Promise((_resolve, reject) => {
          exchangeSignal = req.signal
          req.signal!.addEventListener('abort', () => reject(req.signal!.reason))
          service.cleanup()
        }),
    })
    service = new AntigravityOAuthService({ fetch: google.fetch })
    const { seen, openUrl } = browser()
    await expect(service.startOAuthFlow(openUrl, CLIENT)).rejects.toThrow(CANCELLED)
    expect(exchangeSignal?.aborted).toBe(true)
    const page = await seen.page!
    expect(page.status).toBe(200)
    expect(page.body).toContain('Antigravity sign-in cancelled')
  })

  test('a callback port in use gets a message naming it', async () => {
    const blocker: Server = createServer()
    await new Promise<void>(resolve => blocker.listen(0, '127.0.0.1', resolve))
    const port = (blocker.address() as { port: number }).port
    process.env.ANTIGRAVITY_OAUTH_CALLBACK_PORT = String(port)
    try {
      let opened = false
      await expect(
        new AntigravityOAuthService({ fetch: fakeGoogle().fetch }).startOAuthFlow(async () => {
          opened = true
        }, CLIENT),
      ).rejects.toThrow(
        `Antigravity sign-in needs localhost:${port} for its callback. Close the app using that port (an Antigravity login in progress, for one) and try again.`,
      )
      expect(opened).toBe(false)
    } finally {
      await new Promise(resolve => blocker.close(resolve))
    }
  })

  test('cleanup() with nothing in flight is harmless', () => {
    const service = new AntigravityOAuthService()
    expect(() => service.cleanup()).not.toThrow()
  })

  test('a blank client fails the sign-in before the browser opens', async () => {
    for (const client of [
      { clientId: '', clientSecret: CLIENT_SECRET },
      { clientId: CLIENT_ID, clientSecret: '  ' },
    ]) {
      const google = fakeGoogle()
      const service = new AntigravityOAuthService({ fetch: google.fetch })
      let opened = false
      await expect(
        service.startOAuthFlow(async () => {
          opened = true
          // Reached only if the guard is gone: end the flow rather than wait on a callback.
          service.cleanup()
        }, client),
      ).rejects.toThrow('Antigravity has no OAuth client')
      expect(opened).toBe(false)
      expect(google.requests).toHaveLength(0)
    }
  })
})
