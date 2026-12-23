/**
 * A /provider switch can change which claude.ai account is in use, through
 * several paths: the global default, a project override, a deleted profile. All
 * of them save the config, so one listener there notices, drops what was read
 * for the old account and makes the claude.ai connectors load again.
 */
import { onGlobalConfigChange } from 'src/platform/config/config.js'
import { clearAuthRelatedCaches } from 'src/platform/headless/handlers/auth.js'
import { checkAndRefreshOAuthTokenIfNeeded } from 'src/providers/auth/auth.js'
import { claudeAccountInUse, rememberClaudeAccount, type ClaudeAccount } from 'src/providers/auth/claudeAccount.js'
import { logError } from 'src/shared/log.js'

let seen: ClaudeAccount | null = null

export function watchClaudeAccount(): void {
  if (seen !== null) return
  // Resolved before listening, so the active-provider cache's own listener is
  // installed first and has been invalidated by the time this one reads it.
  seen = claudeAccountInUse()
  rememberClaudeAccount()
  onGlobalConfigChange(() => {
    rememberClaudeAccount()
    const account = claudeAccountInUse()
    if (account === seen) return
    seen = account
    void loadAccount(account)
  })
}

/** An account not used for a while has an expired token, and the connector list is not asked for twice. */
async function loadAccount(account: ClaudeAccount): Promise<void> {
  await checkAndRefreshOAuthTokenIfNeeded(0, false, account).catch(logError)
  await clearAuthRelatedCaches()
}
