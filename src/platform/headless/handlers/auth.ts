/* eslint-disable custom-rules/no-process-exit -- CLI subcommand handler intentionally exits */

import { clearPolicyLimitsCache } from 'src/platform/policyLimits/index.js'
import { clearRemoteManagedSettingsCache } from 'src/platform/remoteManagedSettings/index.js'
import { getSSLErrorHint } from 'src/providers/transport/errorUtils.js'
import { fetchAndStoreClaudeCodeFirstTokenDate } from 'src/providers/usage/firstTokenDate.js'
import {
  createAndStoreApiKey,
  fetchAndStoreUserRoles,
  refreshOAuthToken,
  shouldUseClaudeAIAuth,
  storeOAuthAccountInfo,
} from 'src/providers/oauth/client.js'
import { getOauthProfileFromOauthToken } from 'src/providers/oauth/getOauthProfile.js'
import { OAuthService } from 'src/providers/oauth/index.js'
import type { OAuthTokens } from 'src/providers/oauth/types.js'
import {
  clearOAuthTokenCache,
  getAnthropicApiKeyWithSource,
  getAuthTokenSource,
  getClaudeAIOAuthTokens,
  getOauthAccountInfo,
  getSubscriptionType,
  isUsing3PServices,
  removeApiKey,
  saveOAuthTokensIfNeeded,
  validateForceLoginOrg,
} from 'src/providers/auth/auth.js'
import {
  claudeAccountInUse,
  MAIN_CLAUDE_ACCOUNT,
  removeClaudeAccount,
  type ClaudeAccount,
} from 'src/providers/auth/claudeAccount.js'
import { resetClaudeAiLimits } from 'src/providers/claudeAiLimits.js'
import { clearBetasCaches } from 'src/providers/transport/betas.js'
import { saveGlobalConfig } from 'src/platform/config/config.js'
import { logForDebugging } from 'src/shared/debug.js'
import { errorMessage } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'
import { getSecureStorage } from 'src/platform/secureStorage/index.js'
import { clearToolSchemaCache } from 'src/agent/tools/toolSchemaCache.js'
import { resetUserCache } from 'src/shared/user.js'
import { getAPIProvider } from 'src/providers/model/providers.js'
import { getInitialSettings } from 'src/platform/settings/settings.js'
import { jsonStringify } from 'src/platform/slowOperations.js'
import {
  buildAccountProperties,
  buildAPIProviderProperties,
} from 'src/platform/status/status.js'
import { emitAuthChanged } from 'src/providers/auth/authChanged.js'

export async function performLogout({
  clearOnboarding = false,
}: {
  clearOnboarding?: boolean
}): Promise<void> {
  await removeApiKey()

  // Wipe all secure storage data on logout
  const secureStorage = getSecureStorage()
  secureStorage.delete()
  await clearAuthRelatedCaches()
  saveGlobalConfig(current => {
    const updated = { ...current }
    if (clearOnboarding) {
      updated.hasCompletedOnboarding = false
      updated.subscriptionNoticeCount = 0
      updated.hasAvailableSubscription = false
      if (updated.customApiKeyResponses?.approved) {
        updated.customApiKeyResponses = {
          ...updated.customApiKeyResponses,
          approved: [],
        }
      }
    }
    updated.oauthAccount = undefined
    updated.oauthAccounts = undefined
    return updated
  })
}

// clearing anything memoized that must be invalidated when user/session/auth changes
export async function clearAuthRelatedCaches(): Promise<void> {
  // Clear the OAuth token cache
  getClaudeAIOAuthTokens.cache?.clear?.()
  clearBetasCaches()
  clearToolSchemaCache()
  resetUserCache()
  resetClaudeAiLimits()

  // Clear remotely managed settings cache
  await clearRemoteManagedSettingsCache()

  // Clear policy limits cache
  await clearPolicyLimitsCache()

  // Announce it. Caches keyed on the account cannot invalidate themselves —
  // the claude.ai MCP connector list is fetched with the account token, so the
  // MCP manager has to re-run its effect or the user keeps the pre-login
  // server list until they restart.
  emitAuthChanged()
}

/**
 * Forget the stored Anthropic account before another one is saved. Unlike
 * performLogout, it leaves the rest of secure storage alone: the other
 * providers' logins, the MCP logins and the plugin secrets share that item.
 */
async function clearAnthropicAccount(account: ClaudeAccount): Promise<void> {
  if (account !== MAIN_CLAUDE_ACCOUNT) {
    removeClaudeAccount(account)
    await clearAuthRelatedCaches()
    return
  }

  await removeApiKey()

  const secureStorage = getSecureStorage()
  const stored = secureStorage.read()
  // A failed read comes back empty; writing that back would erase the rest.
  if (stored?.claudeAiOauth) {
    const { claudeAiOauth: _replaced, ...others } = stored
    secureStorage.update(others)
  }

  await clearAuthRelatedCaches()
  saveGlobalConfig(current => ({ ...current, oauthAccount: undefined }))
}

/**
 * Shared post-token-acquisition logic. Saves tokens, fetches profile/roles,
 * and sets up the local auth state. The login replaces `account`, the one in
 * use when none is named.
 */
export async function installOAuthTokens(
  tokens: OAuthTokens,
  account: ClaudeAccount = claudeAccountInUse(),
): Promise<void> {
  if (account !== MAIN_CLAUDE_ACCOUNT && !shouldUseClaudeAIAuth(tokens.scopes)) {
    // A Console login ends in an API key, and there is one place for it.
    throw new Error(
      'Only a claude.ai subscription can be a second account. For another Console account, add Anthropic with its API key.',
    )
  }

  // Clear old state before saving new credentials
  await clearAnthropicAccount(account)

  // Reuse pre-fetched profile if available, otherwise fetch fresh
  const profile =
    tokens.profile ?? (await getOauthProfileFromOauthToken(tokens.accessToken))
  const profileAccount = profile?.account
  const organization = profile?.organization
  if (profileAccount) {
    storeOAuthAccountInfo({
      accountUuid: profileAccount.uuid,
      emailAddress: profileAccount.email ?? profileAccount.email_address ?? '',
      organizationUuid: organization?.uuid,
      displayName: profileAccount.display_name || undefined,
      hasExtraUsageEnabled: organization?.has_extra_usage_enabled ?? undefined,
      billingType: organization?.billing_type ?? undefined,
      subscriptionCreatedAt: organization?.subscription_created_at ?? undefined,
      accountCreatedAt: profileAccount.created_at,
    }, account)
  } else if (tokens.tokenAccount) {
    // Fallback to token exchange account data when profile endpoint fails
    storeOAuthAccountInfo({
      accountUuid: tokens.tokenAccount.uuid,
      emailAddress: tokens.tokenAccount.emailAddress,
      organizationUuid: tokens.tokenAccount.organizationUuid,
    }, account)
  } else if (account !== MAIN_CLAUDE_ACCOUNT) {
    // The entry is what makes the profile an account of its own.
    storeOAuthAccountInfo({ accountUuid: '', emailAddress: '', organizationUuid: undefined }, account)
  }

  const storageResult = saveOAuthTokensIfNeeded(tokens, account)
  if (!storageResult.success && account !== MAIN_CLAUDE_ACCOUNT) {
    removeClaudeAccount(account)
    throw new Error(storageResult.warning ?? 'The login could not be saved securely.')
  }
  clearOAuthTokenCache()


  // Roles and first-token-date may fail for limited-scope tokens (e.g.
  // inference-only from setup-token). They're not required for core auth.
  await fetchAndStoreUserRoles(tokens.accessToken, account).catch(err =>
    logForDebugging(String(err), { level: 'error' }),
  )

  if (shouldUseClaudeAIAuth(tokens.scopes)) {
    await fetchAndStoreClaudeCodeFirstTokenDate().catch(err =>
      logForDebugging(String(err), { level: 'error' }),
    )
  } else {
    // API key creation is critical for Console users — let it throw.
    const apiKey = await createAndStoreApiKey(tokens.accessToken)
    if (!apiKey) {
      throw new Error(
        'Unable to create API key. The server accepted the request but did not return a key.',
      )
    }
  }

  await clearAuthRelatedCaches()
}

export async function authLogin({
  email,
  sso,
  console: useConsole,
  claudeai,
}: {
  email?: string
  sso?: boolean
  console?: boolean
  claudeai?: boolean
}): Promise<void> {
  if (useConsole && claudeai) {
    process.stderr.write(
      'Error: --console and --claudeai cannot be used together.\n',
    )
    process.exit(1)
  }

  const settings = getInitialSettings()
  // forceLoginMethod is a hard constraint (enterprise setting) — matches ConsoleOAuthFlow behavior.
  // Without it, --console selects Console; --claudeai (or no flag) selects claude.ai.
  const loginWithClaudeAi = settings.forceLoginMethod
    ? settings.forceLoginMethod === 'claudeai'
    : !useConsole
  const orgUUID = settings.forceLoginOrgUUID

  // Fast path: if a refresh token is provided via env var, skip the browser
  // OAuth flow and exchange it directly for tokens.
  const envRefreshToken = process.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN
  if (envRefreshToken) {
    const envScopes = process.env.CLAUDE_CODE_OAUTH_SCOPES
    if (!envScopes) {
      process.stderr.write(
        'CLAUDE_CODE_OAUTH_SCOPES is required when using CLAUDE_CODE_OAUTH_REFRESH_TOKEN.\n' +
          'Set it to the space-separated scopes the refresh token was issued with\n' +
          '(e.g. "user:inference" or "user:profile user:inference user:sessions:claude_code user:mcp_servers").\n',
      )
      process.exit(1)
    }

    const scopes = envScopes.split(/\s+/).filter(Boolean)

    try {

      const tokens = await refreshOAuthToken(envRefreshToken, { scopes })
      await installOAuthTokens(tokens)

      const orgResult = await validateForceLoginOrg()
      if (!orgResult.valid) {
        process.stderr.write(orgResult.message + '\n')
        process.exit(1)
      }

      // Mark onboarding complete — interactive paths handle this via
      // the Onboarding component, but the env var path skips it.
      saveGlobalConfig(current => {
        if (current.hasCompletedOnboarding) return current
        return { ...current, hasCompletedOnboarding: true }
      })

      process.stdout.write('Login successful.\n')
      process.exit(0)
    } catch (err) {
      logError(err)
      const sslHint = getSSLErrorHint(err)
      process.stderr.write(
        `Login failed: ${errorMessage(err)}\n${sslHint ? sslHint + '\n' : ''}`,
      )
      process.exit(1)
    }
  }

  const resolvedLoginMethod = sso ? 'sso' : undefined

  const oauthService = new OAuthService()

  try {

    const result = await oauthService.startOAuthFlow(
      async url => {
        process.stdout.write('Opening browser to sign in…\n')
        process.stdout.write(`If the browser didn't open, visit: ${url}\n`)
      },
      {
        loginWithClaudeAi,
        loginHint: email,
        loginMethod: resolvedLoginMethod,
        orgUUID,
      },
    )

    await installOAuthTokens(result)

    const orgResult = await validateForceLoginOrg()
    if (!orgResult.valid) {
      process.stderr.write(orgResult.message + '\n')
      process.exit(1)
    }


    process.stdout.write('Login successful.\n')
    process.exit(0)
  } catch (err) {
    logError(err)
    const sslHint = getSSLErrorHint(err)
    process.stderr.write(
      `Login failed: ${errorMessage(err)}\n${sslHint ? sslHint + '\n' : ''}`,
    )
    process.exit(1)
  } finally {
    oauthService.cleanup()
  }
}

export async function authStatus(opts: {
  json?: boolean
  text?: boolean
}): Promise<void> {
  const { source: authTokenSource, hasToken } = getAuthTokenSource()
  const { source: apiKeySource } = getAnthropicApiKeyWithSource()
  // ANTHROPIC_API_KEY env reads are gone — Anthropic API key auth lives in
  // the active /provider profile (`provider: 'anthropic'`, `apiKey: '...'`),
  // so authStatus reflects what /provider knows.
  const oauthAccount = getOauthAccountInfo()
  const subscriptionType = getSubscriptionType()
  const using3P = isUsing3PServices()
  const loggedIn =
    hasToken || apiKeySource !== 'none' || using3P

  // Determine auth method
  let authMethod: string = 'none'
  if (using3P) {
    authMethod = 'third_party'
  } else if (authTokenSource === 'claude.ai') {
    authMethod = 'claude.ai'
  } else if (authTokenSource === 'apiKeyHelper') {
    authMethod = 'api_key_helper'
  } else if (authTokenSource !== 'none') {
    authMethod = 'oauth_token'
  } else if (apiKeySource === 'ANTHROPIC_API_KEY') {
    authMethod = 'api_key'
  } else if (apiKeySource === '/login managed key') {
    authMethod = 'claude.ai'
  }

  if (opts.text) {
    const properties = [
      ...buildAccountProperties(),
      ...buildAPIProviderProperties(),
    ]
    for (const prop of properties) {
      const value =
        typeof prop.value === 'string'
          ? prop.value
          : Array.isArray(prop.value)
            ? prop.value.join(', ')
            : null
      if (value === null || value === 'none') {
        continue
      }
      if (prop.label) {
        process.stdout.write(`${prop.label}: ${value}\n`)
      } else {
        process.stdout.write(`${value}\n`)
      }
    }
    if (!loggedIn) {
      process.stdout.write(
        'Not logged in. Run claude auth login to authenticate.\n',
      )
    }
  } else {
    const apiProvider = getAPIProvider()
    const resolvedApiKeySource = apiKeySource !== 'none' ? apiKeySource : null
    const output: Record<string, string | boolean | null> = {
      loggedIn,
      authMethod,
      apiProvider,
    }
    if (resolvedApiKeySource) {
      output.apiKeySource = resolvedApiKeySource
    }
    if (authMethod === 'claude.ai') {
      output.email = oauthAccount?.emailAddress ?? null
      output.orgId = oauthAccount?.organizationUuid ?? null
      output.orgName = oauthAccount?.organizationName ?? null
      output.subscriptionType = subscriptionType ?? null
    }

    process.stdout.write(jsonStringify(output, null, 2) + '\n')
  }
  process.exit(loggedIn ? 0 : 1)
}

export async function authLogout(): Promise<void> {
  try {
    await performLogout({ clearOnboarding: false })
  } catch {
    process.stderr.write('Failed to log out.\n')
    process.exit(1)
  }
  process.stdout.write('Successfully logged out from your Anthropic account.\n')
  process.exit(0)
}
