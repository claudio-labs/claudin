import { getGlobalConfig, type ProviderProfile } from 'src/platform/config/config.js'
import { type AnthropicLogin, readAnthropicLogin } from 'src/providers/oauth/anthropicCredentials.js'
import { LOGIN_PROFILES, loginProfilesOf } from 'src/providers/oauth/loginProfiles.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { addProviderProfile } from 'src/providers/presets/providerProfiles.js'

/**
 * The account an Anthropic sign-in is for when none was chosen (`claudin auth
 * login`, an SDK host): the one this project uses, else the only one there is.
 * Undefined with none. With several and none in use it refuses, because it
 * would replace the login of an account nobody named.
 */
export function findAnthropicSignInProfile(): ProviderProfile | undefined {
  const accounts = loginProfilesOf('claudeAiOauth')
  const activeId = tryGetActiveProvider()?.profileId
  const known = accounts.find(({ id }) => id === activeId) ?? (accounts.length === 1 ? accounts[0] : undefined)
  if (!known && accounts.length > 1) {
    const names = accounts.map(({ name }) => name).join(', ')
    throw new Error(`There are several Anthropic accounts (${names}). Switch to one with /provider, or sign in from there.`)
  }
  return known
}

/** The same, or a new profile when there is no account yet. */
export function anthropicSignInProfile(): ProviderProfile {
  const known = findAnthropicSignInProfile()
  if (known) return known
  const created = addProviderProfile(LOGIN_PROFILES.claudeAiOauth.defaults, { makeActive: false })
  if (!created) throw new Error('Could not create an Anthropic profile for the login.')
  return created
}

function ownLogin(profileId: string): AnthropicLogin | undefined {
  const login = readAnthropicLogin(profileId)
  return login?.profileId === profileId ? login : undefined
}

/** The e-mail a profile just signed in with. A Console sign-in stores no login: its account is the global config's. */
export function anthropicSignInEmail(profileId: string): string | undefined {
  const login = ownLogin(profileId)
  return (login ? login.account : getGlobalConfig().oauthAccount)?.emailAddress || undefined
}

/**
 * Another profile signed in to the very same account and organization. The
 * browser signs in to whichever account it already has open, so "add another
 * account" easily adds the first one again.
 */
export function findSameAnthropicAccount(profileId: string): ProviderProfile | undefined {
  const account = ownLogin(profileId)?.account
  if (!account) return undefined
  return loginProfilesOf('claudeAiOauth').find(({ id }) => {
    const other = id === profileId ? undefined : ownLogin(id)?.account
    return other?.accountUuid === account.accountUuid && other.organizationUuid === account.organizationUuid
  })
}
