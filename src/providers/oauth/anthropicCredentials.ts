/**
 * The claude.ai logins, one per /provider profile, each with whose it is.
 *
 * auth.ts reads, refreshes and caches them; this is only where they are kept.
 * It imports no auth code, so loginProfiles.ts can clear one without a cycle.
 */
import type { AccountInfo } from 'src/platform/config/config.js'
import type { AccountCredentials } from 'src/platform/secureStorage/index.js'
import { clearKeychainCache } from 'src/platform/secureStorage/macOsKeychainHelpers.js'
import {
  readAccount,
  readAccountAsync,
  removeAccount,
  writeAccount,
  type AccountWriteResult,
} from 'src/providers/oauth/accountStore.js'
import { isBareMode } from 'src/shared/envUtils.js'

export type AnthropicLogin = AccountCredentials['claudeAiOauth'] & {
  /** The /provider profile this login belongs to. */
  profileId: string
}

let version = 0

/** Goes up with every write here, so a cache keyed on it never outlives one. */
export function getAnthropicLoginsVersion(): number {
  return version
}

/** The profile's claude.ai login; the active profile's when none is named. */
export function readAnthropicLogin(profileId?: string): AnthropicLogin | undefined {
  return readAccount('claudeAiOauth', profileId) as AnthropicLogin | undefined
}

export async function readAnthropicLoginAsync(profileId?: string): Promise<AnthropicLogin | undefined> {
  return (await readAccountAsync('claudeAiOauth', profileId)) as AnthropicLogin | undefined
}

export function saveAnthropicLogin(login: AnthropicLogin): AccountWriteResult {
  const result = writeAccount('claudeAiOauth', login)
  version++
  return result
}

/** Change what is known about whose login it is. The tokens are read again, never written from a copy. */
export function updateAnthropicAccount(
  profileId: string,
  update: (account: AccountInfo | undefined) => AccountInfo | undefined,
): AccountWriteResult {
  // A Keychain read is up to 30 s old, and another session may have rotated the token since.
  clearKeychainCache()
  const login = readAnthropicLogin(profileId)
  if (login?.profileId !== profileId) return { success: false, warning: 'This profile has no claude.ai login.' }
  const account = update(login.account)
  return account === login.account ? { success: true } : saveAnthropicLogin({ ...login, account })
}

export function clearAnthropicLogin(profileId: string): AccountWriteResult {
  if (isBareMode()) return { success: true }
  const result = removeAccount('claudeAiOauth', profileId)
  version++
  return result
}
