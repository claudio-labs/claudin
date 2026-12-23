/**
 * A native-Gemini request sent to Antigravity: the generateContent body the
 * Gemini transport builds (request.ts), with the account's model variant and
 * its thinking setting, in the Code Assist envelope, always on
 * `streamGenerateContent?alt=sse`. backend.ts hands a request here when the
 * profile's base URL is Antigravity's; the answer goes back to stream.ts
 * unwrapped, so the rest of the Gemini path reads it as its own.
 *
 * The conversation is the session: every agent of it shares the
 * `sessionId` the implicit prompt cache keys on.
 *
 * The model and its effort are settled here, after the account's list has
 * loaded: an id the list no longer has goes as its default, and a family's
 * effort is resolved again — the shim resolved it before the list existed on
 * a process's first request, when a family's xhigh came back as high.
 */
import { getPromptId, getSessionId } from 'src/platform/bootstrap/state.js'
import { resolveAppliedEffort, type EffortValue } from 'src/providers/effort/effort.js'
import { clampEffortToValues } from 'src/providers/model/reasoningCatalog.js'
import type { ResolvedProviderRequest } from 'src/providers/presets/providerConfig.js'
import {
  antigravityEffortValues,
  antigravityModelOrDefault,
  antigravityThinkingConfig,
  resolveAntigravityModel,
} from 'src/providers/shims/gemini/antigravity/catalog.js'
import {
  antigravityApiError,
  codeAssistDeps,
  ensureAntigravityAccount,
  postCodeAssist,
  type CodeAssistDeps,
} from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import {
  agyJson,
  collapseAntigravityStream,
  unwrapAntigravityStream,
  wrapAntigravityRequest,
} from 'src/providers/shims/gemini/antigravity/envelope.js'
import { nextAntigravityRequestIds } from 'src/providers/shims/gemini/antigravity/identity.js'
import { buildGeminiRequestBody, type GeminiContent } from 'src/providers/shims/gemini/request.js'
import { geminiRequestKey, withRetryNudge } from 'src/providers/shims/gemini/retryNudge.js'
import type { ShimCreateParams } from 'src/providers/shims/codexShim.js'

const ANTHROPIC_MODEL_ID_RE = /^claude-/i

function sessionEffort(
  model: string,
  params: ShimCreateParams,
  shimEffort: string | undefined,
): string | undefined {
  const values = antigravityEffortValues(model)
  if (!values) return shimEffort
  const applied =
    params.effortValue === undefined ? undefined : resolveAppliedEffort(model, params.effortValue as EffortValue)
  return clampEffortToValues(typeof applied === 'string' ? applied : (shimEffort ?? 'high'), values)
}

export async function performAntigravityRequest(
  options: {
    request: ResolvedProviderRequest
    params: ShimCreateParams
    signal?: AbortSignal
  },
  // Built once, so the whole request stays on one account.
  deps: CodeAssistDeps = codeAssistDeps(),
): Promise<{ response: Response; requestKey: string }> {
  const { request, params } = options
  const account = await ensureAntigravityAccount(deps)
  const requested = antigravityModelOrDefault(request.resolvedModel)
  const effort = sessionEffort(requested, params, request.reasoning?.effort)
  const model = resolveAntigravityModel(requested, effort)
  const modelId = model?.id ?? requested
  const family = model?.family ?? (ANTHROPIC_MODEL_ID_RE.test(modelId) ? 'claude' : 'gemini')
  const body = buildGeminiRequestBody(params, {
    model: modelId,
    baseUrl: request.baseUrl,
    effort,
    // Claude on Code Assist takes its thinking back as thought text, the
    // signature on the call that followed it, as agy sends it.
    thoughtsInHistory: family === 'claude',
  })
  if (model) {
    const generationConfig = body.generationConfig as Record<string, unknown>
    const thinking = antigravityThinkingConfig(model, (params.thinking as { type?: string } | undefined)?.type === 'disabled')
    if (thinking) generationConfig.thinkingConfig = thinking
    else delete generationConfig.thinkingConfig
  }
  const contents = body.contents as GeminiContent[]
  const requestKey = geminiRequestKey(body)
  const ids = nextAntigravityRequestIds({
    cascadeId: getSessionId(),
    historyLength: contents.length,
    modelEnum: model?.modelEnum,
    family,
    promptId: getPromptId(),
  })
  const envelope = wrapAntigravityRequest({
    body: { ...body, contents: withRetryNudge(contents, requestKey) },
    project: account.project,
    model: modelId,
    ...ids,
  })

  const response = await postCodeAssist(
    'streamGenerateContent',
    agyJson(envelope),
    { signal: options.signal, query: '?alt=sse' },
    deps,
  )
  if (!response.ok) {
    throw antigravityApiError(
      response.status,
      await response.text().catch(() => 'unknown error'),
      response.headers,
      model ?? { id: modelId },
    )
  }
  return {
    response: params.stream ? unwrapAntigravityStream(response) : await collapseAntigravityStream(response),
    requestKey,
  }
}
