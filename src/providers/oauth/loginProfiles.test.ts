// The near-misses are what matters here: a widened match would let a sign-in
// take over a profile that holds the user's own API key.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import type { ProviderProfile } from 'src/platform/config/config.js'
import { _setSecureStorageForTesting, type AccountKind } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
  storedLogins,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  accountName,
  accountNameIssue,
  accountNickname,
  clearProfileLogin,
  findProfilesByName,
  LOGIN_PROFILES,
  loginProfilesOf,
  readAccountEmails,
  renamedAccount,
} from 'src/providers/oauth/loginProfiles.js'

const savedSimple = process.env.CLAUDIN_SIMPLE
let storage: MemorySecureStorage

function useStorage(data: Parameters<typeof storedLogins>[0] = {}): void {
  storage = createMemorySecureStorage(storedLogins(data))
  _setSecureStorageForTesting(storage)
}

beforeEach(() => {
  delete process.env.CLAUDIN_SIMPLE
  useStorage()
})

afterEach(() => {
  _setSecureStorageForTesting(null)
  if (savedSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = savedSimple
})

function profile(overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return { id: 'p1', name: 'Some provider', provider: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm', ...overrides }
}

function loginProfile(kind: AccountKind, overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  const { provider, name, baseUrl, model } = LOGIN_PROFILES[kind].defaults
  return profile({ provider, name, baseUrl, model, ...overrides })
}

const KEYLESS_KINDS = ['codex', 'xai', 'kimiCode', 'zaiCodingPlan'] as const

describe('loginProfilesOf', () => {
  test.each(KEYLESS_KINDS)('%s: a keyless profile on its URL is an account, one with an API key is not', kind => {
    const account = loginProfile(kind)
    const withKey = loginProfile(kind, { id: 'key', apiKey: 'sk-user' })

    expect(loginProfilesOf(kind, [withKey, account])).toEqual([account])
  })

  test.each(KEYLESS_KINDS)('%s: another URL or another provider tag is not an account', kind => {
    expect(
      loginProfilesOf(kind, [
        loginProfile(kind, { baseUrl: 'https://elsewhere.example/v1' }),
        loginProfile(kind, { provider: 'anthropic' }),
      ]),
    ).toEqual([])
  })

  test('no kind takes the profile of another', () => {
    const profiles = KEYLESS_KINDS.map(kind => loginProfile(kind, { id: kind }))

    for (const kind of KEYLESS_KINDS) {
      expect(loginProfilesOf(kind, profiles).map(({ id }) => id)).toEqual([kind])
    }
  })

  test('a profile that holds a login counts on any URL, unless it has a key of its own', () => {
    useStorage({ xai: { accessToken: 'x', profileId: 'proxy' } })
    const proxied = profile({ id: 'proxy' })

    expect(loginProfilesOf('xai', [proxied])).toEqual([proxied])
    expect(loginProfilesOf('xai', [{ ...proxied, apiKey: 'sk-user' }])).toEqual([])
  })

  test('Copilot goes by its token, Antigravity by its host', () => {
    const copilot = profile({ id: 'gh', apiKey: 'tid', extras: { githubToken: 'tid' } })
    const gemini = profile({ id: 'gemini', provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' })
    const antigravity = loginProfile('antigravity', { id: 'ag' })

    expect(loginProfilesOf('githubModels', [copilot, gemini])).toEqual([copilot])
    expect(loginProfilesOf('antigravity', [gemini, antigravity])).toEqual([antigravity])
  })

  test('Anthropic: a keyless profile on its own URL, never one with an API key or behind a proxy', () => {
    const account = loginProfile('claudeAiOauth')

    expect(
      loginProfilesOf('claudeAiOauth', [
        loginProfile('claudeAiOauth', { id: 'key', apiKey: 'sk-ant' }),
        loginProfile('claudeAiOauth', { id: 'proxy', baseUrl: 'https://proxy.example' }),
        account,
      ]),
    ).toEqual([account])
  })
})

describe('account names', () => {
  test('a nickname goes after the provider; without one the first free number does', () => {
    expect(accountName('codex', ' work ', [])).toBe('Codex · work')
    expect(accountName('codex', '', ['Codex OAuth'])).toBe('Codex 2')
    expect(accountName('codex', '', ['Codex OAuth', 'Codex 2', 'Codex 3'])).toBe('Codex 4')
  })

  test('another nickname takes the place of the old one; none gives the plain name back while it is free', () => {
    expect(renamedAccount('claudeAiOauth', 'home', ['Anthropic'])).toBe('Anthropic · home')
    expect(renamedAccount('claudeAiOauth', ' ', ['Codex OAuth'])).toBe('Anthropic')
    expect(renamedAccount('claudeAiOauth', '', ['Anthropic'])).toBe('Anthropic 2')
  })

  test('the nickname is what follows the last dot, and a plain name has none', () => {
    expect(accountNickname('Anthropic · work')).toBe('work')
    expect(accountNickname('Anthropic 2')).toBe('')
  })

  test('a taken name is refused whatever its case', () => {
    expect(accountNameIssue('codex · WORK', ['Codex · work'])).toContain('already a provider named')
    expect(accountNameIssue('Codex · home', ['Codex · work'])).toBeUndefined()
    // The same nickname on another provider is fine: the names differ.
    expect(accountNameIssue('Grok · work', ['Codex · work'])).toBeUndefined()
  })

  test.each(['doctor', 'migrate', 'help', 'List', 'Codex · status'])('%s is a /provider word, not a name', name => {
    expect(accountNameIssue(name, [])).toContain('is a /provider command')
  })
})

describe('findProfilesByName', () => {
  const work = profile({ id: 'codex-work', name: 'Codex · work' })
  const home = profile({ id: 'codex-home', name: 'Codex · home' })
  const grok = profile({ id: 'grok-work', name: 'Grok · work' })
  const all = [work, home, grok]

  test('the nickname or the whole name, whatever the case', () => {
    expect(findProfilesByName(all, 'HOME')).toEqual([home])
    expect(findProfilesByName(all, 'codex · work')).toEqual([work])
  })

  test('a nickname two providers share finds both', () => {
    expect(findProfilesByName(all, 'work')).toEqual([work, grok])
  })

  test('an exact match wins over names that only contain the text', () => {
    const workshop = profile({ id: 'shop', name: 'Codex · workshop' })

    expect(findProfilesByName([...all, workshop], 'work')).toEqual([work, grok])
    expect(findProfilesByName([...all, workshop], 'shop')).toEqual([workshop])
  })

  test('no text and no match find nothing', () => {
    expect(findProfilesByName(all, '  ')).toEqual([])
    expect(findProfilesByName(all, 'claude')).toEqual([])
  })
})

describe('the login of a profile', () => {
  test('clearing takes only that one, whatever its kind', () => {
    useStorage({ xai: { accessToken: 'x', profileId: 'a' }, codex: { accessToken: 'c', profileId: 'b' } })

    expect(clearProfileLogin('a')).toEqual({ success: true })

    expect(Object.keys(storage.data.accounts ?? {})).toEqual(['b'])
  })

  test('clearing a profile with no login writes nothing', () => {
    expect(clearProfileLogin('a')).toEqual({ success: true })
    expect(storage.updates).toBe(0)
  })

  test('the e-mail comes from the login, or from its id token', () => {
    const claims = Buffer.from(JSON.stringify({ email: 'work@example.test' })).toString('base64url')
    useStorage({
      codex: { accessToken: 'c', idToken: `h.${claims}.s`, profileId: 'codex' },
      antigravity: { accessToken: 'a', email: 'home@example.test', profileId: 'ag' },
      kimiCode: { accessToken: 'k', profileId: 'kimi' },
      claudeAiOauth: {
        accessToken: 'cl',
        refreshToken: null,
        expiresAt: null,
        scopes: [],
        subscriptionType: null,
        rateLimitTier: null,
        account: { accountUuid: 'u', emailAddress: 'claude@example.test' },
        profileId: 'claude',
      },
    })

    expect([...readAccountEmails()]).toEqual([
      ['codex', 'work@example.test'],
      ['ag', 'home@example.test'],
      ['claude', 'claude@example.test'],
    ])
  })
})
