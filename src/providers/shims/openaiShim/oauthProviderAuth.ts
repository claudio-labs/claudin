/**
 * Registry + helpers for the OAuth-web providers that ride on the OpenAI-compatible
 * transport (xAI / Grok, Kimi Code and the Z.ai Coding Plan).
 *
 * These providers keep `transport: 'openai_compat'` but authenticate with a
 * rotated OAuth Bearer token from secure storage (not a static apiKey), keyed off
 * the profile's base URL rather than a transport enum. Kimi Code additionally
 * requires the official CLI's User-Agent + `X-Msh-*` device headers on every
 * coding request, and a Z.ai login sends ZCode's headers in place of Claudin's
 * own identity headers. Each provider is one entry in `OAUTH_WEB_PROVIDERS`; the two
 * consumers — the request builder (`resolveOAuthProviderAuth`) and the 401
 * force-refresh path in `withRetry` (`forceRefreshOAuthWebTokenOn401`) — iterate
 * the registry instead of branching per provider, so adding a third OAuth-web
 * provider is a data entry, not new `if`s in two files.
 *
 * Codex/ChatGPT OAuth is intentionally NOT here: it is keyed by transport
 * (`codex_responses`), carries no UA/device headers, and resolves credentials via
 * a different path (`resolveRuntimeCodexCredentials`).
 */

import { logForDebugging } from 'src/shared/debug.js'
import {
  readKimiCredentialsAsync,
  refreshKimiAccessTokenIfNeeded,
} from 'src/providers/oauth/kimiCredentials.js'
import { getKimiDeviceHeaders } from 'src/providers/oauth/kimiDeviceHeaders.js'
import { getKimiUserAgent } from 'src/providers/oauth/kimiUserAgent.js'
import {
  readXaiCredentialsAsync,
  refreshXaiAccessTokenIfNeeded,
} from 'src/providers/oauth/xaiCredentials.js'
import { getXaiUserAgent } from 'src/providers/oauth/xaiUserAgent.js'
import {
  readZaiCredentialsAsync,
  refreshZaiAccessTokenIfNeeded,
} from 'src/providers/oauth/zaiCredentials.js'
import {
  buildZaiModelHeaders,
  getZcodeModelUserAgent,
  ZAI_DROPPED_HEADERS,
} from 'src/providers/oauth/zaiHeaders.js'
import type { ResolvedProvider } from 'src/providers/presets/activeProvider.js'
import {
  isKimiCodeBaseUrl,
  isXaiOAuthBaseUrl,
  isZaiCodingPlanBaseUrl,
} from 'src/providers/presets/providerConfig.js'

export type OAuthProviderAuth = {
  /** Rotated OAuth Bearer token, swapped in only when the profile has no static apiKey. */
  accessToken?: string
  /** User-Agent to apply on the request (xAI OAuth, or any Kimi coding-host request). */
  userAgent?: string
  /** Provider headers to merge onto the request (Kimi's `X-Msh-*`, ZCode's set). */
  deviceHeaders?: Record<string, string>
  /** Headers the request must not carry, matched case-insensitively (Z.ai). */
  dropHeaders?: readonly string[]
}

type OAuthWebProvider = {
  /** Short id, used in log tags (`[xai]` / `[kimi]`). */
  id: string
  /** Does the active profile's base URL belong to this provider? */
  matches(baseUrl: string | undefined): boolean
  /** Proactive refresh of the profile's token; `{ force: true }` bypasses the clock on a 401. */
  refresh(opts?: { force?: boolean; profileId?: string }): Promise<{
    credentials?: { accessToken?: string } | null
  }>
  /** Read the profile's stored blob without refreshing (fallback when a refresh throws). */
  readCredentials(profileId?: string): Promise<{ accessToken?: string } | null | undefined>
  userAgent(): string
  deviceHeaders?(): Promise<Record<string, string>>
  /** Claudin's own headers this provider's official client does not send. */
  dropHeaders?: readonly string[]
  /**
   * When true, the UA (+ device headers) attach on EVERY request to this
   * provider's host, even a static-key profile with no OAuth token swap. Kimi
   * Code's backend rejects requests without them; xAI only wants the UA when the
   * request actually carries its OAuth token.
   */
  attachHeadersWithoutToken: boolean
}

const OAUTH_WEB_PROVIDERS: readonly OAuthWebProvider[] = [
  {
    id: 'xai',
    matches: isXaiOAuthBaseUrl,
    refresh: refreshXaiAccessTokenIfNeeded,
    readCredentials: readXaiCredentialsAsync,
    userAgent: getXaiUserAgent,
    attachHeadersWithoutToken: false,
  },
  {
    id: 'kimi',
    matches: isKimiCodeBaseUrl,
    refresh: refreshKimiAccessTokenIfNeeded,
    readCredentials: readKimiCredentialsAsync,
    userAgent: getKimiUserAgent,
    deviceHeaders: getKimiDeviceHeaders,
    attachHeadersWithoutToken: true,
  },
  {
    id: 'zai',
    matches: isZaiCodingPlanBaseUrl,
    refresh: refreshZaiAccessTokenIfNeeded,
    readCredentials: readZaiCredentialsAsync,
    userAgent: getZcodeModelUserAgent,
    deviceHeaders: async () => buildZaiModelHeaders(),
    dropHeaders: ZAI_DROPPED_HEADERS,
    attachHeadersWithoutToken: false,
  },
]

function findOAuthWebProvider(
  baseUrl: string | undefined,
): OAuthWebProvider | undefined {
  return OAUTH_WEB_PROVIDERS.find(p => p.matches(baseUrl))
}

/**
 * Inspect the active profile and, when it targets an OAuth-web provider, resolve
 * the token + UA/headers to apply. Returns an empty object for every other
 * provider (a static-key OpenAI-compat profile, Gemini, Copilot, etc.).
 *
 * - Swaps in a rotated Bearer token only when there is no static apiKey. A stale
 *   token would 401, force-refresh via withRetry, and retry.
 * - Attaches UA/device headers when the provider produced a token, or whenever
 *   the provider requires them regardless of key source (Kimi coding host).
 */
export async function resolveOAuthProviderAuth(
  profile: ResolvedProvider | null,
): Promise<OAuthProviderAuth> {
  const provider = findOAuthWebProvider(profile?.baseUrl)
  if (!provider) return {}

  let accessToken: string | undefined
  if (!profile?.apiKey) {
    const result = await provider.refresh({ profileId: profile?.profileId }).catch(async error => {
      logForDebugging(
        `[${provider.id}] access token refresh failed before request: ${error instanceof Error ? error.message : String(error)}`,
        { level: 'warn' },
      )
      return { credentials: await provider.readCredentials(profile?.profileId) }
    })
    accessToken = result.credentials?.accessToken ?? undefined
  }

  if (accessToken || provider.attachHeadersWithoutToken) {
    return {
      accessToken,
      userAgent: provider.userAgent(),
      deviceHeaders: provider.deviceHeaders
        ? await provider.deviceHeaders()
        : undefined,
      dropHeaders: provider.dropHeaders,
    }
  }
  return {}
}

/** Remove `names` from `headers` in place, whatever their case. */
export function dropHeadersInPlace(
  headers: Record<string, string>,
  names: readonly string[] | undefined,
): void {
  if (!names?.length) return
  const dropped = new Set(names.map(name => name.toLowerCase()))
  for (const key of Object.keys(headers)) {
    if (dropped.has(key.toLowerCase())) delete headers[key]
  }
}

/**
 * `fetch` for an SDK client that is built once and cached (the vendor Anthropic
 * wire): every request resolves the profile's OAuth auth again, so it carries a
 * fresh token and the provider's per-request headers (ZCode's request, query and
 * trace ids, main or sub-agent), with the drop list applied. A profile no
 * provider claims passes through untouched.
 */
type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export function withOAuthWebAuth(
  fetchImpl: FetchLike | undefined,
  profile: ResolvedProvider | null,
): FetchLike {
  return async (input, init) => {
    const send = fetchImpl ?? globalThis.fetch
    const auth = await resolveOAuthProviderAuth(profile)
    if (!auth.accessToken && !auth.userAgent && !auth.deviceHeaders) return send(input, init)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (auth.accessToken) headers.set('Authorization', `Bearer ${auth.accessToken}`)
    if (auth.userAgent) headers.set('User-Agent', auth.userAgent)
    for (const [name, value] of Object.entries(auth.deviceHeaders ?? {})) headers.set(name, value)
    for (const name of auth.dropHeaders ?? []) headers.delete(name)
    return send(input, { ...init, headers })
  }
}

/**
 * Force-refresh the OAuth token for the active openai_compat profile after a
 * 401 (server-side revocation won't match the JWT clock). Callers gate on
 * `transport === 'openai_compat'`.
 *
 * - `'no-match'` — the base URL isn't an OAuth-web provider, or the profile
 *   carries its own key (a key profile on a login's URL, e.g. Z.ai's); the
 *   caller's generic 401 handling applies, and a stored login is left alone.
 * - `'refreshed'` — the token was rotated; safe to retry with the new client.
 * - `'failed'` — refresh was attempted and failed (e.g. the refresh token
 *   itself is expired/revoked). Retrying would just resend the same dead
 *   token, so the caller should stop and surface a reauth prompt instead.
 */
export async function forceRefreshOAuthWebTokenOn401(
  profile: Pick<ResolvedProvider, 'baseUrl' | 'apiKey' | 'profileId'> | null | undefined,
): Promise<'no-match' | 'refreshed' | 'failed'> {
  const provider = findOAuthWebProvider(profile?.baseUrl)
  if (!provider || profile?.apiKey) return 'no-match'
  const refreshed = await provider.refresh({ force: true, profileId: profile?.profileId }).then(
    () => true,
    error => {
      logForDebugging(
        `[${provider.id}] force-refresh on 401 failed: ${error instanceof Error ? error.message : String(error)}`,
        { level: 'warn' },
      )
      return false
    },
  )
  return refreshed ? 'refreshed' : 'failed'
}
