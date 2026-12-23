import { afterEach, beforeEach, describe, expect, test } from 'bun:test'

import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  type MemorySecureStorage,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import {
  accountKindOf,
  accountProfileIds,
  readAccount,
  readAccountAsync,
  removeAccount,
  writeAccount,
} from 'src/providers/oauth/accountStore.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'

const WORK = 'provider_work'
const HOME = 'provider_home'

let storage: MemorySecureStorage
let savedConfig: Pick<ReturnType<typeof getGlobalConfig>, 'providerProfiles' | 'activeProviderProfileId'>

function activate(id: string): void {
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: [WORK, HOME].map(profileId => ({
      id: profileId,
      name: profileId,
      provider: 'openai' as const,
      baseUrl: 'https://api.x.ai/v1',
      model: 'grok-4',
    })),
    activeProviderProfileId: id,
  }))
  invalidateActiveProviderCache()
}

beforeEach(() => {
  const { providerProfiles, activeProviderProfileId } = getGlobalConfig()
  savedConfig = { providerProfiles, activeProviderProfileId }
  storage = createMemorySecureStorage({ kimiDeviceId: 'device' })
  _setSecureStorageForTesting(storage)
  activate(WORK)
})

afterEach(() => {
  _setSecureStorageForTesting(null)
  saveGlobalConfig(current => ({ ...current, ...savedConfig }))
  invalidateActiveProviderCache()
})

describe('reading a login', () => {
  test('each profile gets its own, and the active one when none is named', async () => {
    writeAccount('xai', { profileId: WORK, accessToken: 'work' })
    writeAccount('xai', { profileId: HOME, accessToken: 'home' })

    expect(readAccount('xai', HOME)).toEqual({ accessToken: 'home', profileId: HOME })
    expect(readAccount('xai')).toEqual({ accessToken: 'work', profileId: WORK })
    activate(HOME)
    expect(await readAccountAsync('xai')).toEqual({ accessToken: 'home', profileId: HOME })
  })

  test('a profile without a login uses the only one there is, named by its owner', () => {
    writeAccount('xai', { profileId: HOME, accessToken: 'home' })

    expect(readAccount('xai', WORK)).toEqual({ accessToken: 'home', profileId: HOME })
  })

  test('a profile without a login gets none when there are several to pick from', () => {
    writeAccount('xai', { profileId: 'provider_a', accessToken: 'a' })
    writeAccount('xai', { profileId: 'provider_b', accessToken: 'b' })

    expect(readAccount('xai', WORK)).toBeUndefined()
  })

  test('a login of another provider is never handed over', () => {
    writeAccount('codex', { profileId: WORK, accessToken: 'codex' })

    expect(readAccount('xai', WORK)).toBeUndefined()
    expect(accountKindOf(WORK)).toBe('codex')
  })
})

describe('writing a login', () => {
  test('keeps the other logins and the rest of the storage', () => {
    writeAccount('xai', { profileId: WORK, accessToken: 'work' })
    writeAccount('codex', { profileId: HOME, accessToken: 'home' })
    writeAccount('xai', { profileId: WORK, accessToken: 'work-2' })

    expect(storage.data).toEqual({
      kimiDeviceId: 'device',
      accounts: {
        [WORK]: { kind: 'xai', credentials: { accessToken: 'work-2' } },
        [HOME]: { kind: 'codex', credentials: { accessToken: 'home' } },
      },
    })
  })

  test('a read that comes back empty does not erase what was known', () => {
    writeAccount('xai', { profileId: WORK, accessToken: 'work' })
    const read = storage.read
    let reads = 0
    storage.read = () => (++reads === 2 ? {} : read())

    writeAccount('codex', { profileId: HOME, accessToken: 'home' })

    expect(Object.keys(storage.data.accounts ?? {})).toEqual([WORK, HOME])
  })

  test('reports the failure of the storage', () => {
    storage.failUpdates = true

    expect(writeAccount('xai', { profileId: WORK, accessToken: 'work' }).success).toBe(false)
  })
})

describe('removing a login', () => {
  beforeEach(() => {
    writeAccount('xai', { profileId: WORK, accessToken: 'work' })
    writeAccount('xai', { profileId: HOME, accessToken: 'home' })
  })

  test('leaves the other account of the same provider', () => {
    expect(removeAccount('xai', WORK)).toEqual({ success: true })

    expect(accountProfileIds('xai')).toEqual([HOME])
  })

  test('does nothing for another kind or an unknown profile', () => {
    const updates = storage.updates

    expect(removeAccount('codex', WORK)).toEqual({ success: true })
    expect(removeAccount('xai', 'provider_gone')).toEqual({ success: true })
    expect(storage.updates).toBe(updates)
  })
})
