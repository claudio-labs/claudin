/**
 * The Z.ai Coding Plan session in secure storage (`zaiCodingPlan`), and the refresh
 * that keeps its access token fresh.
 *
 * The login's own Z.ai token lasts an hour and has no refresh token, so the session
 * keeps what outlives it: the 180-day business token, the key it mints from, and the
 * current ~5 h access token. Two minutes before that runs out (ZCode's margin) a new
 * one is minted. A 401 there means the business token is dead and the user logs in
 * again; a 404 means the key was deleted, so it is looked up (or created) once more.
 */

import { getSecureStorage } from 'src/platform/secureStorage/index.js'
import {
  mintZaiAccessToken,
  resolveZaiProjectKey,
  ZaiRequestError,
  type ZaiSession,
} from 'src/providers/oauth/zaiOAuth.js'
import { asTrimmedString } from 'src/providers/oauth/zaiOAuthShared.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isBareMode } from 'src/shared/envUtils.js'
import { isENOENT } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'

export const ZAI_STORAGE_KEY = 'zaiCodingPlan' as const
const ZAI_TOKEN_REFRESH_SKEW_MS = 120_000
// Each request reads the session; on Linux a secure-storage read spawns `secret-tool`.
const ZAI_CREDENTIAL_CACHE_TTL_MS = 30_000

export type ZaiCredentialBlob = ZaiSession & {
  profileId?: string
  lastRefreshAt?: number
}

/** The business token is gone (expired or revoked): only a new login helps. */
export class ZaiSessionExpiredError extends Error {
  constructor() {
    super('The Z.ai login has expired. Run /provider and log in with Z.ai again.')
    this.name = 'ZaiSessionExpiredError'
  }
}

let inFlightZaiRefresh: Promise<{ refreshed: boolean; credentials?: ZaiCredentialBlob }> | null = null
let cachedZaiCredentials: { blob: ZaiCredentialBlob | undefined; expiresAt: number } | null = null

/** Drop the in-process session cache. Exported for tests + explicit resets. */
export function invalidateZaiCredentialCache(): void {
  cachedZaiCredentials = null
}

function getZaiSecureStorage() {
  return getSecureStorage({ allowPlainTextFallback: true })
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
  if (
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
    profileId: asTrimmedString(record.profileId),
    lastRefreshAt: num(record.lastRefreshAt),
  }
}

export function readZaiCredentials(): ZaiCredentialBlob | undefined {
  if (isBareMode()) return undefined
  try {
    return normalizeZaiCredentialBlob(getZaiSecureStorage().read()?.[ZAI_STORAGE_KEY])
  } catch (e) {
    if (!isENOENT(e)) logError(e)
    return undefined
  }
}

export async function readZaiCredentialsAsync(): Promise<ZaiCredentialBlob | undefined> {
  if (isBareMode()) return undefined
  const now = Date.now()
  if (cachedZaiCredentials && cachedZaiCredentials.expiresAt > now) {
    return cachedZaiCredentials.blob
  }
  try {
    const data = await getZaiSecureStorage().readAsync()
    const blob = normalizeZaiCredentialBlob(data?.[ZAI_STORAGE_KEY])
    cachedZaiCredentials = { blob, expiresAt: now + ZAI_CREDENTIAL_CACHE_TTL_MS }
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
  const secureStorage = getZaiSecureStorage()
  const previous = secureStorage.read() || {}
  const previousZai = normalizeZaiCredentialBlob(previous[ZAI_STORAGE_KEY])
  const result = secureStorage.update({
    ...previous,
    [ZAI_STORAGE_KEY]: {
      ...normalized,
      profileId: normalized.profileId ?? previousZai?.profileId,
      lastRefreshAt: normalized.lastRefreshAt ?? Date.now(),
    },
  })
  invalidateZaiCredentialCache()
  return result
}

export function clearZaiCredentials(): { success: boolean; warning?: string } {
  if (isBareMode()) return { success: true }
  const secureStorage = getZaiSecureStorage()
  const next = { ...(secureStorage.read() || {}) }
  delete next[ZAI_STORAGE_KEY]
  const result = secureStorage.update(next)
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
  fetchImpl?: typeof fetch
}): Promise<{ refreshed: boolean; credentials?: ZaiCredentialBlob }> {
  if (isBareMode()) return { refreshed: false }
  const current = await readZaiCredentialsAsync()
  if (!current) return { refreshed: false }
  if (current.businessExpiresAt <= Date.now()) throw new ZaiSessionExpiredError()
  if (!options?.force && current.expiresAt > Date.now() + ZAI_TOKEN_REFRESH_SKEW_MS) {
    return { refreshed: false, credentials: current }
  }
  if (inFlightZaiRefresh) return inFlightZaiRefresh

  inFlightZaiRefresh = (async () => {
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
      inFlightZaiRefresh = null
    }
  })()
  return inFlightZaiRefresh
}
