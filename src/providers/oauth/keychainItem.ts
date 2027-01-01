/**
 * Gives Claudin's logins a Keychain item of their own (macOS).
 *
 * They used to be in `Claude Code-credentials`, which is the item of the
 * official Claude Code. Every start moved the login it found there under a
 * Claudin profile (accountMigration.ts), so Claude Code was signed out minutes
 * after each sign-in, and `claudin auth logout` deleted its login as well.
 *
 * Done once per config dir, at the first start that can read the Keychain: what
 * is Claudin's goes to the new item, the rest stays, and the shared one is
 * never opened again. One way, like the move to `accounts`: a refresh token
 * kept in both would be spent by one side and dead for the other, so an older
 * Claudin on the same config dir has to sign in again.
 */
import omit from 'lodash-es/omit.js'
import pick from 'lodash-es/pick.js'

import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { type SecureStorageData, usesKeychain } from 'src/platform/secureStorage/index.js'
import {
  CREDENTIALS_SERVICE_SUFFIX,
  getKeychainLoginsItem,
  getSecureStorageServiceName,
} from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import { readKeychainItem, writeKeychainItem } from 'src/platform/secureStorage/macOsKeychainStorage.js'
import { plainTextStorage } from 'src/platform/secureStorage/plainTextStorage.js'
import { LOGIN_PROFILES } from 'src/providers/oauth/loginProfiles.js'
import { getProviderProfiles } from 'src/providers/presets/providerProfiles.js'
import { logForDebugging } from 'src/shared/debug.js'

/** What only Claudin writes: it moves. */
const OWN_ENTRIES: ReadonlyArray<keyof SecureStorageData> = [
  'accounts',
  'codex',
  'xai',
  'kimiCode',
  'antigravity',
  'zaiCodingPlan',
  'githubModels',
  'kimiDeviceId',
  'zaiDeviceMid',
]

/** What both programs write, with nothing in it to say whose it is: each keeps a copy. */
const COMMON_ENTRIES: ReadonlyArray<keyof SecureStorageData> = ['mcpOAuth', 'mcpOAuthClientConfig', 'pluginSecrets']

/** Whether the logins may still be in the item Claude Code uses. */
export function sharesClaudeCodeItem(): boolean {
  return usesKeychain() && !getGlobalConfig().ownKeychainItem
}

/**
 * Whether there is anything of Claudin's in the shared item. An entry only it
 * writes says so. Without one the item can be all Claude Code's, and is left
 * alone when no provider was ever set up here, or when our logins are in the
 * plain text file, which an item of our own would hide.
 */
function hasOurs(shared: SecureStorageData): boolean {
  return (
    OWN_ENTRIES.some(entry => entry in shared) ||
    (getProviderProfiles().length > 0 && plainTextStorage.read() === null)
  )
}

/**
 * Whether the claude.ai login in the shared item is the one Claudin runs on.
 * With `accounts` there it is not: that came in 1.2.10, which moved the login
 * into it at every start, so one found now was written by Claude Code since.
 */
function isOurLogin(shared: SecureStorageData): boolean {
  return shared.accounts === undefined && getProviderProfiles().some(LOGIN_PROFILES.claudeAiOauth.matches)
}

/** Moves what is Claudin's to its own item. False when neither item was changed and it has to be tried again. */
function takeFrom(sharedItem: string, shared: SecureStorageData): boolean {
  const moving = isOurLogin(shared) ? [...OWN_ENTRIES, 'claudeAiOauth' as const] : OWN_ENTRIES
  const own = pick(shared, [...moving, ...COMMON_ENTRIES])
  if (Object.keys(own).length > 0 && !writeKeychainItem(getKeychainLoginsItem(), own)) return false

  if (moving.some(entry => entry in shared) && !writeKeychainItem(sharedItem, omit(shared, moving))) {
    // They are safe in the new item, and nobody reads these copies.
    logForDebugging('[accounts] the logins are in an item of their own, and a copy stayed in the one Claude Code uses')
  }
  return true
}

/** The move itself. A Keychain that cannot be read or written leaves it for the next start. */
export function leaveClaudeCodeItem(): void {
  const own = readKeychainItem(getKeychainLoginsItem())
  if (own === undefined) return
  if (own === null) {
    const sharedItem = getSecureStorageServiceName(CREDENTIALS_SERVICE_SUFFIX)
    const shared = readKeychainItem(sharedItem)
    if (shared === undefined || (shared !== null && hasOurs(shared) && !takeFrom(sharedItem, shared))) return
  }
  saveGlobalConfig(current => ({ ...current, ownKeychainItem: true }))
}
