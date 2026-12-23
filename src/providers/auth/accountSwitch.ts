/**
 * Notices that the project now runs on another Anthropic account: a /provider
 * switch, the project's pin set or cleared, a deleted profile, or the global
 * default changed by another session. All of them are config writes, so one
 * listener covers them, and none has to remember to say so.
 *
 * What is cached per account cannot notice by itself: the plan limits last
 * seen, the betas, and the claude.ai connectors (src/providers/auth/authChanged.ts).
 */
import { onGlobalConfigChange } from 'src/platform/config/config.js'
import { clearAuthRelatedCaches } from 'src/platform/headless/handlers/auth.js'
import { getClaudeAIOAuthTokens } from 'src/providers/auth/auth.js'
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
  return onGlobalConfigChange(() => {
    // The config is written often, and reading the login can spawn a process.
    const nextId = getActiveProviderProfile()?.id
    if (nextId === activeId) return
    activeId = nextId
    const next = anthropicAccountInUse()
    if (next === undefined || next === account) return
    account = next
    // Not inside the write that brought the news: this can write the config too.
    void Promise.resolve().then(onSwitch).catch(logError)
  })
}
