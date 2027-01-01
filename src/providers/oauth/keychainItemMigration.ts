/**
 * Moves Claudin's logins to a Keychain item of their own (macOS).
 *
 * They used to be in `Claude Code-credentials`, which is the item of the
 * official Claude Code. Every start moved the login it found there under a
 * Claudin profile (accountMigration.ts), so Claude Code was signed out minutes
 * after each sign-in, and `claudin auth logout` deleted its login as well.
 *
 * Our own item is the one in use from the moment it is there
 * (macOsKeychainStorage.ts), so making it, with all the logins in it, is the
 * move. Until then every session goes on with the shared item, and a start that
 * fails leaves it at that for the next one to try. After it the shared item is
 * never opened again. One way, like the move to `accounts`: a refresh token
 * kept in both would be spent by one side and dead for the other, so an older
 * Claudin on the same config dir has to sign in again.
 */
import omit from 'lodash-es/omit.js'
import pick from 'lodash-es/pick.js'

import { legacyClaudeDirExists, legacyGlobalConfigExists } from 'src/platform/config/claudinMigration.js'
import { getGlobalConfig } from 'src/platform/config/config.js'
import { type SecureStorageData, usesKeychain } from 'src/platform/secureStorage/index.js'
import {
  getClaudeCodeKeychainItem,
  getOwnKeychainItem,
  keychainCacheState,
} from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import { readKeychainItem, writeKeychainItem } from 'src/platform/secureStorage/macOsKeychainStorage.js'
import { plainTextStorage } from 'src/platform/secureStorage/plainTextStorage.js'
import { LOGIN_PROFILES } from 'src/providers/oauth/loginProfiles.js'
import { getProviderProfiles } from 'src/providers/presets/providerProfiles.js'
import { logForDebugging } from 'src/shared/debug.js'

type Entry = keyof SecureStorageData

/** Who writes each entry of the shared item. */
const WRITTEN_BY: Record<Entry, 'us' | 'both' | 'Claude Code'> = {
  accounts: 'us',
  antigravity: 'us',
  codex: 'us',
  githubModels: 'us',
  kimiCode: 'us',
  kimiDeviceId: 'us',
  xai: 'us',
  zaiCodingPlan: 'us',
  zaiDeviceMid: 'us',
  mcpOAuth: 'both',
  mcpOAuthClientConfig: 'both',
  pluginSecrets: 'both',
  trustedDeviceToken: 'Claude Code',
  // Us too, before 1.2.10: see isOurLogin.
  claudeAiOauth: 'Claude Code',
}

const entriesOf = (writer: 'us' | 'both'): Entry[] =>
  (Object.keys(WRITTEN_BY) as Entry[]).filter(entry => WRITTEN_BY[entry] === writer)

/**
 * Whether the claude.ai login in the shared item is the one Claudin runs on,
 * given that it signed in with claude.ai at all. Not when there are `accounts`:
 * they came in 1.2.10, which moved the login into them at every start, so one
 * found beside them was written by Claude Code since.
 */
function isOurLogin(shared: SecureStorageData): boolean {
  if (shared.accounts || plainTextStorage.read()?.accounts) return false
  return getGlobalConfig().oauthAccount !== undefined || getProviderProfiles().some(LOGIN_PROFILES.claudeAiOauth.matches)
}

/** Whether the last read found the logins in the item Claude Code uses. */
export function sharesClaudeCodeItem(): boolean {
  return usesKeychain() && keychainCacheState.item === getClaudeCodeKeychainItem()
}

/** Whether it could read them as well. A locked Keychain has a dialog for every try. */
export function canLeaveClaudeCodeItem(): boolean {
  return sharesClaudeCodeItem() && keychainCacheState.cache.data !== null
}

/** The move, for the start that holds the lock. */
export function leaveClaudeCodeItem(): void {
  const sharedItem = getClaudeCodeKeychainItem()
  const shared = readKeychainItem(sharedItem)
  // Read second. Should another start have taken the lock over, it empties the
  // shared item only after it made ours: with none there, `shared` is whole.
  if (!shared || readKeychainItem(getOwnKeychainItem()) !== null) return

  const both = entriesOf('both')
  const moving = entriesOf('us')
  if (isOurLogin(shared)) moving.push('claudeAiOauth')
  // Nothing in what both write says whose it is. Claude Code keeps a copy when
  // it is on this Mac, going by what else is in the item and by its own files.
  const theirs = omit(shared, [...moving, ...both])
  const isClaudeCodeHere = Object.keys(theirs).length > 0 || legacyClaudeDirExists() || legacyGlobalConfigExists()
  if (!isClaudeCodeHere) moving.push(...both)

  if (!writeKeychainItem(getOwnKeychainItem(), pick(shared, [...moving, ...both]))) return
  if (moving.some(entry => entry in shared) && !writeKeychainItem(sharedItem, omit(shared, moving))) {
    // They are safe in our item. Of these copies, Claude Code still reads a claude.ai login.
    logForDebugging('[accounts] the logins are in an item of their own, and a copy stayed in the one Claude Code uses')
  }
}
