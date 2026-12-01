/**
 * The Antigravity login in secure storage (`antigravity`): the Google tokens,
 * the account's e-mail, and the Code Assist project and tier `loadCodeAssist`
 * named. Refresh mirrors xaiCredentials.ts — refreshed a minute before
 * expiry, one refresh in flight, a minute's cooldown after a failure that
 * `{ force: true }` (a 401) skips — over the agy HTTP client with Go's
 * oauth2 request shape.
 *
 * A sign-in replaces the login whole (`replaceAntigravityLogin`); a refresh
 * merges over it (`saveAntigravityCredentials`). Replacing or clearing it
 * moves the login epoch, which drops the account codeAssist.ts holds.
 * A refresh writes only into the login it was started for: a sign-in or a
 * sign-out while its request is out (here or in another process) changes the
 * stored refresh token, and the stored login is then kept and handed back.
 * A refresh uses the OAuth client the login's profile keeps, the env pair
 * only as the fallback (antigravityOAuthShared.ts).
 */
import { getSecureStorage } from 'src/platform/secureStorage/index.js'
import {
  ANTIGRAVITY_OAUTH_TOKEN_URL,
  ANTIGRAVITY_OAUTH_USER_AGENT,
  asTrimmedString,
  goFormBody,
  googleTokenErrorMessage,
  resolveAntigravityOAuthClient,
  type GoogleTokenResponse,
} from 'src/providers/oauth/antigravityOAuthShared.js'
import { getProviderProfiles } from 'src/providers/presets/providerProfiles.js'
import { antigravityFetch } from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isBareMode } from 'src/shared/envUtils.js'
import { ClaudeError, isENOENT } from 'src/shared/errors.js'
import { logError } from 'src/shared/log.js'

export const ANTIGRAVITY_STORAGE_KEY = 'antigravity' as const
const REFRESH_SKEW_MS = 60_000
const REFRESH_RETRY_COOLDOWN_MS = 60_000
const DEFAULT_EXPIRES_IN_SEC = 3600

export type AntigravityCredentialBlob = {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  email?: string
  project?: string
  tierId?: string
  tierName?: string
  /** The /provider profile this login belongs to. */
  profileId?: string
  lastRefreshAt?: number
  lastRefreshFailureAt?: number
}

export type AntigravityRefreshResult = { refreshed: boolean; credentials?: AntigravityCredentialBlob }

/** The token endpoint's error answer, with its status: a 4xx turns the login down, a 5xx or a 429 does not. */
export class AntigravityTokenRefreshError extends ClaudeError {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

let inFlightRefresh: Promise<AntigravityRefreshResult> | null = null
let inMemoryLastRefreshFailureAt: number | null = null
let loginEpoch = 0

/** Moves each time this process replaces or clears the login. */
export function getAntigravityLoginEpoch(): number {
  return loginEpoch
}

function storage() {
  return getSecureStorage({ allowPlainTextFallback: true })
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function normalize(value: unknown): AntigravityCredentialBlob | undefined {
  if (!value || typeof value !== 'object') return undefined
  const record = value as Record<string, unknown>
  const accessToken = asTrimmedString(record.accessToken)
  if (!accessToken) return undefined
  const blob: AntigravityCredentialBlob = { accessToken }
  for (const key of ['refreshToken', 'email', 'project', 'tierId', 'tierName', 'profileId'] as const) {
    const text = asTrimmedString(record[key])
    if (text) blob[key] = text
  }
  for (const key of ['expiresAt', 'lastRefreshAt', 'lastRefreshFailureAt'] as const) {
    const number = finite(record[key])
    if (number !== undefined) blob[key] = number
  }
  return blob
}

export function readAntigravityCredentials(): AntigravityCredentialBlob | undefined {
  if (isBareMode()) return undefined
  try {
    return normalize(storage().read()?.[ANTIGRAVITY_STORAGE_KEY])
  } catch (e) {
    if (!isENOENT(e)) logError(e)
    return undefined
  }
}

export async function readAntigravityCredentialsAsync(): Promise<AntigravityCredentialBlob | undefined> {
  if (isBareMode()) return undefined
  try {
    return normalize((await storage().readAsync())?.[ANTIGRAVITY_STORAGE_KEY])
  } catch (e) {
    if (!isENOENT(e)) logError(e)
    return undefined
  }
}

/**
 * Saves the blob over the stored one; the fields it leaves out keep their
 * stored value, except the refresh failure, which only a failed refresh writes.
 */
export function saveAntigravityCredentials(
  credentials: AntigravityCredentialBlob,
): { success: boolean; warning?: string } {
  if (isBareMode()) return { success: false, warning: 'Bare mode: secure storage is disabled.' }
  const normalized = normalize(credentials)
  if (!normalized) return { success: false, warning: 'Antigravity credentials are incomplete.' }
  const store = storage()
  const previous = store.read() || {}
  const stored = normalize(previous[ANTIGRAVITY_STORAGE_KEY])
  const next = {
    ...previous,
    [ANTIGRAVITY_STORAGE_KEY]: {
      ...stored,
      ...normalized,
      lastRefreshAt: normalized.lastRefreshAt ?? Date.now(),
      lastRefreshFailureAt: normalized.lastRefreshFailureAt,
    },
  }
  const result = store.update(next)
  if (result.success) inMemoryLastRefreshFailureAt = normalized.lastRefreshFailureAt ?? null
  return result
}

/**
 * A new sign-in: the stored login is replaced, not merged, so nothing of the
 * previous account survives next to the new tokens. Only the profile it
 * belongs to carries over, so a re-login updates that profile.
 */
export function replaceAntigravityLogin(
  credentials: AntigravityCredentialBlob,
): { success: boolean; warning?: string } {
  if (isBareMode()) return { success: false, warning: 'Bare mode: secure storage is disabled.' }
  const normalized = normalize(credentials)
  if (!normalized) return { success: false, warning: 'Antigravity credentials are incomplete.' }
  const store = storage()
  const previous = store.read() || {}
  const profileId = normalized.profileId ?? normalize(previous[ANTIGRAVITY_STORAGE_KEY])?.profileId
  const result = store.update({
    ...previous,
    [ANTIGRAVITY_STORAGE_KEY]: {
      ...normalized,
      ...(profileId && { profileId }),
      lastRefreshAt: normalized.lastRefreshAt ?? Date.now(),
      lastRefreshFailureAt: undefined,
    },
  })
  if (result.success) {
    inMemoryLastRefreshFailureAt = null
    loginEpoch++
  }
  return result
}

export function clearAntigravityCredentials(): { success: boolean; warning?: string } {
  if (isBareMode()) return { success: true }
  const store = storage()
  const next = { ...(store.read() || {}) }
  delete next[ANTIGRAVITY_STORAGE_KEY]
  const result = store.update(next)
  if (!result.success) {
    const cause = result.warning ?? 'secure storage update failed'
    logError(`clearAntigravityCredentials: failed to remove the Antigravity entry (${cause})`)
    return { success: false, warning: cause }
  }
  inMemoryLastRefreshFailureAt = null
  loginEpoch++
  return result
}

function needsRefresh(blob: AntigravityCredentialBlob, now: number): boolean {
  return blob.expiresAt !== undefined && blob.expiresAt <= now + REFRESH_SKEW_MS
}

function inCooldown(blob: AntigravityCredentialBlob, now: number): boolean {
  const last = Math.max(blob.lastRefreshFailureAt ?? 0, inMemoryLastRefreshFailureAt ?? 0)
  return last > 0 && now - last < REFRESH_RETRY_COOLDOWN_MS
}

function isStoredLogin(blob: AntigravityCredentialBlob): boolean {
  return readAntigravityCredentials()?.refreshToken === blob.refreshToken
}

/** The token response as a blob; the refresh token and account fields carry over from `previous`. */
export function credentialsFromTokenResponse(
  payload: GoogleTokenResponse,
  previous: Partial<AntigravityCredentialBlob> = {},
  now = Date.now(),
): AntigravityCredentialBlob {
  const accessToken = asTrimmedString(payload.access_token)
  if (!accessToken) throw new Error('Antigravity sign-in returned no access token.')
  const expiresIn = finite(payload.expires_in)
  return {
    ...previous,
    accessToken,
    refreshToken: asTrimmedString(payload.refresh_token) ?? previous.refreshToken,
    expiresAt: now + (expiresIn && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_SEC) * 1000,
    lastRefreshAt: now,
    lastRefreshFailureAt: undefined,
  }
}

async function requestRefresh(refreshToken: string, profileId?: string): Promise<GoogleTokenResponse> {
  const extras = profileId ? getProviderProfiles().find(profile => profile.id === profileId)?.extras : undefined
  const { clientId, clientSecret } = resolveAntigravityOAuthClient({ extras })
  const response = await antigravityFetch({
    method: 'POST',
    url: ANTIGRAVITY_OAUTH_TOKEN_URL,
    userAgent: ANTIGRAVITY_OAUTH_USER_AGENT,
    contentType: 'application/x-www-form-urlencoded',
    body: goFormBody({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    }),
    signal: AbortSignal.timeout(15_000),
  })
  const text = await response.text()
  if (!response.ok) throw new AntigravityTokenRefreshError(googleTokenErrorMessage('token refresh', response.status, text), response.status)
  return JSON.parse(text) as GoogleTokenResponse
}

export type AntigravityRefreshDeps = {
  requestRefresh: (refreshToken: string, profileId?: string) => Promise<GoogleTokenResponse>
}

/**
 * The stored login, refreshed first when its token is about to expire; with
 * `{ force: true }` (after a 401) whatever the clock says.
 */
export async function refreshAntigravityAccessTokenIfNeeded(
  options: { force?: boolean } = {},
  deps: AntigravityRefreshDeps = { requestRefresh },
): Promise<AntigravityRefreshResult> {
  if (isBareMode()) return { refreshed: false }
  const current = await readAntigravityCredentialsAsync()
  if (!current) return { refreshed: false }
  const now = Date.now()
  if (!current.refreshToken) return { refreshed: false, credentials: current }
  if (!options.force && (!needsRefresh(current, now) || inCooldown(current, now))) {
    return { refreshed: false, credentials: current }
  }
  if (inFlightRefresh) return inFlightRefresh

  inFlightRefresh = (async () => {
    try {
      const next = credentialsFromTokenResponse(await deps.requestRefresh(current.refreshToken!, current.profileId), current)
      if (!isStoredLogin(current)) return { refreshed: false, credentials: readAntigravityCredentials() }
      const saved = saveAntigravityCredentials(next)
      if (!saved.success) {
        logForDebugging(
          `[antigravity] token refreshed but not saved: ${saved.warning ?? 'unknown error'}`,
          { level: 'warn' },
        )
      }
      return { refreshed: true, credentials: next }
    } catch (error) {
      if (!isStoredLogin(current)) {
        logForDebugging(`[antigravity] a replaced login's refresh failed: ${error instanceof Error ? error.message : String(error)}`)
        return { refreshed: false, credentials: readAntigravityCredentials() }
      }
      const failedAt = Date.now()
      if (!saveAntigravityCredentials({ ...current, lastRefreshFailureAt: failedAt }).success) {
        inMemoryLastRefreshFailureAt = failedAt
      }
      throw error
    } finally {
      inFlightRefresh = null
    }
  })()
  return inFlightRefresh
}

export function _resetAntigravityRefreshStateForTesting(): void {
  inFlightRefresh = null
  inMemoryLastRefreshFailureAt = null
}
