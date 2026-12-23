/**
 * An in-memory SecureStorage for `_setSecureStorageForTesting`, so a suite
 * never writes the developer's keyring or `.credentials.json`. `failUpdates`
 * makes every update fail the way an unavailable vault does.
 */
import type {
  AccountKind,
  LegacyAccountSlots,
  SecureStorage,
  SecureStorageData,
  StoredAccount,
} from 'src/platform/secureStorage/index.js'

export type MemorySecureStorage = SecureStorage & {
  data: SecureStorageData
  updates: number
  failUpdates: boolean
}

export function createMemorySecureStorage(initial: SecureStorageData = {}): MemorySecureStorage {
  const store: MemorySecureStorage = {
    name: 'memory-test-storage',
    data: structuredClone(initial),
    updates: 0,
    failUpdates: false,
    read: () => structuredClone(store.data),
    readAsync: async () => structuredClone(store.data),
    update: data => {
      store.updates++
      if (store.failUpdates) return { success: false, warning: 'memory store refused the update' }
      store.data = structuredClone(data)
      return { success: true }
    },
    delete: () => {
      store.data = {}
      return true
    },
  }
  return store
}

/** The profile a fixture login belongs to when it names none. */
export const TEST_PROFILE_ID = 'p1'

/** Storage holding these logins, each under its `profileId`. */
export function storedLogins(logins: LegacyAccountSlots): Pick<SecureStorageData, 'accounts'> {
  return {
    accounts: Object.fromEntries(
      Object.entries(logins).map(([kind, { profileId = TEST_PROFILE_ID, ...credentials }]) => [
        profileId,
        { kind, credentials } as unknown as StoredAccount,
      ]),
    ),
  }
}

/** The one login of this kind in a storage, with its profile; undefined when there is none. */
export function loginIn<K extends AccountKind>(
  data: SecureStorageData | Record<string, unknown> | null | undefined,
  kind: K,
): LegacyAccountSlots[K] {
  const found = Object.entries((data as SecureStorageData | null)?.accounts ?? {}).filter(([, login]) => login.kind === kind)
  if (found.length > 1) throw new Error(`${found.length} ${kind} logins are stored; name the profile`)
  const [profileId, login] = found[0] ?? []
  return login && ({ ...login.credentials, profileId } as LegacyAccountSlots[K])
}
