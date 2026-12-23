/**
 * Notices that the project now runs on another Anthropic account: a /provider
 * switch, the project's pin set or cleared, or a deleted profile. All of them are
 * config writes, so one listener covers them, and none has to remember to say
 * so. A global default changed by another session is noticed at this one's next
 * config write, when its requests move to the new account too.
 *
 * What is cached per account cannot notice by itself: the plan limits last
 * seen, the betas, and the claude.ai connectors (src/providers/auth/authChanged.ts).
 */
import { onGlobalConfigChange } from 'src/platform/config/config.js'
import { clearAuthRelatedCaches } from 'src/platform/headless/handlers/auth.js'
import { getClaudeAIOAuthTokens } from 'src/providers/auth/auth.js'
import { onAuthChange } from 'src/providers/auth/authChanged.js'
import { resetClaudeLimits } from 'src/providers/claudeAiLimits.js'
import { getActiveProviderProfile } from 'src/providers/presets/providerProfiles.js'
import { logError } from 'src/shared/log.js'

/** The profile whose claude.ai login is in use; undefined while another provider is active. */
export function anthropicAccountInUse(): string | undefined {
  const profile = getActiveProviderProfile()
  return profile?.provider === 'anthropic' ? getClaudeAIOAuthTokens(profile.id)?.profileId : undefined
}

async function forgetPreviousAccount(): Promise<void> {
  resetClaudeLimits()
  await clearAuthRelatedCaches()
}

/**
 * Call `onSwitch` each time another Anthropic account comes into use. Leaving
 * Anthropic, or coming back to the same account, is not a switch. Returns the
 * function that stops watching.
 */
export function watchAnthropicAccount(onSwitch: () => Promise<void> = forgetPreviousAccount): () => void {
  let activeId = getActiveProviderProfile()?.id
  let account = anthropicAccountInUse()
  /** Whether another account came into use since the last time. */
  const moved = (): boolean => {
    const next = anthropicAccountInUse()
    if (next === undefined || next === account) return false
    account = next
    return true
  }
  // A profile that was borrowing the only login gets its own: another account
  // with no profile switch. The sign-in announced itself and cleared the caches.
  const stopAuth = onAuthChange(() => {
    if (moved()) resetClaudeLimits()
  })
  const stopConfig = onGlobalConfigChange(() => {
    // The config is written often, and reading the login can spawn a process.
    const nextId = getActiveProviderProfile()?.id
    if (nextId === activeId) return
    activeId = nextId
    if (!moved()) return
    // Not inside the write that brought the news: this can write the config too.
    void Promise.resolve().then(onSwitch).catch(logError)
  })
  return () => {
    stopAuth()
    stopConfig()
  }
}
