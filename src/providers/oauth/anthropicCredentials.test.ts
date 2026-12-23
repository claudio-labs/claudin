import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
  storedLogins,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  type AnthropicLogin,
  clearAnthropicLogin,
  getAnthropicLoginsVersion,
  readAnthropicLogin,
  readAnthropicLoginAsync,
  saveAnthropicLogin,
  updateAnthropicAccount,
} from 'src/providers/oauth/anthropicCredentials.js'

const savedSimple = process.env.CLAUDIN_SIMPLE
let storage: MemorySecureStorage

function login(profileId: string): AnthropicLogin {
  return {
    accessToken: `token:${profileId}`,
    refreshToken: `refresh:${profileId}`,
    expiresAt: 1,
    scopes: ['user:inference'],
    subscriptionType: 'max',
    rateLimitTier: null,
    account: { accountUuid: profileId, emailAddress: `${profileId}@example.test` },
    profileId,
  }
}

beforeEach(() => {
  delete process.env.CLAUDIN_SIMPLE
  storage = createMemorySecureStorage({
    accounts: {
      ...storedLogins({ claudeAiOauth: login('work') }).accounts,
      ...storedLogins({ codex: { accessToken: 'codex', profileId: 'codex' } }).accounts,
    },
  })
  _setSecureStorageForTesting(storage)
})

afterEach(() => {
  _setSecureStorageForTesting(null)
  if (savedSimple === undefined) delete process.env.CLAUDIN_SIMPLE
  else process.env.CLAUDIN_SIMPLE = savedSimple
})

describe('two claude.ai logins', () => {
  test('a second one is added, and each profile reads its own', async () => {
    saveAnthropicLogin(login('home'))

    expect(readAnthropicLogin('work')).toEqual(login('work'))
    expect(await readAnthropicLoginAsync('home')).toEqual(login('home'))
  })

  test('a profile with none uses the only one there is, and none of several', () => {
    expect(readAnthropicLogin('other')?.profileId).toBe('work')
    saveAnthropicLogin(login('home'))
    expect(readAnthropicLogin('other')).toBeUndefined()
  })

  test('clearing one leaves the other, and the logins of other providers', () => {
    saveAnthropicLogin(login('home'))

    expect(clearAnthropicLogin('work')).toEqual({ success: true })

    expect(Object.keys(storage.data.accounts ?? {}).sort()).toEqual(['codex', 'home'])
  })
})

describe('whose login it is', () => {
  test('an update changes the account and keeps the tokens as stored', () => {
    updateAnthropicAccount('work', account => ({ ...account!, organizationRole: 'admin' }))

    expect(readAnthropicLogin('work')).toEqual({
      ...login('work'),
      account: { accountUuid: 'work', emailAddress: 'work@example.test', organizationRole: 'admin' },
    })
  })

  test('an update that changes nothing writes nothing', () => {
    updateAnthropicAccount('work', account => account)
    expect(storage.updates).toBe(0)
  })

  test('a profile that only borrows the login cannot change its account', () => {
    expect(updateAnthropicAccount('other', () => undefined).success).toBe(false)
    expect(storage.updates).toBe(0)
  })
})

test('every write moves the version a cache is keyed on', () => {
  const before = getAnthropicLoginsVersion()
  saveAnthropicLogin(login('home'))
  clearAnthropicLogin('home')
  expect(getAnthropicLoginsVersion()).toBe(before + 2)
})
