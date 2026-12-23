/**
 * Antigravity's quota for /usage: `retrieveUserQuotaSummary`, one row per
 * bucket. A group (Gemini models, or Claude and GPT) shares a weekly limit
 * and, on some plans, a five-hour one; Google reports what is left
 * (`remainingFraction`), shown here as what is used, like the other providers.
 */
import { readAntigravityCredentialsAsync } from 'src/providers/oauth/antigravityCredentials.js'
import {
  codeAssistDeps,
  loadCodeAssist,
  retrieveUserQuotaSummary,
  type QuotaBucket,
} from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import type { ProviderLimits, UsageLimitRow } from 'src/providers/usage/limitRows.js'
import type { ResolvedProvider } from 'src/providers/presets/activeProvider.js'

const WINDOW_LABELS: Readonly<Record<string, string>> = { weekly: 'weekly', '5h': '5h', daily: 'daily' }

export function buildAntigravityLimitRows(buckets: readonly QuotaBucket[]): UsageLimitRow[] {
  return buckets
    .filter(bucket => bucket.remainingFraction !== undefined)
    .map(bucket => ({
      kind: 'window' as const,
      label: `${bucket.group} · ${WINDOW_LABELS[bucket.window ?? ''] ?? bucket.window ?? 'limit'}`,
      usedPercent: Math.round(Math.min(Math.max(1 - bucket.remainingFraction!, 0), 1) * 100),
      ...(bucket.resetTime && { resetsAt: bucket.resetTime }),
    }))
}

export type AntigravityLimitsDeps = {
  readCredentials: () => ReturnType<typeof readAntigravityCredentialsAsync>
  loadProject: () => Promise<string>
  retrieveQuota: (project: string) => Promise<QuotaBucket[]>
}

function depsFor(profileId?: string): AntigravityLimitsDeps {
  const calls = codeAssistDeps(profileId)
  return {
    readCredentials: () => readAntigravityCredentialsAsync(profileId),
    loadProject: async () => (await loadCodeAssist(calls)).project,
    retrieveQuota: project => retrieveUserQuotaSummary(project, calls),
  }
}

export async function fetchAntigravityLimits(
  profile: Pick<ResolvedProvider, 'profileId'>,
  deps: AntigravityLimitsDeps = depsFor(profile.profileId),
): Promise<ProviderLimits> {
  const stored = await deps.readCredentials()
  if (!stored) return { rows: [], message: 'Not signed in to Antigravity: run /provider to sign in with Google.' }
  const project = stored.project ?? (await deps.loadProject())
  return {
    plan: stored.tierName,
    rows: buildAntigravityLimitRows(await deps.retrieveQuota(project)),
    message: 'Antigravity reported no limits for this account.',
  }
}
