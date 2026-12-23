/**
 * The Z.ai Coding Plan session of a profile (accountStore.ts), and the refresh
 * that keeps its access token fresh.
 *
 * The login's own Z.ai token lasts an hour and has no refresh token, so the session
 * keeps what outlives it: the 180-day business token, the key it mints from, and the
 * current ~5 h access token. Two minutes before that runs out (ZCode's margin) a new
 * one is minted. A 401 there means the business token is dead and the user logs in
 * again; a 404 means the key was deleted, so it is looked up (or created) once more.
 */

import {
  readAccount,
  readAccountAsync,
  removeAccount,
  writeAccount,
} from 'src/providers/oauth/accountStore.js'
import {
  mintZaiAccessToken,
  resolveZaiProjectKey,
  ZaiRequestError,
  type ZaiSession,
} from 'src/providers/oauth/zaiOAuth.js'
import { asTrimmedString } from 'src/providers/oauth/zaiOAuthShared.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isBareMode } from 'src/shared/envUtils.js'
import { isENOENT } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'

const ZAI_TOKEN_REFRESH_SKEW_MS = 120_000
// Each request reads the session; on Linux a secure-storage read spawns `secret-tool`.
const ZAI_CREDENTIAL_CACHE_TTL_MS = 30_000

export type ZaiCredentialBlob = ZaiSession & {
  /** The /provider profile this login belongs to. */
  profileId: string
  lastRefreshAt?: number
}

/** The business token is gone (expired or revoked): only a new login helps. */
export class ZaiSessionExpiredError extends Error {
  constructor() {
    super('The Z.ai login has expired. Run /provider and log in with Z.ai again.')
    this.name = 'ZaiSessionExpiredError'
  }
}

// By profile id: two accounts refresh on their own. The cache is keyed by the
// profile asked for, so a switch never reads the previous account.
const inFlightZaiRefreshes = new Map<string, Promise<{ refreshed: boolean; credentials?: ZaiCredentialBlob }>>()
const cachedZaiCredentials = new Map<string | undefined, { blob: ZaiCredentialBlob | undefined; expiresAt: number }>()

/** Drop the in-process session cache. Exported for tests + explicit resets. */
export function invalidateZaiCredentialCache(): void {
  cachedZaiCredentials.clear()
}

function normalizeZaiCredentialBlob(value: unknown): ZaiCredentialBlob | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined
  const businessToken = asTrimmedString(record.businessToken)
  const organizationId = asTrimmedString(record.organizationId)
  const projectId = asTrimmedString(record.projectId)
  const apiKeyId = asTrimmedString(record.apiKeyId)
  const accessToken = asTrimmedString(record.accessToken)
  const businessExpiresAt = num(record.businessExpiresAt)
  const expiresAt = num(record.expiresAt)
  const profileId = asTrimmedString(record.profileId)
  if (
    !profileId ||
    !businessToken ||
    !organizationId ||
    !projectId ||
    !apiKeyId ||
    !accessToken ||
    businessExpiresAt === undefined ||
    expiresAt === undefined
  ) {
    return undefined
  }
  return {
    businessToken,
    businessExpiresAt,
    organizationId,
    projectId,
    apiKeyId,
    accessToken,
    expiresAt,
    userId: asTrimmedString(record.userId),
    email: asTrimmedString(record.email),
    profileId,
    lastRefreshAt: num(record.lastRefreshAt),
  }
}

/** The profile's Z.ai session; the active profile's when none is named. */
export function readZaiCredentials(profileId?: string): ZaiCredentialBlob | undefined {
  if (isBareMode()) return undefined
  try {
    return normalizeZaiCredentialBlob(readAccount('zaiCodingPlan', profileId))
  } catch (e) {
    if (!isENOENT(e)) logError(e)
    return undefined
  }
}

export async function readZaiCredentialsAsync(
  profileId = tryGetActiveProvider()?.profileId,
): Promise<ZaiCredentialBlob | undefined> {
  if (isBareMode()) return undefined
  const now = Date.now()
  const cached = cachedZaiCredentials.get(profileId)
  if (cached && cached.expiresAt > now) {
    return cached.blob
  }
  try {
    const blob = normalizeZaiCredentialBlob(await readAccountAsync('zaiCodingPlan', profileId))
    cachedZaiCredentials.set(profileId, { blob, expiresAt: now + ZAI_CREDENTIAL_CACHE_TTL_MS })
    return blob
  } catch (e) {
    if (!isENOENT(e)) logError(e)
    return undefined
  }
}

export function saveZaiCredentials(credentials: ZaiCredentialBlob): { success: boolean; warning?: string } {
  if (isBareMode()) {
    return { success: false, warning: 'Bare mode: secure storage is disabled.' }
  }
  const normalized = normalizeZaiCredentialBlob(credentials)
  if (!normalized) {
    return { success: false, warning: 'The Z.ai session is incomplete.' }
  }
  const result = writeAccount('zaiCodingPlan', {
    ...normalized,
    lastRefreshAt: normalized.lastRefreshAt ?? Date.now(),
  })
  invalidateZaiCredentialCache()
  return result
}

export function clearZaiCredentials(profileId: string): { success: boolean; warning?: string } {
  if (isBareMode()) return { success: true }
  const result = removeAccount('zaiCodingPlan', profileId)
  invalidateZaiCredentialCache()
  if (!result.success) {
    const cause = result.warning ?? 'secure storage update failed'
    logError(`clearZaiCredentials: failed to remove the Z.ai entry (${cause})`)
    return { success: false, warning: cause }
  }
  return result
}

async function mintForSession(
  current: ZaiCredentialBlob,
  fetchImpl: typeof fetch | undefined,
): Promise<ZaiCredentialBlob> {
  let key = { organizationId: current.organizationId, projectId: current.projectId, apiKeyId: current.apiKeyId }
  try {
    const access = await mintZaiAccessToken(current.businessToken, key, { fetchImpl }).catch(async error => {
      if (!(error instanceof ZaiRequestError) || error.status !== 404) throw error
      // The key is gone: find (or create) it again, once.
      key = await resolveZaiProjectKey(current.businessToken, { fetchImpl })
      return mintZaiAccessToken(current.businessToken, key, { fetchImpl })
    })
    return { ...current, ...key, accessToken: access.token, expiresAt: access.expiresAt, lastRefreshAt: Date.now() }
  } catch (error) {
    if (error instanceof ZaiRequestError && error.status === 401) throw new ZaiSessionExpiredError()
    throw error
  }
}

/**
 * Mint a new access token when the stored one is within two minutes of expiry, or
 * always on `force` (withRetry's 401 recovery). No session → `{refreshed: false}`, so
 * a static-key Z.ai profile's 401 keeps the generic handling.
 */
export async function refreshZaiAccessTokenIfNeeded(options?: {
  force?: boolean
  /** Whose session to refresh; the active profile's when unnamed. */
  profileId?: string
  fetchImpl?: typeof fetch
}): Promise<{ refreshed: boolean; credentials?: ZaiCredentialBlob }> {
  if (isBareMode()) return { refreshed: false }
  const current = await readZaiCredentialsAsync(options?.profileId)
  if (!current) return { refreshed: false }
  if (current.businessExpiresAt <= Date.now()) throw new ZaiSessionExpiredError()
  if (!options?.force && current.expiresAt > Date.now() + ZAI_TOKEN_REFRESH_SKEW_MS) {
    return { refreshed: false, credentials: current }
  }
  const { profileId } = current
  const inFlight = inFlightZaiRefreshes.get(profileId)
  if (inFlight) return inFlight

  const refresh = (async () => {
    try {
      const next = await mintForSession(current, options?.fetchImpl)
      const saved = saveZaiCredentials(next)
      if (!saved.success) {
        logForDebugging(
          `[zai] access token minted but the session could not be saved: ${saved.warning ?? 'unknown error'}`,
          { level: 'warn' },
        )
      }
      return { refreshed: true, credentials: next }
    } finally {
      inFlightZaiRefreshes.delete(profileId)
    }
  })()
  inFlightZaiRefreshes.set(profileId, refresh)
  return refresh
}
