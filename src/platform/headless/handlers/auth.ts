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
} from 'src/providers/oauth/client.js'
import { clearAnthropicLogin, saveAnthropicLogin } from 'src/providers/oauth/anthropicCredentials.js'
import { anthropicSignInProfile, findAnthropicSignInProfile } from 'src/providers/oauth/anthropicSignIn.js'
import { getOauthProfileFromOauthToken } from 'src/providers/oauth/getOauthProfile.js'
import { OAuthService } from 'src/providers/oauth/index.js'
import type { OAuthProfileResponse, OAuthTokens } from 'src/providers/oauth/types.js'
import {
  consoleKeyOwner,
  getAnthropicApiKeyWithSource,
  getAuthTokenSource,
  getClaudeAIOAuthTokens,
  getOauthAccountInfo,
  getSubscriptionType,
  isUsing3PServices,
  removeApiKey,
  validateNewLoginOrg,
} from 'src/providers/auth/auth.js'
import { clearBetasCaches } from 'src/providers/transport/betas.js'
import { type AccountInfo, saveGlobalConfig } from 'src/platform/config/config.js'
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

/** Whose sign-in it is, as the profile endpoint says, else as the token exchange did. */
function accountOf(profile: OAuthProfileResponse | undefined, tokens: OAuthTokens): AccountInfo | undefined {
  const { account, organization } = profile ?? {}
  if (account) {
    return {
      accountUuid: account.uuid,
      emailAddress: account.email ?? account.email_address ?? '',
      organizationUuid: organization?.uuid,
      displayName: account.display_name || undefined,
      hasExtraUsageEnabled: organization?.has_extra_usage_enabled ?? undefined,
      billingType: organization?.billing_type ?? undefined,
      subscriptionCreatedAt: organization?.subscription_created_at ?? undefined,
      accountCreatedAt: account.created_at,
    }
  }
  return (
    tokens.tokenAccount && {
      accountUuid: tokens.tokenAccount.uuid,
      emailAddress: tokens.tokenAccount.emailAddress,
      organizationUuid: tokens.tokenAccount.organizationUuid,
    }
  )
}

/** One write replaces the profile's old login, so when it fails that one is still there. */
async function saveClaudeAiSignIn(
  tokens: OAuthTokens,
  profileId: string,
  account: AccountInfo | undefined,
): Promise<void> {
  // Asked before the login is there: who runs on the key can depend on it.
  const keyOwner = consoleKeyOwner()
  const { accessToken, refreshToken, expiresAt, scopes, subscriptionType, rateLimitTier } = tokens
  const saved = saveAnthropicLogin({
    profileId,
    accessToken,
    refreshToken,
    expiresAt,
    scopes,
    subscriptionType,
    rateLimitTier,
    account,
  })
  if (!saved.success) {
    throw new Error(`The login could not be saved: ${saved.warning ?? 'secure storage update failed'}`)
  }
  if (keyOwner === undefined || keyOwner === profileId) await removeApiKey()
}

/** The key comes first: when it cannot be created, the profile keeps what it had. */
async function saveConsoleSignIn(
  tokens: OAuthTokens,
  profileId: string,
  account: AccountInfo | undefined,
): Promise<void> {
  const apiKey = await createAndStoreApiKey(tokens.accessToken, profileId)
  if (!apiKey) {
    throw new Error(
      'Unable to create API key. The server accepted the request but did not return a key.',
    )
  }
  clearAnthropicLogin(profileId)
  // It stores a key and no login: its account goes in the global config.
  saveGlobalConfig(current => ({ ...current, oauthAccount: account }))
}

/**
 * Shared post-token-acquisition logic. Saves tokens, fetches profile/roles,
 * and sets up the local auth state. The rest of secure storage stays as it is:
 * the other accounts, the MCP logins and the plugin secrets share that item.
 *
 * `profileId` is the /provider profile the sign-in is for, by default the
 * Anthropic account in use. Returns the profile signed in to. When it throws,
 * that profile still has the login it had: left without one it would run on
 * another account's.
 */
export async function installOAuthTokens(
  tokens: OAuthTokens,
  { profileId = anthropicSignInProfile().id }: { profileId?: string } = {},
): Promise<string> {
  const isClaudeAi = shouldUseClaudeAIAuth(tokens.scopes)
  const keyOwner = isClaudeAi ? undefined : consoleKeyOwner()
  if (keyOwner !== undefined && keyOwner !== profileId) {
    throw new Error(
      'Another provider profile is signed in to the Anthropic Console, and only one can be. Sign in again to that one, or add this account with an API key.',
    )
  }

  // Reuse pre-fetched profile if available, otherwise fetch fresh
  const profile =
    tokens.profile ?? (await getOauthProfileFromOauthToken(tokens.accessToken))
  const account = accountOf(profile, tokens)
  await (isClaudeAi ? saveClaudeAiSignIn : saveConsoleSignIn)(tokens, profileId, account)

  // Roles and first-token-date may fail for limited-scope tokens (e.g.
  // inference-only from setup-token). They're not required for core auth.
  await fetchAndStoreUserRoles(tokens.accessToken, isClaudeAi ? profileId : undefined).catch(err =>
    logForDebugging(String(err), { level: 'error' }),
  )
  if (isClaudeAi) {
    await fetchAndStoreClaudeCodeFirstTokenDate().catch(err =>
      logForDebugging(String(err), { level: 'error' }),
    )
  }

  await clearAuthRelatedCaches()
  return profileId
}

/** installOAuthTokens for the logins a person makes: one of an organization this machine does not allow is not saved. */
export async function installAllowedOAuthTokens(
  tokens: OAuthTokens,
  options?: { profileId?: string },
): Promise<string> {
  if (shouldUseClaudeAIAuth(tokens.scopes)) {
    const orgResult = await validateNewLoginOrg(tokens.accessToken)
    if (!orgResult.valid) throw new Error(orgResult.message)
  }
  return installOAuthTokens(tokens, options)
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
      // Refused before the exchange, which can spend the refresh token.
      findAnthropicSignInProfile()
      const tokens = await refreshOAuthToken(envRefreshToken, { scopes })
      await installAllowedOAuthTokens(tokens)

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
    // Refused before the browser opens, not after the person signed in.
    findAnthropicSignInProfile()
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

    await installAllowedOAuthTokens(result)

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
