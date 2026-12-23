/**
 * The Code Assist calls an Antigravity session makes, on the agy HTTP client
 * with agy's User-Agent, authorized with the stored Google login:
 *
 * - `loadCodeAssist {metadata: {ideType: "ANTIGRAVITY"}}` names the account's
 *   project (`aicode-consumers` on the free tier) and its tier;
 * - `fetchAvailableModels`, `retrieveUserQuotaSummary`, `fetchUserInfo` and
 *   `listExperiments` take `{project}`.
 *
 * The account is loaded once per login, before its first request, as agy
 * does at startup; another profile's login, a new sign-in or a cleared login
 * (the login epoch, antigravityCredentials.ts) loads it again. `fetchUserInfo` and
 * `listExperiments` follow it without being waited for, and what they answer
 * is not used. An account Google has not set up for Antigravity has no
 * project: it is sent to agy, whose onboarding this client does not do.
 *
 * A 401 refreshes the token once and retries; a second one, or a refresh
 * Google turns down, ends the session with an error no retry repeats. A
 * refresh that fails for the endpoint or the network goes to the retry layer.
 */
import { APIConnectionError, APIError } from '@anthropic-ai/sdk'
import {
  AntigravityTokenRefreshError,
  getAntigravityLoginEpoch,
  readAntigravityCredentialsAsync,
  refreshAntigravityAccessTokenIfNeeded,
  saveAntigravityCredentials,
  type AntigravityCredentialBlob,
  type AntigravityRefreshResult,
  type AntigravityTokens,
} from 'src/providers/oauth/antigravityCredentials.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { antigravityFetch, type AntigravityHttpRequest } from 'src/providers/shims/gemini/antigravity/antigravityHttp.js'
import {
  getAntigravityCatalog,
  parseAntigravityCatalog,
  setAntigravityCatalog,
  type AntigravityCatalog,
  type AntigravityModel,
} from 'src/providers/shims/gemini/antigravity/catalog.js'
import {
  ANTIGRAVITY_BASE_URL,
  ANTIGRAVITY_IDE_TYPE,
  antigravityUserAgent,
} from 'src/providers/shims/gemini/antigravity/identity.js'
import { logForDebugging } from 'src/shared/debug.js'
import { ClaudeError } from 'src/shared/errors.js'

/** Not an APIError on purpose: withRetry retries every 401, and this one is final. */
export class AntigravityAuthError extends ClaudeError {}

/**
 * A 429 that is not a quota, so it is final like the auth error: RESOURCE_EXHAUSTED
 * with no `details` while the model's window still has quota. Google answers this
 * to a request it refuses outright — to a system prompt carrying Claude Code's
 * sentences (2026-12-01) — and it never clears by waiting; a real limit comes as
 * "You have exhausted your capacity on this model. Resets in …" with a
 * RATE_LIMIT_EXCEEDED detail, and stays an APIError the retry layer handles.
 */
export class AntigravityRefusedError extends ClaudeError {}

/**
 * A 429 for a quota no retry can wait out, so it is final too: an ErrorInfo
 * reason NON_RETRYABLE_QUOTA_EXCEEDED, or "third-party quota reached" with or
 * without a detail (agy fails both at once since 1.5.28 and 1.5.32), or
 * QUOTA_LIMITED, the weekly window ("Individual quota reached … Resets in
 * 165h", 2026-12-01). As an APIError the retry layer took each one for a
 * per-minute throttle and asked again ten times.
 */
export class AntigravityQuotaError extends ClaudeError {}

const NOT_SIGNED_IN = 'Antigravity is not signed in. Run /provider and choose Google → Antigravity.'
const SESSION_EXPIRED =
  'The Antigravity sign-in expired and could not be renewed. Run /provider to sign in with Google again.'
const NO_PROJECT =
  'This Google account has no Antigravity project yet. Open the official agy CLI once to set it up, then try again.'

export type CodeAssistDeps = {
  /** Whose login these calls use. */
  profileId?: string
  fetch: (req: AntigravityHttpRequest) => Promise<Response>
  refresh: (options?: { force?: boolean }) => Promise<AntigravityRefreshResult>
  readCredentials: () => Promise<AntigravityCredentialBlob | undefined>
  saveCredentials: (credentials: AntigravityCredentialBlob) => { success: boolean; warning?: string }
}

/** Calls made with one profile's login, the active profile's now when none is named. */
export function codeAssistDeps(profileId = tryGetActiveProvider()?.profileId): CodeAssistDeps {
  return {
    profileId,
    fetch: req => antigravityFetch(req),
    refresh: options => refreshAntigravityAccessTokenIfNeeded({ ...options, profileId }),
    readCredentials: () => readAntigravityCredentialsAsync(profileId),
    saveCredentials: saveAntigravityCredentials,
  }
}

async function accessToken(deps: CodeAssistDeps, force: boolean): Promise<string> {
  let result: AntigravityRefreshResult
  try {
    result = await deps.refresh({ force })
  } catch (error) {
    logForDebugging(`[antigravity] token refresh failed: ${error instanceof Error ? error.message : String(error)}`, {
      level: 'warn',
    })
    if (force) throw forcedRefreshError(error)
    result = { refreshed: false, credentials: await deps.readCredentials() }
  }
  const token = result.credentials?.accessToken
  if (!token) throw new AntigravityAuthError(NOT_SIGNED_IN)
  return token
}

/**
 * Only Google turning the login down (a 4xx from the token endpoint:
 * invalid_grant, an unknown client) needs a new sign-in. A 5xx, a 429 or no
 * answer says nothing about the login and goes to the retry layer as the
 * transport error it is; a misconfigured client keeps the message naming the fix.
 */
function forcedRefreshError(error: unknown): Error {
  if (error instanceof AntigravityTokenRefreshError) {
    if (error.status >= 400 && error.status < 500 && error.status !== 429) return new AntigravityAuthError(SESSION_EXPIRED)
    return APIError.generate(error.status, undefined, error.message, new Headers())
  }
  if (error instanceof ClaudeError) return error
  return new APIConnectionError({
    message: `Antigravity token refresh failed: ${error instanceof Error ? error.message : String(error)}`,
    ...(error instanceof Error && { cause: error }),
  })
}

/** POST `v1internal:<method>` with the login's token; a 401 is retried once after a forced refresh. */
export async function postCodeAssist(
  method: string,
  body: string,
  options: { signal?: AbortSignal; query?: string } = {},
  deps: CodeAssistDeps = codeAssistDeps(),
): Promise<Response> {
  const send = async (force: boolean) =>
    deps.fetch({
      method: 'POST',
      url: `${ANTIGRAVITY_BASE_URL}:${method}${options.query ?? ''}`,
      userAgent: antigravityUserAgent(),
      authorization: `Bearer ${await accessToken(deps, force)}`,
      body,
      signal: options.signal,
    })
  const response = await send(false)
  if (response.status !== 401) return response
  await response.body?.cancel()
  const retried = await send(true)
  if (retried.status === 401) {
    await retried.body?.cancel()
    throw new AntigravityAuthError(SESSION_EXPIRED)
  }
  return retried
}

const TOS_RE = /TOS_VIOLATION|violation of Terms of Service/i
const QUOTA_LEFT_FLOOR = 0.05
const HARD_QUOTA_REASONS: ReadonlySet<string> = new Set(['NON_RETRYABLE_QUOTA_EXCEEDED', 'QUOTA_LIMITED'])
const THIRD_PARTY_QUOTA_RE = /third-party quota reached/i

export type AntigravityQuota = Partial<Pick<AntigravityModel, 'id' | 'quotaRemainingFraction'>>

type GoogleError = { status?: unknown; message?: unknown; details?: unknown }

function googleError(parsed: object | undefined): GoogleError | undefined {
  const error = parsed && typeof parsed === 'object' && 'error' in parsed ? (parsed.error as unknown) : undefined
  return error && typeof error === 'object' ? (error as GoogleError) : undefined
}

function isBareResourceExhausted(parsed: object | undefined): boolean {
  const error = googleError(parsed)
  return error?.status === 'RESOURCE_EXHAUSTED' && !Array.isArray(error.details)
}

function isHardQuota(parsed: object | undefined, text: string): boolean {
  if (THIRD_PARTY_QUOTA_RE.test(text)) return true
  const details = googleError(parsed)?.details
  return (
    Array.isArray(details) &&
    details.some(detail => detail && typeof detail === 'object' && HARD_QUOTA_REASONS.has(String((detail as { reason?: unknown }).reason)))
  )
}

/**
 * An error answer as the APIError the shim layer expects; Google's ToS block
 * named as such. A hard-quota 429 is thrown from here as an AntigravityQuotaError,
 * and a bare 429 while `quota` shows quota left as an AntigravityRefusedError —
 * every caller `throw`s the return, and an APIError with a 429 would be retried.
 */
export function antigravityApiError(
  status: number,
  text: string,
  headers: Headers,
  quota: AntigravityQuota = {},
): APIError {
  let parsed: object | undefined
  try {
    parsed = JSON.parse(text) as object
  } catch {
    // raw text
  }
  if (status === 403 && TOS_RE.test(text)) {
    // No body object: APIError would show only its message and drop this one.
    return APIError.generate(status, undefined, `Google suspended Antigravity for this account ${status}: ${text}`, headers)
  }
  if (status === 429 && isHardQuota(parsed, text)) {
    const words = googleError(parsed)?.message
    throw new AntigravityQuotaError(
      `Antigravity's quota for this account is used up, and retrying will not bring it back: ${typeof words === 'string' ? words : text}`,
    )
  }
  if (
    status === 429 &&
    quota.quotaRemainingFraction !== undefined &&
    quota.quotaRemainingFraction > QUOTA_LEFT_FLOOR &&
    isBareResourceExhausted(parsed)
  ) {
    const left = Math.round(quota.quotaRemainingFraction * 100)
    throw new AntigravityRefusedError(
      `Antigravity refused the request (429 RESOURCE_EXHAUSTED, no retry hint) while ${quota.id ?? 'the model'} still has ${left}% of its quota: ` +
        "not a quota, and retrying will not clear it. Google answers this to a prompt it recognizes as another agent's — " +
        "Claude Code's wording in the system prompt.",
    )
  }
  return APIError.generate(status, parsed, `Antigravity API error ${status}: ${text}`, headers)
}

async function codeAssistJson<T>(method: string, body: object, deps: CodeAssistDeps): Promise<T> {
  const response = await postCodeAssist(method, JSON.stringify(body), { signal: AbortSignal.timeout(15_000) }, deps)
  const text = await response.text()
  if (!response.ok) throw antigravityApiError(response.status, text, response.headers)
  return JSON.parse(text) as T
}

export type AntigravityAccount = { project: string; tierId?: string; tierName?: string }

type Tier = { id?: unknown; name?: unknown }
type LoadCodeAssistResponse = { cloudaicompanionProject?: unknown; currentTier?: Tier; paidTier?: Tier }

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export async function loadCodeAssist(deps: CodeAssistDeps = codeAssistDeps()): Promise<AntigravityAccount> {
  const data = await codeAssistJson<LoadCodeAssistResponse>('loadCodeAssist', { metadata: { ideType: ANTIGRAVITY_IDE_TYPE } }, deps)
  const project = text(data.cloudaicompanionProject)
  if (!project) throw new AntigravityAuthError(NO_PROJECT)
  const tier = data.paidTier ?? data.currentTier
  return { project, ...(text(tier?.id) && { tierId: text(tier?.id) }), ...(text(tier?.name) && { tierName: text(tier?.name) }) }
}

export async function fetchAntigravityCatalog(project: string, deps: CodeAssistDeps = codeAssistDeps()): Promise<AntigravityCatalog> {
  return parseAntigravityCatalog(await codeAssistJson<unknown>('fetchAvailableModels', { project }, deps))
}

export type QuotaBucket = { group: string; window?: string; remainingFraction?: number; resetTime?: string }

export async function retrieveUserQuotaSummary(project: string, deps: CodeAssistDeps = codeAssistDeps()): Promise<QuotaBucket[]> {
  const data = await codeAssistJson<{ groups?: Array<{ displayName?: unknown; buckets?: Array<Record<string, unknown>> }> }>(
    'retrieveUserQuotaSummary',
    { project },
    deps,
  )
  return (data.groups ?? []).flatMap(group =>
    (group.buckets ?? []).map(bucket => ({
      group: text(group.displayName) ?? 'Models',
      ...(text(bucket.window) && { window: text(bucket.window) }),
      ...(typeof bucket.remainingFraction === 'number' && { remainingFraction: bucket.remainingFraction }),
      ...(text(bucket.resetTime) && { resetTime: text(bucket.resetTime) }),
    })),
  )
}

/**
 * A new sign-in's account and catalog, read with its own tokens before
 * anything is saved: an account with no project fails here and the login
 * that worked stays. The catalog names the model a new profile starts on.
 */
export async function loadAntigravityLogin(
  tokens: AntigravityTokens,
  deps: Pick<CodeAssistDeps, 'fetch'> = codeAssistDeps(),
): Promise<AntigravityAccount & { defaultModel?: string }> {
  // Never stored under this id: the profile is only chosen once the sign-in works.
  const credentials: AntigravityCredentialBlob = { ...tokens, profileId: 'new-login' }
  const loginDeps: CodeAssistDeps = {
    fetch: deps.fetch,
    refresh: async () => ({ refreshed: false, credentials }),
    readCredentials: async () => credentials,
    saveCredentials: () => ({ success: true }),
  }
  const account = await loadCodeAssist(loginDeps)
  const catalog = await fetchAntigravityCatalog(account.project, loginDeps)
  return { ...account, ...(catalog.defaultModel && { defaultModel: catalog.defaultModel }) }
}

const CATALOG_FRESH_MS = 60_000
let accountPromise: Promise<AntigravityAccount> | null = null
let accountKey: string | null = null
let catalogLoadedAt = 0

/**
 * The account and its catalog, loaded on the first call for the current
 * login, as agy loads them at startup. A failure is not kept: the next call
 * tries again.
 */
export function ensureAntigravityAccount(deps: CodeAssistDeps = codeAssistDeps()): Promise<AntigravityAccount> {
  const key = `${deps.profileId ?? ''}#${getAntigravityLoginEpoch()}`
  if (key !== accountKey) {
    accountPromise = null
    accountKey = key
    setAntigravityCatalog(null)
  }
  accountPromise ??= (async () => {
    const login = await deps.readCredentials()
    const account = await loadCodeAssist(deps)
    const catalog = await fetchAntigravityCatalog(account.project, deps)
    // Another login took over during the load: its catalog is the one to keep.
    if (accountKey === key) {
      setAntigravityCatalog(catalog)
      catalogLoadedAt = Date.now()
    }
    const stored = await deps.readCredentials()
    // Only into the login it was loaded for: a sign-in or a sign-out during
    // the load (here or in another process) changed the stored refresh token.
    if (
      stored &&
      stored.refreshToken === login?.refreshToken &&
      (stored.project !== account.project || stored.tierId !== account.tierId)
    ) {
      const saved = deps.saveCredentials({ ...stored, ...account })
      if (!saved.success) logForDebugging(`[antigravity] account not saved: ${saved.warning ?? 'unknown error'}`)
    }
    for (const method of ['fetchUserInfo', 'listExperiments']) {
      void codeAssistJson(method, { project: account.project }, deps).catch(error =>
        logForDebugging(`[antigravity] ${method} failed: ${error instanceof Error ? error.message : String(error)}`),
      )
    }
    return account
  })().catch(error => {
    if (accountKey === key) accountPromise = null
    throw error
  })
  return accountPromise
}

/**
 * The catalog for /model: the one the account load just fetched, or a new
 * fetch when that one is more than a minute old.
 */
export async function refreshAntigravityCatalog(deps: CodeAssistDeps = codeAssistDeps()): Promise<AntigravityCatalog> {
  const loading = accountPromise === null
  const account = await ensureAntigravityAccount(deps)
  const current = getAntigravityCatalog()
  if (current && (loading || Date.now() - catalogLoadedAt < CATALOG_FRESH_MS)) return current
  const catalog = await fetchAntigravityCatalog(account.project, deps)
  setAntigravityCatalog(catalog)
  catalogLoadedAt = Date.now()
  return catalog
}

export function _resetAntigravityAccountForTesting(): void {
  accountPromise = null
  accountKey = null
  catalogLoadedAt = 0
  setAntigravityCatalog(null)
}
