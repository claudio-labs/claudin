import { logForDebugging } from 'src/shared/debug.js'
import { isBareMode } from 'src/shared/envUtils.js'
import { isENOENT } from 'src/shared/errors.js'
import { getKimiDeviceHeaders } from 'src/providers/oauth/kimiDeviceHeaders.js'
import { logError } from 'src/shared/log.js'
import type { AccountCredentials } from 'src/platform/secureStorage/index.js'
import {
  readAccount,
  readAccountAsync,
  removeAccount,
  writeAccount,
} from 'src/providers/oauth/accountStore.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import {
  asTrimmedString,
  decodeJwtPayload,
  getKimiOAuthClientId,
  KIMI_AUTH_HOST_USER_AGENT,
  KIMI_OAUTH_TOKEN_URL,
} from 'src/providers/oauth/kimiOAuthShared.js'

// Access tokens live only ~900s; refresh 60s ahead of expiry.
const KIMI_TOKEN_REFRESH_SKEW_MS = 60_000
const KIMI_TOKEN_REFRESH_RETRY_COOLDOWN_MS = 60_000

/** `expiresAt` is absolute epoch-ms, persisted from the token's `expires_in`. */
export type KimiCredentialBlob = AccountCredentials['kimiCode'] & {
  /** The /provider profile this login belongs to. */
  profileId: string
}

type KimiTokenRefreshResponse = {
  access_token?: string
  refresh_token?: string
  expires_in?: number
}

// By profile id: two accounts refresh, and fail, on their own.
const inFlightKimiRefreshes = new Map<
  string,
  Promise<{ refreshed: boolean; credentials?: KimiCredentialBlob }>
>()
const inMemoryLastRefreshFailureAt = new Map<string, number>()

// Every Kimi request preflights the credential blob (freshness check) before the
// in-memory expiry test, and on Linux/libsecret each `readAsync()` is a blocking
// `secret-tool` subprocess spawn with no cache of its own. Cache the parsed blob
// in-process for a short TTL so a steady stream of requests doesn't spawn a
// subprocess per request; invalidated on every write (save/clear/refresh). Keyed
// by the profile asked for, so a switch never reads the previous account.
const KIMI_CREDENTIAL_CACHE_TTL_MS = 30_000
const cachedKimiCredentials = new Map<
  string | undefined,
  { blob: KimiCredentialBlob | undefined; expiresAt: number }
>()

/** Drop the in-process credential cache. Exported for tests + explicit resets. */
export function invalidateKimiCredentialCache(): void {
  cachedKimiCredentials.clear()
}

function parseJwtExpiryMs(token: string | undefined): number | undefined {
  if (!token) return undefined
  const exp = decodeJwtPayload(token)?.exp
  return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : undefined
}

function normalizeKimiCredentialBlob(
  value: unknown,
): KimiCredentialBlob | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const accessToken = asTrimmedString(record.accessToken)
  const profileId = asTrimmedString(record.profileId)
  if (!accessToken || !profileId) return undefined

  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined

  return {
    accessToken,
    refreshToken: asTrimmedString(record.refreshToken),
    profileId,
    expiresAt: num(record.expiresAt),
    lastRefreshAt: num(record.lastRefreshAt),
    lastRefreshFailureAt: num(record.lastRefreshFailureAt),
  }
}

function shouldRefreshKimiToken(blob: KimiCredentialBlob): boolean {
  const expiresAt = blob.expiresAt ?? parseJwtExpiryMs(blob.accessToken)
  if (expiresAt === undefined) return false
  return expiresAt <= Date.now() + KIMI_TOKEN_REFRESH_SKEW_MS
}

function isWithinRefreshFailureCooldown(
  blob: KimiCredentialBlob,
  now = Date.now(),
): boolean {
  const lastRefreshFailureAt = Math.max(
    blob.lastRefreshFailureAt ?? 0,
    inMemoryLastRefreshFailureAt.get(blob.profileId) ?? 0,
  )
  if (!lastRefreshFailureAt) return false
  return now - lastRefreshFailureAt < KIMI_TOKEN_REFRESH_RETRY_COOLDOWN_MS
}

function getRefreshErrorMessage(status: number, bodyText: string): string {
  if (!bodyText.trim()) {
    return `Kimi token refresh failed with status ${status}.`
  }
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>
    const message =
      asTrimmedString(parsed.error_description) ??
      asTrimmedString(parsed.error) ??
      bodyText.trim()
    return `Kimi token refresh failed with status ${status}: ${message}`
  } catch {
    return `Kimi token refresh failed with status ${status}: ${bodyText.trim()}`
  }
}

/** The profile's Kimi Code login; the active profile's when none is named. */
export function readKimiCredentials(
  profileId?: string,
): KimiCredentialBlob | undefined {
  if (isBareMode()) return undefined
  try {
    return normalizeKimiCredentialBlob(readAccount('kimiCode', profileId))
  } catch (e) {
    if (!isENOENT(e)) logError(e)
    return undefined
  }
}

export async function readKimiCredentialsAsync(
  profileId = tryGetActiveProvider()?.profileId,
): Promise<KimiCredentialBlob | undefined> {
  if (isBareMode()) return undefined
  const now = Date.now()
  const cached = cachedKimiCredentials.get(profileId)
  if (cached && cached.expiresAt > now) {
    return cached.blob
  }
  try {
    const blob = normalizeKimiCredentialBlob(
      await readAccountAsync('kimiCode', profileId),
    )
    cachedKimiCredentials.set(profileId, { blob, expiresAt: now + KIMI_CREDENTIAL_CACHE_TTL_MS })
    return blob
  } catch (e) {
    if (!isENOENT(e)) logError(e)
    return undefined
  }
}

export function saveKimiCredentials(
  credentials: KimiCredentialBlob,
): { success: boolean; warning?: string } {
  if (isBareMode()) {
    return { success: false, warning: 'Bare mode: secure storage is disabled.' }
  }
  const normalized = normalizeKimiCredentialBlob(credentials)
  if (!normalized) {
    return { success: false, warning: 'Kimi credentials are incomplete.' }
  }
  const result = writeAccount('kimiCode', {
    ...normalized,
    lastRefreshAt: normalized.lastRefreshAt ?? Date.now(),
  })
  invalidateKimiCredentialCache()
  if (result.success) {
    // The stored blob carries the failure time from here on.
    inMemoryLastRefreshFailureAt.delete(normalized.profileId)
  }
  return result
}

function persistKimiRefreshFailure(
  credentials: KimiCredentialBlob,
  occurredAt: number,
): void {
  const result = saveKimiCredentials({
    ...credentials,
    lastRefreshFailureAt: occurredAt,
  })
  if (!result.success) {
    inMemoryLastRefreshFailureAt.set(credentials.profileId, occurredAt)
  }
}

export function clearKimiCredentials(profileId: string): { success: boolean; warning?: string } {
  if (isBareMode()) return { success: true }
  const result = removeAccount('kimiCode', profileId)
  invalidateKimiCredentialCache()
  if (result.success) {
    inMemoryLastRefreshFailureAt.delete(profileId)
  } else {
    const cause = result.warning ?? 'secure storage update failed'
    logError(`clearKimiCredentials: failed to remove Kimi entry (${cause})`)
    return { success: false, warning: cause }
  }
  return result
}

export async function refreshKimiAccessTokenIfNeeded(options?: {
  force?: boolean
  /** Whose login to refresh; the active profile's when unnamed. */
  profileId?: string
}): Promise<{ refreshed: boolean; credentials?: KimiCredentialBlob }> {
  if (isBareMode()) return { refreshed: false }

  const current = await readKimiCredentialsAsync(options?.profileId)
  if (!current) return { refreshed: false }
  if (!current.refreshToken) return { refreshed: false, credentials: current }

  if (!options?.force && !shouldRefreshKimiToken(current)) {
    return { refreshed: false, credentials: current }
  }
  // On a forced refresh (withRetry's 401 recovery) bypass the cooldown — a
  // server-side 401 means the stored token is dead regardless of a recent
  // failure, and we owe the user one fresh attempt before a re-login.
  if (!options?.force && isWithinRefreshFailureCooldown(current)) {
    return { refreshed: false, credentials: current }
  }

  const { profileId } = current
  const inFlight = inFlightKimiRefreshes.get(profileId)
  if (inFlight) return inFlight

  const refresh = (async () => {
    const refreshAttemptedAt = Date.now()
    try {
      const response = await fetch(KIMI_OAUTH_TOKEN_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'User-Agent': KIMI_AUTH_HOST_USER_AGENT,
          ...(await getKimiDeviceHeaders()),
        },
        body: new URLSearchParams({
          client_id: getKimiOAuthClientId(),
          grant_type: 'refresh_token',
          refresh_token: current.refreshToken!,
        }),
        signal: AbortSignal.timeout(15_000),
      })

      if (!response.ok) {
        const bodyText = await response.text().catch(() => '')
        throw new Error(getRefreshErrorMessage(response.status, bodyText))
      }

      const payload = (await response.json()) as KimiTokenRefreshResponse
      const accessToken = asTrimmedString(payload.access_token)
      if (!accessToken) {
        throw new Error('Kimi token refresh succeeded without a new access token.')
      }
      const expiresInSec =
        typeof payload.expires_in === 'number' &&
        Number.isFinite(payload.expires_in) &&
        payload.expires_in > 0
          ? payload.expires_in
          : 900
      const next: KimiCredentialBlob = {
        accessToken,
        refreshToken:
          asTrimmedString(payload.refresh_token) ?? current.refreshToken,
        profileId,
        expiresAt: Date.now() + expiresInSec * 1000,
        lastRefreshAt: Date.now(),
      }

      const saveResult = saveKimiCredentials(next)
      if (!saveResult.success) {
        logForDebugging(
          `[kimi] token refresh succeeded but credentials could not be saved: ${saveResult.warning ?? 'unknown error'}`,
          { level: 'warn' },
        )
      }
      return { refreshed: true, credentials: next }
    } catch (error) {
      persistKimiRefreshFailure(current, refreshAttemptedAt)
      throw error
    } finally {
      inFlightKimiRefreshes.delete(profileId)
    }
  })()
  inFlightKimiRefreshes.set(profileId, refresh)

  return refresh
}
