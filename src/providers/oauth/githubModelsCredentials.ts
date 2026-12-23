import { tryGetActiveProvider, type ResolvedProvider } from 'src/providers/presets/activeProvider.js'
import { isBareMode } from 'src/shared/envUtils.js'
import type { AccountCredentials } from 'src/platform/secureStorage/index.js'
import {
  readAccount,
  removeAccount,
  writeAccount,
} from 'src/providers/oauth/accountStore.js'
import { exchangeForCopilotToken } from 'src/platform/github/deviceFlow.js'
import { getProviderProfiles, updateProviderProfile } from 'src/providers/presets/providerProfiles.js'

export const GITHUB_MODELS_HYDRATED_ENV_MARKER =
  'CLAUDE_CODE_GITHUB_TOKEN_HYDRATED' as const

// Single-flight dedup by profile id: concurrent callers share the same
// in-flight refresh, and two accounts refresh on their own.
const inFlightGithubRefreshes = new Map<string, Promise<boolean>>()

export type GithubModelsCredentialBlob = AccountCredentials['githubModels'] & {
  /** The /provider profile this sign-in belongs to. */
  profileId: string
}

type GithubTokenStatus = 'valid' | 'expired' | 'invalid_format'

function checkGithubTokenStatus(token: string): GithubTokenStatus {
  const expMatch = token.match(/exp=(\d+)/)
  if (expMatch) {
    const expSeconds = Number(expMatch[1])
    if (!Number.isNaN(expSeconds)) {
      return Date.now() >= expSeconds * 1000 ? 'expired' : 'valid'
    }
  }

  const parts = token.split('.')
  const looksLikeJwt =
    parts.length === 3 && parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))
  if (looksLikeJwt) {
    try {
      const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/')
      const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4)
      const json = Buffer.from(padded, 'base64').toString('utf8')
      const parsed = JSON.parse(json)
      if (parsed && typeof parsed === 'object' && parsed.exp) {
        return Date.now() >= (parsed.exp as number) * 1000 ? 'expired' : 'valid'
      }
    } catch {
      return 'invalid_format'
    }
  }

  return 'invalid_format'
}

/** The profile's Copilot sign-in; the active profile's when none is named. */
export function readGithubModelsCredentials(
  profileId?: string,
): GithubModelsCredentialBlob | undefined {
  if (isBareMode()) return undefined
  try {
    const record = readAccount('githubModels', profileId)
    if (!record) return undefined
    const text = (value: unknown): string | undefined =>
      typeof value === 'string' && value.trim() ? value.trim() : undefined
    return {
      profileId: record.profileId,
      accessToken: text(record.accessToken) ?? '',
      oauthAccessToken: text(record.oauthAccessToken),
      enterpriseDomain: text(record.enterpriseDomain),
    }
  } catch {
    return undefined
  }
}

export function readGithubModelsToken(profileId?: string): string | undefined {
  return readGithubModelsCredentials(profileId)?.accessToken || undefined
}

/**
 * Backwards-compat shim. The GitHub Copilot transport now reads the access
 * token directly from `profile.extras.githubToken`, so there's no token to
 * "hydrate" — keep the marker bookkeeping so consumers gating on it still see
 * a stable signal that the secure-storage token was visible at startup.
 */
export function hydrateGithubModelsTokenFromSecureStorage(): void {
  if (tryGetActiveProvider()?.transport !== 'github_copilot') return
  if (isBareMode()) return
  if (readGithubModelsToken()) {
    return
  }
}

/**
 * Startup auto-refresh for GitHub Models mode.
 *
 * If a stored Copilot token is expired/invalid and an OAuth token is present,
 * exchange the OAuth token for a fresh Copilot token and persist it.
 */
export async function refreshGithubModelsTokenIfNeeded(
  profile: ResolvedProvider | null = tryGetActiveProvider(),
): Promise<boolean> {
  if (profile?.transport !== 'github_copilot') {
    return false
  }
  if (isBareMode()) {
    return false
  }

  const current = readGithubModelsCredentials(profile.profileId)
  if (!current) {
    return false
  }

  // Single-flight dedup: if a refresh is already in flight, return the
  // same promise so concurrent callers don't fire duplicate HTTP requests.
  const { profileId } = current
  const inFlight = inFlightGithubRefreshes.get(profileId)
  if (inFlight) {
    return inFlight
  }

  const refresh = (async () => {
    try {
      const { accessToken, oauthAccessToken, enterpriseDomain } = current
      const status = accessToken ? checkGithubTokenStatus(accessToken) : 'expired'
      if (status === 'valid') {
        return false
      }

      if (!oauthAccessToken) {
        return false
      }

      const refreshed = await exchangeForCopilotToken(oauthAccessToken, {
        domain: enterpriseDomain,
      })
      const saved = saveGithubModelsToken(profileId, refreshed.token, oauthAccessToken, enterpriseDomain)
      if (!saved.success) {
        return false
      }

      // The shim reads the token from the profile. Every profile on this
      // account gets the fresh one: the one asking, and any other still
      // holding the token it replaces.
      for (const copilotProfile of getProviderProfiles()) {
        const heldToken = copilotProfile.extras?.githubToken
        if (heldToken === undefined) continue
        if (copilotProfile.id !== profile.profileId && heldToken !== accessToken) continue
        updateProviderProfile(copilotProfile.id, {
          provider: 'openai',
          name: copilotProfile.name,
          baseUrl: copilotProfile.baseUrl,
          model: copilotProfile.model,
          apiKey: refreshed.token,
          extras: { ...copilotProfile.extras, githubToken: refreshed.token },
        })
      }

      return true
    } catch {
      return false
    } finally {
      inFlightGithubRefreshes.delete(profileId)
    }
  })()
  inFlightGithubRefreshes.set(profileId, refresh)

  return refresh
}

export function saveGithubModelsToken(
  profileId: string,
  token: string,
  oauthToken?: string,
  enterpriseDomain?: string,
): {
  success: boolean
  warning?: string
} {
  if (isBareMode()) {
    return { success: false, warning: 'Bare mode: secure storage is disabled.' }
  }
  const trimmed = token.trim()
  if (!trimmed) {
    return { success: false, warning: 'Token is empty.' }
  }
  const stored = readGithubModelsCredentials(profileId)
  // A profile with no sign-in yet reads the only other one there is.
  const previous = stored?.profileId === profileId ? stored : undefined
  const oauthTrimmed = oauthToken?.trim()
  // The domain travels with the OAuth token it belongs to: set it when a
  // fresh OAuth token is provided (undefined = github.com), preserve it
  // when only the Copilot token is being rotated.
  const domain =
    enterpriseDomain?.trim() || (oauthTrimmed ? undefined : previous?.enterpriseDomain)
  const oauthAccessToken = oauthTrimmed || previous?.oauthAccessToken
  return writeAccount('githubModels', {
    profileId,
    accessToken: trimmed,
    ...(oauthAccessToken && { oauthAccessToken }),
    ...(domain && { enterpriseDomain: domain }),
  })
}

export function clearGithubModelsToken(profileId: string): { success: boolean; warning?: string } {
  if (isBareMode()) {
    return { success: true }
  }
  return removeAccount('githubModels', profileId)
}
