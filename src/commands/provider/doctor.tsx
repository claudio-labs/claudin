import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import {
  isKimiCodeBaseUrl,
  isXaiOAuthBaseUrl,
  isZaiCodingPlanBaseUrl,
  resolveProviderRequest,
} from 'src/providers/presets/providerConfig.js'
import {
  readXaiCredentialsAsync,
  refreshXaiAccessTokenIfNeeded,
} from 'src/providers/oauth/xaiCredentials.js'
import { getXaiUserAgent } from 'src/providers/oauth/xaiUserAgent.js'
import {
  readKimiCredentialsAsync,
  refreshKimiAccessTokenIfNeeded,
} from 'src/providers/oauth/kimiCredentials.js'
import { getKimiUserAgent } from 'src/providers/oauth/kimiUserAgent.js'
import { getKimiDeviceHeaders } from 'src/providers/oauth/kimiDeviceHeaders.js'
import {
  readZaiCredentialsAsync,
  refreshZaiAccessTokenIfNeeded,
  type ZaiCredentialBlob,
} from 'src/providers/oauth/zaiCredentials.js'
import { buildZaiLimitRows, fetchZaiQuota } from 'src/providers/usage/zaiLimits.js'
import { getCurrentProjectConfig, type ProviderProfileExtras } from 'src/platform/config/config.js'
import { modelSupportsAutoMode } from 'src/providers/transport/betas.js'
import { getMainLoopModel } from 'src/providers/model/model.js'
import {
  getClassifierProbeKey,
  probeClassifierCapability,
} from 'src/permissions/classifierProbe.js'
import { parseModelList } from 'src/providers/presets/providerModels.js'
import {
  type OllamaGenerationReadiness,
  describeDiscoveryFailure,
  listOpenAICompatibleModelsDetailed,
  probeOllamaGenerationReadiness,
} from 'src/providers/presets/providerDiscovery.js'
import { resolveGeminiCredential } from 'src/providers/oauth/geminiAuth.js'
import { readAntigravityCredentialsAsync } from 'src/providers/oauth/antigravityCredentials.js'
import { antigravityOAuthClientSource } from 'src/providers/oauth/antigravityOAuthShared.js'
import {
  fetchAntigravityCatalog,
  loadCodeAssist,
  retrieveUserQuotaSummary,
} from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import {
  isAntigravityBaseUrl,
  isGeminiNativeRequest,
  isVertexGeminiBaseUrl,
} from 'src/providers/shims/gemini/endpoints.js'
import {
  getActiveProviderProfile,
  getGlobalActiveProviderProfileId,
  getProjectActiveProviderProfileId,
  getProviderProfiles,
  getRawProjectActiveProviderProfileId,
  hasProjectProviderProfileOverride,
} from 'src/providers/presets/providerProfiles.js'
import { redactUrlForDisplay } from 'src/shared/urlRedaction.js'

type CheckResult = {
  ok: boolean
  label: string
  detail?: string
}

/** The checked profile: its URL, and whose stored login to use. */
type LoginProfile = { baseUrl: string; profileId?: string }

function pass(label: string, detail?: string): CheckResult {
  return { ok: true, label, detail }
}

function fail(label: string, detail?: string): CheckResult {
  return { ok: false, label, detail }
}

async function probeReachability(
  endpoint: string,
  options?: { method?: string; headers?: Record<string, string>; timeoutMs?: number },
): Promise<{ ok: boolean; status?: number; body?: string; error?: string }> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5000)
  try {
    const response = await fetch(endpoint, {
      method: options?.method ?? 'GET',
      headers: options?.headers,
      signal: controller.signal,
    })
    if (response.ok) return { ok: true, status: response.status }
    const body = await response.text().catch(() => '')
    return { ok: false, status: response.status, body }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timeout)
  }
}

async function checkOllamaProfile(baseUrl: string, model: string): Promise<CheckResult[]> {
  const out: CheckResult[] = []
  const readiness: OllamaGenerationReadiness = await probeOllamaGenerationReadiness({
    baseUrl,
    model,
  })
  if (readiness.state === 'unreachable') {
    out.push(fail('Ollama reachability', `Could not reach ${redactUrlForDisplay(baseUrl)}.`))
  } else if (readiness.state === 'no_models') {
    out.push(fail('Ollama models', 'Ollama is running but no models are installed.'))
  } else if (readiness.state === 'generation_failed') {
    out.push(
      fail(
        'Ollama generation probe',
        `Probe for ${readiness.probeModel ?? model} failed. ${readiness.detail ?? ''}`.trim(),
      ),
    )
  } else {
    out.push(pass('Ollama generation', `${readiness.probeModel ?? model} responded.`))
  }
  return out
}

async function checkXaiOAuthProfile({ baseUrl, profileId }: LoginProfile): Promise<CheckResult[]> {
  const out: CheckResult[] = []
  // Refresh first so the probe uses a non-stale Bearer; treat refresh
  // failure as a soft warning (the probe may still succeed if the cached
  // token is fresh enough) instead of a hard fail.
  let accessToken: string | undefined
  try {
    const refresh = await refreshXaiAccessTokenIfNeeded({ profileId })
    accessToken = refresh.credentials?.accessToken
  } catch (e) {
    out.push(
      fail(
        'xAI OAuth refresh',
        `Refresh failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    )
    const stored = await readXaiCredentialsAsync(profileId)
    accessToken = stored?.accessToken
  }
  if (!accessToken) {
    out.push(
      fail(
        'xAI OAuth credentials',
        'No access token stored. Re-run /provider and pick xAI / Grok (OAuth).',
      ),
    )
    return out
  }
  const trimmed = baseUrl.replace(/\/+$/, '')
  const probe = await probeReachability(`${trimmed}/models`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
      'User-Agent': getXaiUserAgent(),
    },
  })
  if (!probe.ok) {
    if (probe.status === 401 || probe.status === 403) {
      out.push(
        fail(
          'xAI /v1/models',
          `Got ${probe.status} — token may be revoked. Re-run /provider.`,
        ),
      )
    } else if (probe.status) {
      out.push(
        fail('xAI /v1/models', `Unexpected status ${probe.status}.`),
      )
    } else {
      out.push(
        fail('xAI /v1/models', `Could not reach api.x.ai: ${probe.error}`),
      )
    }
    return out
  }
  // probeReachability only returns status on success; do a second fetch to
  // count models (best-effort; failure here doesn't degrade the overall
  // pass result since /v1/models already responded 200).
  let modelCount: number | undefined
  try {
    const response = await fetch(`${trimmed}/models`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'User-Agent': getXaiUserAgent(),
      },
    })
    if (response.ok) {
      const body = (await response.json()) as { data?: unknown }
      if (Array.isArray(body.data)) modelCount = body.data.length
    }
  } catch {
    // best-effort — main check already passed
  }
  out.push(
    pass(
      'xAI /v1/models',
      modelCount !== undefined
        ? `OK (${modelCount} model${modelCount === 1 ? '' : 's'})`
        : 'OK',
    ),
  )
  return out
}

async function checkKimiOAuthProfile({ baseUrl, profileId }: LoginProfile): Promise<CheckResult[]> {
  const out: CheckResult[] = []
  let accessToken: string | undefined
  try {
    const refresh = await refreshKimiAccessTokenIfNeeded({ profileId })
    accessToken = refresh.credentials?.accessToken
  } catch (e) {
    out.push(
      fail(
        'Kimi Code OAuth refresh',
        `Refresh failed: ${e instanceof Error ? e.message : String(e)}`,
      ),
    )
    const stored = await readKimiCredentialsAsync(profileId)
    accessToken = stored?.accessToken
  }
  if (!accessToken) {
    out.push(
      fail(
        'Kimi Code OAuth credentials',
        'No access token stored. Re-run /provider and pick Moonshot AI (OAuth).',
      ),
    )
    return out
  }
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'User-Agent': getKimiUserAgent(),
    ...(await getKimiDeviceHeaders()),
  }
  const trimmed = baseUrl.replace(/\/+$/, '')
  const probe = await probeReachability(`${trimmed}/models`, { headers })
  if (!probe.ok) {
    if (probe.status === 401 || probe.status === 403) {
      out.push(
        fail(
          'Kimi Code /v1/models',
          `Got ${probe.status} — token may be revoked. Re-run /provider.`,
        ),
      )
    } else if (probe.status) {
      out.push(fail('Kimi Code /v1/models', `Unexpected status ${probe.status}.`))
    } else {
      out.push(
        fail('Kimi Code /v1/models', `Could not reach api.kimi.com: ${probe.error}`),
      )
    }
    return out
  }
  let modelCount: number | undefined
  try {
    const response = await fetch(`${trimmed}/models`, { headers })
    if (response.ok) {
      const body = (await response.json()) as { data?: unknown }
      if (Array.isArray(body.data)) modelCount = body.data.length
    }
  } catch {
    // best-effort — main check already passed
  }
  out.push(
    pass(
      'Kimi Code /v1/models',
      modelCount !== undefined
        ? `OK (${modelCount} model${modelCount === 1 ? '' : 's'})`
        : 'OK',
    ),
  )
  return out
}

async function checkOpenAICompat(baseUrl: string, apiKey?: string): Promise<CheckResult[]> {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`
  const trimmed = baseUrl.replace(/\/+$/, '')
  const probe = await probeReachability(`${trimmed}/models`, { headers })
  if (probe.ok) {
    return [pass('Models endpoint', `${redactUrlForDisplay(trimmed)}/models reachable.`)]
  }
  if (probe.status === 401 || probe.status === 403) {
    return [fail('Auth', `${redactUrlForDisplay(trimmed)} returned ${probe.status}. Check API key.`)]
  }
  if (probe.status) {
    return [fail('Reachability', `Unexpected status ${probe.status} from ${redactUrlForDisplay(trimmed)}.`)]
  }
  return [fail('Reachability', `Could not reach ${redactUrlForDisplay(trimmed)}: ${probe.error}`)]
}

/** What the Antigravity check calls: the stored login, then the Code Assist calls agy makes at startup. */
export type AntigravityDoctorDeps = {
  readCredentials: typeof readAntigravityCredentialsAsync
  loadCodeAssist: () => ReturnType<typeof loadCodeAssist>
  fetchCatalog: (project: string) => ReturnType<typeof fetchAntigravityCatalog>
  retrieveQuota: (project: string) => ReturnType<typeof retrieveUserQuotaSummary>
}

const antigravityDoctorDeps: AntigravityDoctorDeps = {
  readCredentials: readAntigravityCredentialsAsync,
  loadCodeAssist: () => loadCodeAssist(),
  fetchCatalog: project => fetchAntigravityCatalog(project),
  retrieveQuota: project => retrieveUserQuotaSummary(project),
}

/** What the Z.ai check calls: the session refresh, the stored session, the quota. */
export type ZaiDoctorDeps = {
  refresh: typeof refreshZaiAccessTokenIfNeeded
  readCredentials: typeof readZaiCredentialsAsync
  fetchQuota: (accessToken: string) => ReturnType<typeof fetchZaiQuota>
}

const zaiDoctorDeps: ZaiDoctorDeps = {
  refresh: refreshZaiAccessTokenIfNeeded,
  readCredentials: readZaiCredentialsAsync,
  fetchQuota: accessToken => fetchZaiQuota(accessToken),
}

export async function runProviderDoctor(
  deps: { antigravity?: AntigravityDoctorDeps; zai?: ZaiDoctorDeps } = {},
): Promise<string> {
  const profile = tryGetActiveProvider()
  if (!profile) {
    return 'No active /provider profile. Run /provider to set one.'
  }

  const lines: string[] = []
  const results: CheckResult[] = []

  const projectActiveId = getProjectActiveProviderProfileId()
  const rawProjectActiveId = getRawProjectActiveProviderProfileId()
  const globalActiveId = getGlobalActiveProviderProfileId()
  const activeId = getActiveProviderProfile()?.id
  // Two independent dimensions:
  //   1. how was the *active* profile resolved (override / global / fallback)
  //   2. what dangling pointers exist (override or global pointing to a
  //      missing profile), which we surface as warnings appended after.
  let resolutionSource: string
  if (projectActiveId && projectActiveId === activeId) {
    resolutionSource =
      globalActiveId === projectActiveId
        ? 'project override (same as global default)'
        : 'project override'
  } else if (globalActiveId && globalActiveId === activeId) {
    resolutionSource = 'global default'
  } else {
    resolutionSource = 'first available profile'
  }
  const danglingNotes: string[] = []
  if (rawProjectActiveId && !projectActiveId) {
    danglingNotes.push(
      `project override "${rawProjectActiveId}" missing, falling back`,
    )
  }
  // Only flag the global as dangling when it actually points to a non-existent
  // profile — a healthy global that's simply *shadowed* by a valid project
  // override is not dangling.
  if (globalActiveId) {
    const profileExists = getProviderProfiles().some(
      p => p.id === globalActiveId,
    )
    if (!profileExists) {
      danglingNotes.push(
        `global default "${globalActiveId}" missing, falling back`,
      )
    }
  }
  if (danglingNotes.length > 0) {
    resolutionSource += ` (${danglingNotes.join('; ')})`
  }

  lines.push(`Active profile transport: ${profile.transport}`)
  lines.push(`Base URL: ${redactUrlForDisplay(profile.baseUrl)}`)
  // When a project override has its own `/model` choice, surface it alongside
  // the profile's default so the user understands which one this session uses.
  const projectModel = hasProjectProviderProfileOverride()
    ? getCurrentProjectConfig().activeModelForProject
    : undefined
  // CSV-aware comparison: a profile's `model` field can be a list like
  // "glm-4.7, glm-4.7-flash". `projectModel === profile.model` would falsely
  // flag a project override that just picked one of the listed options.
  const profileModelOptions = parseModelList(profile.model)
  // Trim both sides — a stored override like " glm-4.7 " (legacy whitespace
  // from older versions) shouldn't false-flag against a profile listing
  // "glm-4.7" cleanly.
  const projectModelTrimmed = projectModel?.trim()
  const projectModelMatchesProfile =
    projectModelTrimmed !== undefined &&
    projectModelTrimmed !== '' &&
    (projectModelTrimmed === profile.model.trim() ||
      profileModelOptions.includes(projectModelTrimmed))
  if (projectModel && !projectModelMatchesProfile) {
    lines.push(`Model: ${projectModel} (project override; profile default ${profile.model})`)
  } else {
    lines.push(`Model: ${projectModel ?? profile.model}`)
  }
  lines.push(`Resolved from: ${resolutionSource}`)

  switch (profile.transport) {
    case 'anthropic': {
      const apiKey = profile.apiKey?.trim()
      results.push(
        apiKey
          ? pass('Anthropic API key', 'set via profile')
          : pass('Anthropic API key', 'not set — relying on OAuth/login'),
      )
      const probe = await probeReachability(`${profile.baseUrl.replace(/\/+$/, '')}/v1/models`, {
        headers: apiKey
          ? {
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01',
            }
          : undefined,
      })
      results.push(
        probe.ok
          ? pass('Reachability', 'Anthropic API responded.')
          : fail(
              'Reachability',
              probe.status
                ? `Unexpected status ${probe.status} from Anthropic API.`
                : `Could not reach Anthropic API: ${probe.error}`,
            ),
      )
      break
    }
    case 'gemini': {
      if (isAntigravityBaseUrl(profile.baseUrl)) {
        results.push(pass('Gemini wire', 'Antigravity (Code Assist streamGenerateContent)'))
        results.push(...(await checkAntigravityProfile(deps.antigravity ?? antigravityDoctorDeps, profile.extras)))
        break
      }
      const credential = await resolveGeminiCredential(process.env)
      results.push(
        credential.kind === 'none'
          ? fail('Gemini auth', 'No API key, access token, or ADC credentials available.')
          : pass('Gemini auth', `kind=${credential.kind}`),
      )
      if (!isGeminiNativeRequest(profile.baseUrl)) {
        results.push(pass('Gemini wire', 'OpenAI-compatible endpoint (chat/completions)'))
        results.push(...(await checkOpenAICompat(profile.baseUrl, profile.apiKey)))
        break
      }
      results.push(pass('Gemini wire', 'native API (generateContent)'))
      if (isVertexGeminiBaseUrl(profile.baseUrl)) {
        results.push(
          pass(
            'Vertex AI',
            `project ${profile.extras?.gcpProject ?? '(from ADC)'}, region ${profile.extras?.gcpRegion ?? 'global'}`,
          ),
        )
        break
      }
      {
        const listed = await listOpenAICompatibleModelsDetailed({
          baseUrl: profile.baseUrl,
          apiKey: profile.apiKey,
        })
        results.push(
          listed.ok
            ? pass('Models endpoint', `${listed.ids.length} models listed.`)
            : fail('Models endpoint', describeDiscoveryFailure(listed)),
        )
      }
      break
    }
    case 'mistral': {
      results.push(...(await checkOpenAICompat(profile.baseUrl, profile.apiKey)))
      break
    }
    case 'github_copilot': {
      const token = profile.extras?.githubToken ?? profile.apiKey
      results.push(
        token
          ? pass('GitHub Copilot token', 'present in profile')
          : fail('GitHub Copilot token', 'missing — re-run /provider GitHub Copilot flow.'),
      )
      results.push(...(await checkOpenAICompat(profile.baseUrl, token)))
      break
    }
    case 'codex_responses': {
      const request = resolveProviderRequest({ model: profile.model, baseUrl: profile.baseUrl })
      results.push(
        pass(
          'Codex transport',
          `model=${request.requestedModel} resolved=${request.resolvedModel}`,
        ),
      )
      results.push(...(await checkOpenAICompat(profile.baseUrl, profile.apiKey)))
      break
    }
    case 'openai_compat': {
      const baseUrl = profile.baseUrl.toLowerCase()
      if (baseUrl.includes('localhost:11434') || baseUrl.includes('localhost:11435')) {
        results.push(...(await checkOllamaProfile(profile.baseUrl, profile.model)))
      } else if (isXaiOAuthBaseUrl(profile.baseUrl)) {
        results.push(...(await checkXaiOAuthProfile(profile)))
      } else if (isKimiCodeBaseUrl(profile.baseUrl)) {
        results.push(...(await checkKimiOAuthProfile(profile)))
      } else if (isZaiCodingPlanBaseUrl(profile.baseUrl) && !profile.apiKey) {
        results.push(...(await checkZaiOAuthProfile(deps.zai ?? zaiDoctorDeps, profile.profileId)))
      } else {
        results.push(...(await checkOpenAICompat(profile.baseUrl, profile.apiKey)))
      }
      break
    }
    case 'bedrock':
    case 'vertex':
    case 'foundry': {
      results.push(
        pass(
          'Cloud transport',
          'reachability is governed by AWS/GCP/Azure SDK chains. No probe attempted.',
        ),
      )
      break
    }
    default:
      results.push(fail('Transport', `Unknown transport "${profile.transport}".`))
  }

  // Auto-mode capability: Claude models pass by canonical name; anything else
  // needs the forced tool-choice probe (classifierProbe.ts). Doctor always
  // re-probes (overwrites the cache) so it's the manual refresh path.
  const mainModel = getMainLoopModel()
  if (modelSupportsAutoMode(mainModel)) {
    results.push(
      pass(
        'Auto mode classifier',
        `${mainModel} is gated by model name — no probe needed.`,
      ),
    )
  } else {
    const key = getClassifierProbeKey({
      provider: profile.transport,
      baseUrl: profile.baseUrl,
      model: mainModel,
    })
    const probe = await probeClassifierCapability({ key, model: mainModel })
    results.push(
      probe.ok
        ? pass(
            'Auto mode classifier probe',
            'forced tool-choice honored — auto mode enabled for this model.',
          )
        : fail(
            'Auto mode classifier probe',
            `${probe.detail ?? 'probe failed'} — auto mode stays unavailable for this model.`,
          ),
    )
  }

  for (const result of results) {
    const marker = result.ok ? 'OK' : 'FAIL'
    lines.push(`[${marker}] ${result.label}${result.detail ? ` — ${result.detail}` : ''}`)
  }

  const failed = results.filter(r => !r.ok)
  lines.push('')
  lines.push(failed.length === 0 ? 'All checks passed.' : `${failed.length} check(s) failed.`)
  return lines.join('\n')
}

const ANTIGRAVITY_CLIENT_SOURCES = {
  profile: 'from this profile',
  env: 'from ANTIGRAVITY_OAUTH_CLIENT_ID / _SECRET',
} as const

/**
 * The stored Google login and the OAuth client its refreshes use (named by
 * source, never printed), then the calls agy makes at startup: account,
 * models, quota.
 */
async function checkAntigravityProfile(
  deps: AntigravityDoctorDeps,
  extras: ProviderProfileExtras | undefined,
): Promise<CheckResult[]> {
  const stored = await deps.readCredentials()
  if (!stored) {
    return [fail('Antigravity sign-in', 'Not signed in: run /provider → Google → Sign in with Google (Antigravity).')]
  }
  const results = [pass('Antigravity sign-in', stored.email ?? 'signed in')]
  const clientSource = antigravityOAuthClientSource(extras)
  results.push(
    clientSource
      ? pass('Antigravity OAuth client', ANTIGRAVITY_CLIENT_SOURCES[clientSource])
      : fail(
          'Antigravity OAuth client',
          'none, so the next token refresh fails: sign in again from /provider → Google → Sign in with Google (Antigravity), or set ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET.',
        ),
  )
  try {
    const account = await deps.loadCodeAssist()
    results.push(pass('Antigravity account', `project ${account.project}${account.tierName ? `, ${account.tierName}` : ''}`))
    const catalog = await deps.fetchCatalog(account.project)
    results.push(pass('Models', `${catalog.entries.length} available`))
    const buckets = await deps.retrieveQuota(account.project)
    results.push(
      pass(
        'Quota',
        buckets
          .map(bucket => `${bucket.group} ${bucket.window ?? ''}: ${Math.round((bucket.remainingFraction ?? 0) * 100)}% left`)
          .join('; ') || 'no limits reported',
      ),
    )
  } catch (error) {
    results.push(fail('Antigravity account', error instanceof Error ? error.message : String(error)))
  }
  return results
}

/** The Z.ai login: the session (refreshed), how long it lasts, then the quota call. */
async function checkZaiOAuthProfile(deps: ZaiDoctorDeps, profileId?: string): Promise<CheckResult[]> {
  const results: CheckResult[] = []
  let session: ZaiCredentialBlob | undefined
  try {
    session = (await deps.refresh({ profileId })).credentials
  } catch (error) {
    results.push(fail('Z.ai login refresh', error instanceof Error ? error.message : String(error)))
    session = await deps.readCredentials(profileId)
  }
  if (!session) {
    results.push(fail('Z.ai login', 'Not logged in: run /provider → Z.AI → Log in with Z.ai (browser).'))
    return results
  }
  if (session.businessExpiresAt <= Date.now()) {
    results.push(fail('Z.ai login', 'expired: run /provider → Z.AI → Log in with Z.ai (browser) again.'))
    return results
  }
  const daysLeft = Math.max(0, Math.floor((session.businessExpiresAt - Date.now()) / 86_400_000))
  results.push(
    pass('Z.ai login', `${session.email ?? 'logged in'} · key ${session.apiKeyId} · renews for ${daysLeft} more days`),
  )
  try {
    const quota = await deps.fetchQuota(session.accessToken)
    const windows = buildZaiLimitRows(quota.limits)
      .map(row => (row.kind === 'window' ? `${row.label} ${row.usedPercent}% used` : row.label))
      .join('; ')
    results.push(
      pass('Coding Plan quota', `${windows || 'no limits reported'}${quota.level ? ` (${quota.level})` : ''}`),
    )
  } catch (error) {
    results.push(fail('Coding Plan quota', error instanceof Error ? error.message : String(error)))
  }
  return results
}
