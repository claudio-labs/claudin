/**
 * Where the OAuth logins live: `accounts` in secure storage, one entry per
 * provider profile, so two profiles of one provider hold two accounts.
 *
 * A login is asked for by profile, the active one when none is named. A profile
 * with no login of its own uses the only login of that provider when there is
 * just one (two profiles on one account); with several, it has none, because
 * picking one would send its requests from an account nobody chose.
 *
 * What is read names the profile it is stored under, and a refresh writes back
 * to that one, so switching the active profile meanwhile moves nothing.
 */
import { clearKeychainCache } from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import {
  getSecureStorage,
  type AccountCredentials,
  type AccountKind,
  type SecureStorage,
  type SecureStorageData,
  type StoredAccount,
} from 'src/platform/secureStorage/index.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { isBareMode } from 'src/shared/envUtils.js'
import { logError } from 'src/shared/log.js'

export type AccountWriteResult = { success: boolean; warning?: string }

/** A stored login as its module normalizes it, with the profile it is stored under. */
export type AccountRecord = Record<string, unknown> & { profileId: string }

function storage(): SecureStorage {
  return getSecureStorage({ allowPlainTextFallback: true })
}

/** An entry with no access token is no login. */
function profileIdsOf(data: SecureStorageData | null, kind: AccountKind): string[] {
  return Object.entries(data?.accounts ?? {})
    .filter(([, account]) => account.kind === kind && account.credentials.accessToken?.trim())
    .map(([profileId]) => profileId)
}

function pickAccount(data: SecureStorageData | null, kind: AccountKind, profileId?: string): AccountRecord | undefined {
  const wanted = profileId ?? tryGetActiveProvider()?.profileId
  const ids = profileIdsOf(data, kind)
  const id = ids.find(candidate => candidate === wanted) ?? (ids.length === 1 ? ids[0] : undefined)
  return id === undefined ? undefined : { ...data?.accounts?.[id]?.credentials, profileId: id }
}

export function readAccount(kind: AccountKind, profileId?: string): AccountRecord | undefined {
  return pickAccount(storage().read(), kind, profileId)
}

export async function readAccountAsync(kind: AccountKind, profileId?: string): Promise<AccountRecord | undefined> {
  return pickAccount(await storage().readAsync(), kind, profileId)
}

/** Every stored login by profile id. None under --bare, or when the storage cannot be read. */
export function readAccounts(): Readonly<Record<string, StoredAccount>> {
  if (isBareMode()) return {}
  try {
    return storage().read()?.accounts ?? {}
  } catch (error) {
    logError(error)
    return {}
  }
}

/** The profiles that hold a login of this kind, in the order they were added. */
export function accountProfileIds(kind: AccountKind): string[] {
  return profileIdsOf({ accounts: readAccounts() }, kind)
}

export async function accountProfileIdsAsync(kind: AccountKind): Promise<string[]> {
  if (isBareMode()) return []
  return profileIdsOf(await storage().readAsync(), kind)
}

/** The kind of login stored for exactly this profile. */
export function accountKindOf(profileId: string): AccountKind | undefined {
  return readAccounts()[profileId]?.kind
}

/**
 * The stored item as it is now. The Keychain read is cached for 30 s, and every
 * login shares the item: a write based on that copy would undo a token another
 * session just rotated. A fresh read that fails comes back empty, and then the
 * cached copy is what keeps the other logins.
 */
export function readForWrite(store: SecureStorage): SecureStorageData {
  const known = store.read() ?? {}
  clearKeychainCache()
  const fresh = store.read() ?? {}
  return Object.keys(fresh).length > 0 ? fresh : known
}

export function writeAccount<K extends AccountKind>(
  kind: K,
  login: AccountCredentials[K] & { profileId: string },
): AccountWriteResult {
  const { profileId, ...credentials } = login
  const store = storage()
  const data = readForWrite(store)
  return store.update({
    ...data,
    accounts: { ...data.accounts, [profileId]: { kind, credentials } as unknown as StoredAccount },
  })
}

/** Drop this profile's login of this kind. One of another kind, or another profile's, stays. */
export function removeAccount(kind: AccountKind, profileId: string): AccountWriteResult {
  const store = storage()
  const data = readForWrite(store)
  if (data.accounts?.[profileId]?.kind !== kind) return { success: true }
  const { [profileId]: _removed, ...accounts } = data.accounts
  return store.update({ ...data, accounts })
}
