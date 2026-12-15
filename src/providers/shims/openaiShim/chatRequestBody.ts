// The Chat Completions request body _doOpenAIRequest sends, and the provider flags its send loop reads (moved from messagesClient.ts).
import { applyStableInputStubs, applyStableStubs } from 'src/agent/compact/stableStubState.js'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import { modelUsesKimiEffort } from 'src/providers/effort/effort.js'
import { getCachedOllamaModelInfo, isOllamaBaseUrl } from 'src/providers/model/ollamaModelInfo.js'
import { clampEffortToValues, reasoningEffortWireFor, resolveShimEffortValues } from 'src/providers/model/reasoningCatalog.js'
import { getGithubEndpointType, isLocalProviderUrl, type ResolvedProviderRequest } from 'src/providers/presets/providerConfig.js'
import type { ShimCreateParams } from 'src/providers/shims/codexShim.js'
import { convertMessages } from 'src/providers/shims/openaiShim/messageConverter.js'
import {
  isDeepSeekBaseUrl,
  isGeminiMode,
  isGithubModelsMode,
  isGlmCompatibleBaseUrl,
  isMistralMode,
  isMoonshotCompatibleBaseUrl,
  isOfficialOpenAIUrl,
  normalizeDeepSeekReasoningEffort,
} from 'src/providers/shims/openaiShim/providerModes.js'
import { convertTools } from 'src/providers/shims/openaiShim/toolConverter.js'

// An Anthropic model by name, however a gateway spells it: `claude-…`,
// `anthropic/…`, a Bedrock region prefix (`us.anthropic.claude-…`) or a bare
// family alias (`sonnet-4-6`).
const ANTHROPIC_MODEL_RE = /(?:^|[/.:])(?:claude|anthropic)\b|(?:^|[/.:])(?:sonnet|opus|haiku)-\d/i

export function buildChatRequestBody(
  request: ResolvedProviderRequest,
  params: ShimCreateParams,
) {
  // applyStableStubs runs at the API boundary so the stable bytes are
  // what goes on the wire. No ensureToolResultPairing analogue exists
  // here — convertMessages handles orphan tool_results downstream.
  const compressedMessages = applyStableInputStubs(
    applyStableStubs(
      params.messages as Array<{
        role: string
        message?: { role?: string; content?: unknown }
        content?: unknown
      }>,
    ),
  )
  const openaiMessages = convertMessages(compressedMessages, params.system, {
    // Moonshot/Kimi Code requires every assistant tool-call message to carry
    // reasoning_content when its thinking feature is active. DeepSeek does
    // the same for tool-call turns in thinking mode. Echo it back from the
    // thinking block we captured on the inbound response.
    preserveReasoningContent:
      isMoonshotCompatibleBaseUrl(request.baseUrl) ||
      isDeepSeekBaseUrl(request.baseUrl) ||
      isGlmCompatibleBaseUrl(request.baseUrl),
  })

  const body: Record<string, unknown> = {
    model: request.resolvedModel,
    messages: openaiMessages,
    stream: params.stream ?? false,
    store: false,
    // Official OpenAI only: a session-stable prompt_cache_key improves
    // cache routing (~8.5% hit-rate per OpenAI's own benchmarks) and 24h
    // retention keeps the prefix warm across pauses — caching has no
    // write surcharge and cached input is up to 90% off, so warmer is
    // strictly cheaper. Third-party OpenAI-compatible backends (Azure,
    // routers, local) may reject unknown params, so gate hard.
    ...(isOfficialOpenAIUrl(request.baseUrl) && {
      prompt_cache_key: getSessionId(),
      prompt_cache_retention: '24h',
    }),
  }
  // Convert max_tokens to max_completion_tokens for OpenAI API compatibility.
  // Azure OpenAI requires max_completion_tokens and does not accept max_tokens.
  // Ensure max_tokens is a valid positive number before using it.
  const maxTokensValue = typeof params.max_tokens === 'number' && params.max_tokens > 0
    ? params.max_tokens
    : undefined
  const maxCompletionTokensValue = typeof (params as Record<string, unknown>).max_completion_tokens === 'number'
    ? (params as Record<string, unknown>).max_completion_tokens as number
    : undefined

  if (maxTokensValue !== undefined) {
    body.max_completion_tokens = maxTokensValue
  } else if (maxCompletionTokensValue !== undefined) {
    body.max_completion_tokens = maxCompletionTokensValue
  }

  // Ollama is local but reports usage — with its KV cache in cached_tokens —
  // so it is asked; other local servers keep #13's strict-parser caution.
  const isOllama = isOllamaBaseUrl(request.baseUrl)
  const ollamaInfo = isOllama ? getCachedOllamaModelInfo(request.resolvedModel) : undefined
  if (params.stream && (!isLocalProviderUrl(request.baseUrl) || isOllama)) {
    body.stream_options = { include_usage: true }
  }

  const isGithub = isGithubModelsMode()
  const isMistral = isMistralMode()
  const isLocal = isLocalProviderUrl(request.baseUrl)

  const githubEndpointType = getGithubEndpointType(request.baseUrl)
  const isGithubCopilot = isGithub && githubEndpointType === 'copilot'
  const isGithubModels = isGithub && (githubEndpointType === 'models' || githubEndpointType === 'custom')

  const isMoonshot = isMoonshotCompatibleBaseUrl(request.baseUrl)
  const isDeepSeek = isDeepSeekBaseUrl(request.baseUrl)

  const isGlm = isGlmCompatibleBaseUrl(request.baseUrl)

  if ((isGithub || isMistral || isLocal || isMoonshot || isDeepSeek || isGlm) && body.max_completion_tokens !== undefined) {
    body.max_tokens = body.max_completion_tokens
    delete body.max_completion_tokens
  }

  // mistral and gemini don't recognize body.store — Gemini returns 400
  // "Invalid JSON payload received. Unknown name 'store': Cannot find field."
  // Moonshot direct API, Kimi Code's OpenAI-compatible coding endpoint,
  // and DeepSeek have not published support for the parameter either;
  // strip it preemptively to avoid the same class of error on strict-parse
  // providers. An Anthropic model rejects it on any route: a LiteLLM-style
  // gateway forwards it and the upstream answers 400.
  if (isMistral || isGeminiMode() || isMoonshot || isDeepSeek || isGlm || ANTHROPIC_MODEL_RE.test(request.resolvedModel)) {
    delete body.store
  }

  if (params.temperature !== undefined) body.temperature = params.temperature
  if (params.top_p !== undefined) body.top_p = params.top_p
  // Ollama's /v1 replaces a missing temperature/top_p with 1.0, over the
  // Modelfile. Send the Modelfile's; Claudin's own default of 1 yields too.
  if (ollamaInfo?.temperature !== undefined && (params.temperature === undefined || params.temperature === 1)) {
    body.temperature = ollamaInfo.temperature
  }
  if (ollamaInfo?.topP !== undefined && params.top_p === undefined) {
    body.top_p = ollamaInfo.topP
  }

  if (isDeepSeek) {
    const requestedThinkingType = (params.thinking as { type?: string } | undefined)?.type
    const deepSeekThinkingType =
      requestedThinkingType === 'disabled'
        ? 'disabled'
        : requestedThinkingType === 'enabled' || requestedThinkingType === 'adaptive'
          ? 'enabled'
          : undefined

    if (deepSeekThinkingType) {
      body.thinking = { type: deepSeekThinkingType }
    }

    if (deepSeekThinkingType === 'enabled') {
      const effort = request.reasoning?.effort
      if (effort) {
        body.reasoning_effort = normalizeDeepSeekReasoningEffort(effort)
      }
    }
  }

  if (isMoonshot) {
    // Kimi Code K3 uses OpenAI Chat Completions but its own thinking-effort
    // field instead of reasoning_effort. Captured from the official CLI.
    const effort = request.reasoning?.effort
    if (effort && modelUsesKimiEffort(request.resolvedModel)) {
      body.thinking = {
        type: 'enabled',
        effort,
        keep: 'all',
      }
    }
  }

  // Every other OpenAI-compatible endpoint. The levels come from the same
  // resolver `modelSupportsEffort` asks, so the picker cannot offer a level
  // this request would drop — the defect that let a gateway model advertise
  // "Xhigh effort" while the body carried no effort field at all. An endpoint
  // the catalog does not know returns undefined here and nothing is written;
  // DeepSeek and Moonshot are excluded by the resolver itself, so their
  // branches above stay the only writers for those hosts.
  const shimEffortValues = resolveShimEffortValues(
    request.baseUrl,
    request.resolvedModel,
  )
  if (shimEffortValues) {
    const effort = request.reasoning?.effort
    // Clamped, not passed through: a session effort carried over from another
    // model can be a level this one rejects (`medium` on a glm-5.3-flash,
    // which takes low/high/max and 400s on anything else).
    const clamped = effort ? clampEffortToValues(effort, shimEffortValues) : undefined
    if (clamped) {
      if (reasoningEffortWireFor(request.baseUrl) === 'reasoning.effort') {
        body.reasoning = { effort: clamped }
      } else {
        body.reasoning_effort = clamped
      }
    }
  }

  // Thinking off — the /config toggle, or a side query (title, summary)
  // that asks for none — reaches an Ollama thinking model as "none", which
  // Ollama maps to think=false. With thinking on, the server's default
  // (thinking) or the level above stands.
  if (ollamaInfo?.thinking && (params.thinking as { type?: string } | undefined)?.type === 'disabled') {
    body.reasoning_effort = 'none'
  }

  if (params.tools && params.tools.length > 0) {
    const converted = convertTools(
      params.tools as Array<{
        name: string
        description?: string
        input_schema?: Record<string, unknown>
        type?: string
      }>,
    )
    if (converted.length > 0) {
      body.tools = converted
      if (params.tool_choice) {
        const tc = params.tool_choice as { type?: string; name?: string }
        if (tc.type === 'auto') {
          body.tool_choice = 'auto'
        } else if (tc.type === 'tool' && tc.name) {
          body.tool_choice = {
            type: 'function',
            function: { name: tc.name },
          }
        } else if (tc.type === 'any') {
          body.tool_choice = 'required'
        } else if (tc.type === 'none') {
          body.tool_choice = 'none'
        }
      }
    }
  }

  return { body, isGithub, isLocal, isGithubCopilot, isGithubModels }
}
