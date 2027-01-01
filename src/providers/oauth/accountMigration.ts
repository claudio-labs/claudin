/**
 * Moves the logins stored one per provider (`codex`, `xai`…, the format before
 * `accounts`) under the profile each belongs to, and creates that profile when
 * there is none. Runs at every start, before anything reads a login: an older
 * Claudin on the same machine still writes the old format when it signs in.
 *
 * One way: a login kept in both formats would be refreshed from both sides, and
 * the provider drops one of the two when its refresh token rotates.
 *
 * All the logins share one storage item, so the new entries and the removal of
 * the old ones are a single write. A read that fails or finds nothing old
 * changes nothing, and the next start tries again.
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { getGlobalConfig, type ProviderProfile } from 'src/platform/config/config.js'
import { clearKeychainCache } from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import {
  getSecureStorage,
  type AccountCredentials,
  type AccountKind,
  type SecureStorageData,
  type StoredAccount,
} from 'src/platform/secureStorage/index.js'
import { plainTextStorage } from 'src/platform/secureStorage/plainTextStorage.js'
import {
  canLeaveClaudeCodeItem,
  leaveClaudeCodeItem,
  sharesClaudeCodeItem,
} from 'src/providers/oauth/keychainItemMigration.js'
import { LOGIN_PROFILES } from 'src/providers/oauth/loginProfiles.js'
import {
  addProviderProfile,
  deleteProviderProfile,
  getProviderProfiles,
  type ProviderProfileInput,
} from 'src/providers/presets/providerProfiles.js'
import { logForDebugging } from 'src/shared/debug.js'
import { getClaudinConfigHomeDir, isBareMode } from 'src/shared/envUtils.js'
import * as lockfile from 'src/shared/fs/lockfile.js'
import { logError } from 'src/shared/log.js'

const ACCOUNT_KINDS = Object.keys(LOGIN_PROFILES) as AccountKind[]

type LegacyLogin = {
  [K in AccountKind]: {
    kind: K
    credentials: AccountCredentials[K]
    /** The profile it goes to; unset when one has to be created. */
    profileId?: string
  }
}[AccountKind]

function hasLegacySlot(data: SecureStorageData | null): boolean {
  return ACCOUNT_KINDS.some(kind => data?.[kind] !== undefined)
}

/**
 * The old logins and where each goes: the profile it names, else one made for
 * that kind of login. A named profile that now has the user's own key is the
 * last resort. A Codex profile linked to the CLI's file has its login there.
 */
function findLegacyLogins(data: SecureStorageData, profiles: readonly ProviderProfile[]): LegacyLogin[] {
  return ACCOUNT_KINDS.flatMap(kind => {
    const slot = data[kind]
    if (!slot) return []
    const { profileId: namedId, ...credentials } = slot
    if (!credentials.accessToken) return []
    const { matches } = LOGIN_PROFILES[kind]
    const named = profiles.find(profile => profile.id === namedId)
    const owner =
      (named && matches(named) ? named : undefined) ??
      profiles.find(profile => matches(profile) && !profile.extras?.codexAuthPath) ??
      named
    return [{ kind, credentials: withOwner(kind, credentials), profileId: owner?.id } as LegacyLogin]
  })
}

/**
 * Whose the old claude.ai login is was in the global config. It is copied, not
 * moved: the companion's looks are drawn from that account.
 */
function withOwner(kind: AccountKind, credentials: object): object {
  const account = kind === 'claudeAiOauth' ? getGlobalConfig().oauthAccount : undefined
  return account ? { ...credentials, account } : credentials
}

function newProfileFor({ kind, credentials }: LegacyLogin): ProviderProfileInput {
  const { defaults } = LOGIN_PROFILES[kind]
  // The Copilot shim reads its token from the profile.
  return kind === 'githubModels'
    ? { ...defaults, apiKey: credentials.accessToken, extras: { githubToken: credentials.accessToken } }
    : defaults
}

/** `data` with each login under its profile and the old slots gone. An old slot was written last, so it wins. */
function withAccounts(data: SecureStorageData, moved: ReadonlyMap<string, StoredAccount>): SecureStorageData {
  const next: SecureStorageData = { ...data, accounts: { ...data.accounts, ...Object.fromEntries(moved) } }
  for (const kind of ACCOUNT_KINDS) delete next[kind]
  return next
}

function moveLogins(): string[] {
  let store = getSecureStorage({ allowPlainTextFallback: true })
  // Another process may have migrated while this one waited for the lock.
  clearKeychainCache()
  let data = store.read()
  // An old login in the item shared with Claude Code can be the one that program
  // signs in with. While ours are still there, only the plain text file is moved.
  if (sharesClaudeCodeItem()) {
    store = plainTextStorage
    data = store.read()
  }
  if (!data || !hasLegacySlot(data)) return []

  const moved = new Map<string, StoredAccount>()
  const created: ProviderProfile[] = []
  for (const login of findLegacyLogins(data, getProviderProfiles())) {
    let profileId = login.profileId
    if (!profileId) {
      const profile = addProviderProfile(newProfileFor(login), { makeActive: false })
      if (!profile) throw new Error(`could not create a profile for the ${LOGIN_PROFILES[login.kind].label} login`)
      created.push(profile)
      profileId = profile.id
    }
    moved.set(profileId, { kind: login.kind, credentials: login.credentials } as StoredAccount)
  }

  const result = store.update(withAccounts(data, moved))
  if (!result.success) {
    for (const profile of created) deleteProviderProfile(profile.id)
    throw new Error(`the logins could not be saved per profile: ${result.warning ?? 'secure storage update failed'}`)
  }
  logForDebugging(`[accounts] moved ${moved.size} login(s) to their profiles`)
  return created.map(profile => `added "${profile.name}" to /provider for the login already stored`)
}

/**
 * Runs the migration when there is something to move; returns what the user
 * should be told. On macOS the logins first leave the item Claude Code uses.
 */
export async function migrateAccounts(): Promise<string[]> {
  if (isBareMode()) return []
  try {
    const data = await getSecureStorage({ allowPlainTextFallback: true }).readAsync()
    const leaving = canLeaveClaudeCodeItem()
    if (!leaving && !hasLegacySlot(data)) return []

    const configDir = getClaudinConfigHomeDir()
    await mkdir(configDir, { recursive: true })
    const release = await lockfile
      .lock(configDir, {
        lockfilePath: join(configDir, 'account-migration.lock'),
        retries: { retries: 20, minTimeout: 50, maxTimeout: 250 },
      })
      .catch(error => {
        logForDebugging(`[accounts] migrating without the lock: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      })
    try {
      // That one is for the start with the lock: nothing is lost if it waits for the next.
      if (leaving && release) leaveClaudeCodeItem()
      return moveLogins()
    } finally {
      await release?.()
    }
  } catch (error) {
    // Best effort: a start never fails on it, and the next one tries again.
    logError(error)
    return []
  }
}
