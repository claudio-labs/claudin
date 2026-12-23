import type { ProviderProfile } from 'src/platform/config/config.js'
import { LOGIN_PROFILES, loginProfilesOf } from 'src/providers/oauth/loginProfiles.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { addProviderProfile } from 'src/providers/presets/providerProfiles.js'

/**
 * The profile an Anthropic sign-in is for when none was chosen (`claudin auth
 * login`, an SDK host): the account this project uses, else the only one there
 * is, else a new one. With several and none in use it refuses, because it would
 * replace the login of an account nobody named.
 */
export function anthropicSignInProfile(): ProviderProfile {
  const accounts = loginProfilesOf('claudeAiOauth')
  const activeId = tryGetActiveProvider()?.profileId
  const known = accounts.find(({ id }) => id === activeId) ?? (accounts.length === 1 ? accounts[0] : undefined)
  if (known) return known
  if (accounts.length > 1) {
    const names = accounts.map(({ name }) => name).join(', ')
    throw new Error(`There are several Anthropic accounts (${names}). Switch to one with /provider, or sign in from there.`)
  }
  const created = addProviderProfile(LOGIN_PROFILES.claudeAiOauth.defaults, { makeActive: false })
  if (!created) throw new Error('Could not create an Anthropic profile for the login.')
  return created
}
