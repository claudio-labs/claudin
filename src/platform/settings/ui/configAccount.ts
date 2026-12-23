// The claude.ai account /config is about: the one this project uses, which its connectors come from too.
import { anthropicAccountInUse } from 'src/providers/auth/accountSwitch.js'
import { accountProfileIds } from 'src/providers/oauth/accountStore.js'
import { readAccountEmails } from 'src/providers/oauth/loginProfiles.js'

export type ConfigAccount = {
  /** Whether there is any claude.ai login, in use here or not. */
  signedIn: boolean
  /** The /provider profile of the one this project uses. */
  profileId?: string
  email?: string
}

/** Reads the login storage, which can spawn a process: once per dialog, not per render. */
export function readConfigAccount(): ConfigAccount {
  if (accountProfileIds('claudeAiOauth').length === 0) return { signedIn: false }
  const profileId = anthropicAccountInUse()
  return { signedIn: true, profileId, email: profileId ? readAccountEmails().get(profileId) : undefined }
}
