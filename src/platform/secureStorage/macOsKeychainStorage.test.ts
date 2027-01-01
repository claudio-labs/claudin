// The Keychain backend against a fake `security`, spawned for real.
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type FakeSecurity, installFakeSecurity } from 'src/platform/secureStorage/__testutils__/fakeSecurity.js'
import type { SecureStorageData } from 'src/platform/secureStorage/index.js'
import {
  clearKeychainCache,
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

test('the read fired at startup takes the same item', () => {
  const login = loginOf('João Conceição')

  primeKeychainCacheFromPrefetch(Buffer.from(JSON.stringify(login)).toString('hex'))

  expect(keychainCacheState.cache.data).toEqual(login)
})

test('an item that is not there reads as none', async () => {
  expect(macOsKeychainStorage.read()).toBeNull()
  clearKeychainCache()
  expect(await macOsKeychainStorage.readAsync()).toBeNull()
})

test('a Keychain that stops answering keeps the copy already read', () => {
  const login = loginOf('Ana')
  macOsKeychainStorage.update(login)
  const [written] = security.calls()
  security.refuse(written!.replace('add ', ''), 'unreadable')
  keychainCacheState.cache.cachedAt = 1

  expect(macOsKeychainStorage.read()).toEqual(login)
})
