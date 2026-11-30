import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  _setSecureStorageForTesting,
  getSecureStorage,
  type SecureStorage,
} from 'src/platform/secureStorage/index.js'
import { linuxSecretStorage } from 'src/platform/secureStorage/linuxSecretStorage.js'
import { macOsKeychainStorage } from 'src/platform/secureStorage/macOsKeychainStorage.js'
import { plainTextStorage } from 'src/platform/secureStorage/plainTextStorage.js'
import { windowsCredentialStorage } from 'src/platform/secureStorage/windowsCredentialStorage.js'

// Characterization of the backend selection in getSecureStorage(). Every test
// only inspects WHICH backend is returned (by identity or name); none calls a
// real backend's read/update/delete, so no keychain, libsecret or credential
// locker is touched. The one backend whose methods are called is the inert
// `unavailable-secure-storage` object, which does no I/O.

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

function setPlatform(platform: string): void {
  Object.defineProperty(process, 'platform', { ...realPlatform, value: platform })
}

beforeEach(() => {
  _setSecureStorageForTesting(null)
})

afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform)
  _setSecureStorageForTesting(null)
})

describe('getSecureStorage — platform selection', () => {
  test('darwin: keychain with plaintext fallback by default', () => {
    setPlatform('darwin')
    expect(getSecureStorage().name).toBe('keychain-with-plaintext-fallback')
    expect(getSecureStorage({ allowPlainTextFallback: true }).name).toBe(
      'keychain-with-plaintext-fallback',
    )
  })

  test('darwin without fallback: the bare keychain backend', () => {
    setPlatform('darwin')
    expect(getSecureStorage({ allowPlainTextFallback: false })).toBe(macOsKeychainStorage)
  })

  test('linux: libsecret with plaintext fallback by default', () => {
    setPlatform('linux')
    expect(getSecureStorage().name).toBe('libsecret-with-plaintext-fallback')
  })

  test('linux without fallback: the bare libsecret backend', () => {
    setPlatform('linux')
    expect(getSecureStorage({ allowPlainTextFallback: false })).toBe(linuxSecretStorage)
  })

  test('win32: credential locker with plaintext fallback by default', () => {
    setPlatform('win32')
    expect(getSecureStorage().name).toBe('credential-locker-dpapi-with-plaintext-fallback')
  })

  test('win32 without fallback: the bare credential locker backend', () => {
    setPlatform('win32')
    expect(getSecureStorage({ allowPlainTextFallback: false })).toBe(windowsCredentialStorage)
  })

  test('a fresh fallback wrapper is built on every call', () => {
    setPlatform('linux')
    expect(getSecureStorage()).not.toBe(getSecureStorage())
  })

  test('any other platform: plain text by default', () => {
    setPlatform('freebsd')
    expect(getSecureStorage()).toBe(plainTextStorage)
  })

  test('any other platform without fallback: the inert unavailable backend', async () => {
    setPlatform('aix')
    const storage = getSecureStorage({ allowPlainTextFallback: false })
    expect(storage.name).toBe('unavailable-secure-storage')
    expect(storage.read()).toBeNull()
    expect(await storage.readAsync()).toBeNull()
    expect(storage.update({ trustedDeviceToken: 'x' })).toEqual({
      success: false,
      warning: 'Secure storage is unavailable on this platform without plaintext fallback.',
    })
    // Pinned as-is: delete reports success although nothing could be stored.
    expect(storage.delete()).toBe(true)
  })
})

describe('_setSecureStorageForTesting', () => {
  const fake: SecureStorage = {
    name: 'fake',
    read: () => null,
    readAsync: async () => null,
    update: () => ({ success: true }),
    delete: () => true,
  }

  test('the override wins on every platform and ignores the fallback option', () => {
    _setSecureStorageForTesting(fake)
    for (const platform of ['darwin', 'linux', 'win32', 'aix']) {
      setPlatform(platform)
      expect(getSecureStorage()).toBe(fake)
      expect(getSecureStorage({ allowPlainTextFallback: false })).toBe(fake)
    }
  })

  test('null clears the override', () => {
    setPlatform('aix')
    _setSecureStorageForTesting(fake)
    _setSecureStorageForTesting(null)
    expect(getSecureStorage()).toBe(plainTextStorage)
  })
})
