/**
 * The Z.ai Coding Plan quota for /usage (and /provider doctor): ZCode's
 * `GET /api/monitor/usage/quota/limit`, read with the login's access token. Each
 * limit is a window — unit 3 counts hours (the 5 h window), 5 months, 6 weeks —
 * with the percentage used and when it resets; `level` names the plan. A key
 * profile on the same URL gets no rows: only the login's token was tried there.
 */
import {
  readZaiCredentialsAsync,
  refreshZaiAccessTokenIfNeeded,
  type ZaiCredentialBlob,
  ZaiSessionExpiredError,
} from 'src/providers/oauth/zaiCredentials.js'
import { buildZaiBizHeaders } from 'src/providers/oauth/zaiHeaders.js'
import { readZaiEnvelope } from 'src/providers/oauth/zaiOAuth.js'
import { asRecord, ZAI_QUOTA_LIMIT_URL, ZAI_REQUEST_TIMEOUT_MS } from 'src/providers/oauth/zaiOAuthShared.js'
import type { ResolvedProvider } from 'src/providers/presets/activeProvider.js'
import type { ProviderLimits, UsageLimitRow } from 'src/providers/usage/limitRows.js'

export type ZaiQuotaLimit = {
  type: string
  unit: number
  number: number
  percentage: number
  nextResetTime?: number
}

export type ZaiQuota = { level?: string; limits: ZaiQuotaLimit[] }

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** The quota the access token's key has left. */
export async function fetchZaiQuota(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<ZaiQuota> {
  const response = await fetchImpl(ZAI_QUOTA_LIMIT_URL, {
    method: 'GET',
    headers: buildZaiBizHeaders(accessToken),
    signal: AbortSignal.timeout(ZAI_REQUEST_TIMEOUT_MS),
  })
  const data = asRecord(await readZaiEnvelope(response, 'Z.ai quota'))
  const limits: ZaiQuotaLimit[] = []
  for (const raw of Array.isArray(data?.limits) ? data.limits : []) {
    const limit = asRecord(raw)
    const unit = asNumber(limit?.unit)
    const percentage = asNumber(limit?.percentage)
    if (!limit || unit === undefined || percentage === undefined) continue
    limits.push({
      type: typeof limit.type === 'string' ? limit.type : '',
      unit,
      number: asNumber(limit.number) ?? 1,
      percentage,
      nextResetTime: asNumber(limit.nextResetTime),
    })
  }
  return { level: typeof data?.level === 'string' ? data.level : undefined, limits }
}

function windowLabel(limit: ZaiQuotaLimit): string {
  switch (limit.unit) {
    case 3:
      return `${limit.number}h`
    case 5:
      return limit.number === 1 ? 'monthly' : `${limit.number} months`
    case 6:
      return limit.number === 1 ? 'weekly' : `${limit.number} weeks`
    default:
      return 'limit'
  }
}

/** One window row per limit; ZCode's `TIME_LIMIT` (its tool quota) is marked as such. */
export function buildZaiLimitRows(limits: readonly ZaiQuotaLimit[]): UsageLimitRow[] {
  return limits.map(limit => ({
    kind: 'window' as const,
    label: limit.type === 'TIME_LIMIT' ? `tools · ${windowLabel(limit)}` : windowLabel(limit),
    usedPercent: Math.min(Math.max(limit.percentage, 0), 100),
    ...(limit.nextResetTime !== undefined && { resetsAt: new Date(limit.nextResetTime).toISOString() }),
  }))
}

export type ZaiLimitsDeps = {
  refresh: typeof refreshZaiAccessTokenIfNeeded
  readCredentials: typeof readZaiCredentialsAsync
  fetchQuota: (accessToken: string) => Promise<ZaiQuota>
}

const defaultDeps: ZaiLimitsDeps = {
  refresh: refreshZaiAccessTokenIfNeeded,
  readCredentials: readZaiCredentialsAsync,
  fetchQuota: accessToken => fetchZaiQuota(accessToken),
}

export async function fetchZaiLimits(
  profile: Pick<ResolvedProvider, 'apiKey' | 'profileId'>,
  deps: ZaiLimitsDeps = defaultDeps,
): Promise<ProviderLimits> {
  if (profile.apiKey) {
    return { rows: [], message: 'Log in with Z.ai in /provider to see the Coding Plan quota.' }
  }
  let session: ZaiCredentialBlob | undefined
  const { profileId } = profile
  try {
    session = (await deps.refresh({ profileId })).credentials ?? (await deps.readCredentials(profileId))
  } catch (error) {
    if (error instanceof ZaiSessionExpiredError) return { rows: [], message: error.message }
    // A mint that failed for another reason leaves the stored token to try.
    session = await deps.readCredentials(profileId)
  }
  if (!session) {
    return { rows: [], message: 'Not logged in to Z.ai: run /provider → Z.AI → Log in with Z.ai.' }
  }
  const quota = await deps.fetchQuota(session.accessToken)
  return {
    plan: quota.level ? `GLM Coding ${quota.level.charAt(0).toUpperCase()}${quota.level.slice(1)}` : undefined,
    rows: buildZaiLimitRows(quota.limits),
    message: 'Z.ai reported no limits for this key.',
  }
}
