// The Keychain backend against a fake `security`, spawned for real.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setCwdState } from 'src/platform/bootstrap/state.js'
import { type FakeSecurity, installFakeSecurity } from 'src/platform/secureStorage/__testutils__/fakeSecurity.js'
import type { SecureStorageData } from 'src/platform/secureStorage/index.js'
import { ensureKeychainPrefetchCompleted, startKeychainPrefetch } from 'src/platform/secureStorage/keychainPrefetch.js'
import {
  clearKeychainCache,
  getClaudeCodeKeychainItem,
  getOwnKeychainItem,
  keychainCacheState,
  primeKeychainCacheFromPrefetch,
} from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import { macOsKeychainStorage } from 'src/platform/secureStorage/macOsKeychainStorage.js'

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
let configDir: string
let security: FakeSecurity

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'claudin-keychain-storage-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  security = installFakeSecurity()
})

afterEach(() => {
  security.restore()
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

const loginOf = (displayName: string): SecureStorageData => ({
  accounts: {
    mine: {
      kind: 'claudeAiOauth',
      credentials: {
        accessToken: 'token',
        refreshToken: 'refresh',
        expiresAt: 4_102_444_800_000,
        scopes: ['user:inference'],
        subscriptionType: 'max',
        rateLimitTier: null,
        account: { accountUuid: 'acct', emailAddress: 'a@example.test', displayName },
      },
    },
  },
})

test.each(['Ana', 'João Conceição', '李雷'])('the login of an account named %s is there for the next start', async name => {
  const login = loginOf(name)
  expect(macOsKeychainStorage.update(login)).toEqual({ success: true })

  clearKeychainCache()
  expect(macOsKeychainStorage.read()).toEqual(login)

  clearKeychainCache()
  expect(await macOsKeychainStorage.readAsync()).toEqual(login)
})

describe('the read fired at startup', () => {
  test('is of our own item, and saves the next one', async () => {
    const login = loginOf('João Conceição')
    security.put(getOwnKeychainItem(), login)

    startKeychainPrefetch()
    await ensureKeychainPrefetchCompleted()
    const fired = security.calls()

    expect(fired).toContain(`find ${getOwnKeychainItem()}`)
    expect(fired).not.toContain(`find ${getClaudeCodeKeychainItem()}`)
    expect(macOsKeychainStorage.read()).toEqual(login)
    expect(security.calls()).toEqual([])
  })

  test('says nothing when we have no item: the logins can be in the other one', () => {
    security.put(getClaudeCodeKeychainItem(), loginOf('Ana'))

    primeKeychainCacheFromPrefetch(null)

    expect(macOsKeychainStorage.read()).toEqual(loginOf('Ana'))
  })

  test('is late when something was read before it landed', () => {
    security.put(getClaudeCodeKeychainItem(), loginOf('Ana'))
    macOsKeychainStorage.read()

    primeKeychainCacheFromPrefetch(JSON.stringify(loginOf('late')))

    expect(macOsKeychainStorage.read()).toEqual(loginOf('Ana'))
  })
})

describe('which item is asked', () => {
  const askedBy = (read: () => unknown): string[] => {
    clearKeychainCache()
    security.calls()
    read()
    return security.calls()
  }

  test('ours alone once it is there, empty included', () => {
    security.put(getClaudeCodeKeychainItem(), loginOf('Claude Code'))
    security.put(getOwnKeychainItem(), {})

    expect(askedBy(() => macOsKeychainStorage.read())).toEqual([`find ${getOwnKeychainItem()}`])
    expect(macOsKeychainStorage.read()).toBeNull()
  })

  describe('when ours would not say if it is there', () => {
    beforeEach(() => {
      security.put(getClaudeCodeKeychainItem(), loginOf('Ana'))
      security.refuse(getOwnKeychainItem(), 'unreadable')
    })

    test('the next read looks for the logins again', async () => {
      expect(macOsKeychainStorage.read()).toBeNull()
      clearKeychainCache()
      expect(await macOsKeychainStorage.readAsync()).toBeNull()

      security.allow(getOwnKeychainItem())
      clearKeychainCache()

      expect(macOsKeychainStorage.read()).toEqual(loginOf('Ana'))
    })

    test('a write does not make it, with the one login it has', () => {
      expect(macOsKeychainStorage.update(loginOf('new'))).toEqual({ success: false })

      expect(security.item(getOwnKeychainItem())).toBeUndefined()
      expect(security.item(getClaudeCodeKeychainItem())).toEqual(loginOf('Ana'))
    })

    test('a session that found them in the other one goes on with that', () => {
      security.allow(getOwnKeychainItem())
      macOsKeychainStorage.read()
      security.refuse(getOwnKeychainItem(), 'unreadable')
      keychainCacheState.cache.cachedAt = 1

      const known = macOsKeychainStorage.read()
      macOsKeychainStorage.update({ ...known, kimiDeviceId: 'device' })

      expect(known).toEqual(loginOf('Ana'))
      expect(security.item(getOwnKeychainItem())).toBeUndefined()
      expect(security.item(getClaudeCodeKeychainItem())).toEqual({ ...loginOf('Ana'), kimiDeviceId: 'device' })
    })
  })

  test('both the first time there is none, and only ours from then on', () => {
    expect(askedBy(() => macOsKeychainStorage.read())).toHaveLength(2)
    expect(askedBy(() => macOsKeychainStorage.read())).toEqual([`find ${getOwnKeychainItem()}`])
  })
})

test('the folder the session started in can be gone', () => {
  const startedIn = process.cwd()
  const gone = mkdtempSync(join(tmpdir(), 'claudin-gone-'))
  try {
    process.chdir(gone)
    setCwdState(startedIn)
    rmSync(gone, { recursive: true })

    expect(macOsKeychainStorage.update(loginOf('Ana'))).toEqual({ success: true })
    clearKeychainCache()
    expect(macOsKeychainStorage.read()).toEqual(loginOf('Ana'))
  } finally {
    process.chdir(startedIn)
  }
})

test('an item that is not there reads as none', async () => {
  expect(macOsKeychainStorage.read()).toBeNull()
  clearKeychainCache()
  expect(await macOsKeychainStorage.readAsync()).toBeNull()
})

test('a Keychain that stops answering keeps the copy already read', () => {
  const login = loginOf('Ana')
  macOsKeychainStorage.update(login)
  security.refuse(getOwnKeychainItem(), 'unreadable')
  keychainCacheState.cache.cachedAt = 1

  expect(macOsKeychainStorage.read()).toEqual(login)
})
