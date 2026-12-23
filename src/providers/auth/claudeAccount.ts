/**
 * Which claude.ai account is in use, when there is more than one.
 *
 * The main account stays where it always was: `claudeAiOauth` in secure storage
 * and `oauthAccount` in the config. It cannot move under a profile like the
 * other logins (accountStore.ts): on macOS that keychain item is Claude Code's
 * too, and taking the login out of it would sign the user out there. A further
 * account is kept under its own profile, in `accounts[profileId]` and
 * `oauthAccounts[profileId]`. The config entry is what marks a profile as one:
 * without its login it has none, and never falls back to the main account's.
 */
import { getGlobalConfig, saveGlobalConfig, type AccountInfo } from 'src/platform/config/config.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'
import type { SecureStorageData } from 'src/platform/secureStorage/index.js'
import { removeAccount, type AccountWriteResult } from 'src/providers/oauth/accountStore.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'

/** The main account, or the profile id of a further one. */
export type ClaudeAccount = string

export const MAIN_CLAUDE_ACCOUNT: ClaudeAccount = 'main'

/** The account an Anthropic profile signs in with. */
export function claudeAccountOf(profileId: string | undefined): ClaudeAccount {
  return profileId !== undefined && getGlobalConfig().oauthAccounts?.[profileId] ? profileId : MAIN_CLAUDE_ACCOUNT
}

/**
 * The active profile's account. With another provider active, or an API key, it
 * is the last one used: the claude.ai connectors keep working from it.
 */
export function claudeAccountInUse(): ClaudeAccount {
  const config = getGlobalConfig()
  if (!config.oauthAccounts) return MAIN_CLAUDE_ACCOUNT
  const active = tryGetActiveProvider()
  const signsIn = active?.transport === 'anthropic' && !active.apiKey
  return claudeAccountOf(signsIn ? active.profileId : config.lastClaudeProfileId)
}

/** Remember the active Anthropic profile for when another provider is active. */
export function rememberClaudeAccount(): void {
  const active = tryGetActiveProvider()
  if (!getGlobalConfig().oauthAccounts || active?.transport !== 'anthropic' || active.apiKey) return
  const { profileId } = active
  saveGlobalConfig(current =>
    current.lastClaudeProfileId === profileId ? current : { ...current, lastClaudeProfileId: profileId },
  )
}

/** This account's tokens in what the storage holds. */
export function claudeTokensIn(data: SecureStorageData | null, account: ClaudeAccount): OAuthTokens | undefined {
  if (account === MAIN_CLAUDE_ACCOUNT) return data?.claudeAiOauth
  const stored = data?.accounts?.[account]
  return stored?.kind === 'claudeAiOauth' ? stored.credentials : undefined
}

/** The account a token belongs to, or undefined once another one replaced it. */
export function claudeAccountHolding(data: SecureStorageData | null, accessToken: string): ClaudeAccount | undefined {
  return [MAIN_CLAUDE_ACCOUNT, ...Object.keys(data?.accounts ?? {})].find(
    account => claudeTokensIn(data, account)?.accessToken === accessToken,
  )
}

export function claudeAccountInfo(account: ClaudeAccount = claudeAccountInUse()): AccountInfo | undefined {
  const config = getGlobalConfig()
  return account === MAIN_CLAUDE_ACCOUNT ? config.oauthAccount : config.oauthAccounts?.[account]
}

/** Save what `update` makes of the account's info; the same object back saves nothing. */
export function updateClaudeAccountInfo(
  update: (current: AccountInfo | undefined) => AccountInfo | undefined,
  account: ClaudeAccount = claudeAccountInUse(),
): void {
  saveGlobalConfig(current => {
    if (account === MAIN_CLAUDE_ACCOUNT) {
      const next = update(current.oauthAccount)
      return next === current.oauthAccount ? current : { ...current, oauthAccount: next }
    }
    const { [account]: previous, ...others } = current.oauthAccounts ?? {}
    const next = update(previous)
    if (next === previous) return current
    // Left empty, not unset, after the last one: a config that lost the field
    // reads as corrupted to wouldLoseAuthState.
    return { ...current, oauthAccounts: next ? { ...others, [account]: next } : others }
  })
}

/** Forget a further account. The main one is cleared by signing in again or out (headless/handlers/auth.ts). */
export function removeClaudeAccount(profileId: string): AccountWriteResult {
  const result = removeAccount('claudeAiOauth', profileId)
  if (result.success) updateClaudeAccountInfo(() => undefined, profileId)
  return result
}
