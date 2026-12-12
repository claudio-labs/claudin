/**
 * A5 (opencode tools+MCP round, 2026-12-12): Google issues no refresh token
 * unless the authorization URL asks for `access_type=offline`, and the SDK does
 * not add it, so the quirk table adds it for accounts.google.com (before
 * 2026-12-12 the URL was opened as the SDK built it). The control opens every
 * other server's URL unchanged.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { installMemoryStorage } from 'src/mcp/__testutils__/protectedResourceServer.js'
import { ClaudeAuthProvider } from 'src/mcp/auth/claudeAuthProvider.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'

beforeEach(() => {
  installMemoryStorage()
})

afterEach(() => {
  _setSecureStorageForTesting(null)
})

async function urlOpened(authorizationUrl: string): Promise<URL> {
  let seen: string | undefined
  const provider = new ClaudeAuthProvider(
    'a5-google',
    { type: 'http', url: 'https://mcp.example.com/mcp' },
    'http://localhost:9/callback',
    true,
    url => {
      seen = url
    },
    true,
  )
  await provider.redirectToAuthorization(new URL(authorizationUrl))
  if (!seen) throw new Error('fixture: no URL was opened')
  return new URL(seen)
}

describe('A5 — the Google authorization URL', () => {
  test('A5: accounts.google.com gets access_type=offline', async () => {
    const url = await urlOpened(
      'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=x&scope=openid%20email&redirect_uri=http%3A%2F%2Flocalhost%3A9%2Fcallback',
    )
    expect(url.searchParams.get('access_type')).toBe('offline')
  })

  test("control: another authorization server's URL is opened unchanged", async () => {
    const raw = 'https://auth.example.com/authorize?response_type=code&client_id=x&scope=read'
    expect((await urlOpened(raw)).toString()).toBe(raw)
  })
})
