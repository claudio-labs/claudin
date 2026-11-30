/**
 * An in-memory SecureStorage for `_setSecureStorageForTesting`, so a suite
 * never writes the developer's keyring or `.credentials.json`. `failUpdates`
 * makes every update fail the way an unavailable vault does.
 */
import type { SecureStorage, SecureStorageData } from 'src/platform/secureStorage/index.js'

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
