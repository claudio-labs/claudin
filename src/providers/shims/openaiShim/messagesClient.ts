/**
 * Anthropic SDK-shaped client that adapts every call to the active
 * OpenAI-compatible provider.
 *
 * Three classes:
 *  - `OpenAIShimMessages` — implements the `.messages.create()` surface.
 *    Drives the request (`_doRequest` dispatcher → `_doOpenAIRequest`
 *    Chat Completions branch / `performCodexRequest` Responses branch),
 *    parses streaming vs non-streaming responses, and returns objects
 *    that duck-type the Anthropic SDK's Message / Stream return values.
 *  - `OpenAIShimBeta` — mirrors `beta.messages` on the Anthropic SDK.
 *  - `createOpenAIShimClient` — factory; the only export consumed
 *    outside this module (see `client.ts:189` dynamic import).
 *
 * `_doOpenAIRequest` is intentionally kept as a single ~570-line block:
 * future decomposition into `bodyBuilder` + `requestRunner` is tracked
 * as a follow-up PR (see plan §"Decomposição interna").
 */

import { APIError } from '@anthropic-ai/sdk'
import {
  readCodexCredentialsAsync,
  refreshCodexAccessTokenIfNeeded,
} from 'src/providers/oauth/codexCredentials.js'
import { logForDebugging } from 'src/shared/debug.js'
import { isBareMode, isEnvTruthy } from 'src/shared/envUtils.js'
import { resolveGeminiCredential } from 'src/providers/oauth/geminiAuth.js'
import { hydrateGithubModelsTokenFromSecureStorage } from 'src/providers/oauth/githubModelsCredentials.js'
import { getAPIProvider } from 'src/providers/model/providers.js'
import {
  modelUsesKimiEffort,
  resolveAppliedEffort,
  type EffortValue,
} from 'src/providers/effort/effort.js'
import { redactSecretValueForDisplay } from 'src/providers/presets/providerProfile.js'
import { logApiCallEnd, logApiCallStart } from 'src/providers/transport/requestLogging.js'
import { stableStringify } from 'src/shared/data/stableStringify.js'
import {
  roughTokenCountEstimation,
  roughTokenCountEstimationForContent,
} from 'src/agent/context/tokenEstimation.js'
import {
  applyStableInputStubs,
  applyStableStubs,
} from 'src/agent/compact/stableStubState.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { buildAnthropicUsageFromRawUsage } from 'src/providers/cache/cacheMetrics.js'
import {
  codexStreamToAnthropic,
  collectCodexCompletedResponse,
  convertAnthropicMessagesToResponsesInput,
  convertCodexResponseToAnthropicMessage,
  convertToolsToResponsesTools,
  performCodexRequest,
  type ShimCreateParams,
} from 'src/providers/shims/codexShim.js'
import {
  CODEX_REPLAY_REFUSED_CODE,
  codexKeepAlivePingParams,
  codexReplayActive,
  responsesReplayActive,
} from 'src/providers/shims/codex/backend.js'
import { withWireFallback } from 'src/providers/presets/wireFallback.js'
import {
  geminiKeepAlivePingParams,
  geminiReplyContext,
  isGeminiNativeRequest,
  performGeminiRequest,
} from 'src/providers/shims/gemini/backend.js'
import { geminiCompatBaseUrl } from 'src/providers/shims/gemini/endpoints.js'
import {
  convertGeminiResponseToAnthropicMessage,
  geminiStreamToAnthropic,
} from 'src/providers/shims/gemini/stream.js'
import { fetchWithProxyRetry } from 'src/providers/transport/fetchWithProxyRetry.js'
import {
  buildOpenAICompatibilityErrorMessage,
  classifyOpenAIHttpFailure,
  classifyOpenAINetworkFailure,
} from 'src/providers/shims/openaiErrorClassification.js'
import {
  getGithubEndpointType,
  getLocalProviderRetryBaseUrls,
  isLocalProviderUrl,
  isXaiOAuthBaseUrl,
  resolveProviderRequest,
  resolveRuntimeCodexCredentials,
  shouldAttemptLocalToollessRetry,
  type ReasoningEffort,
} from 'src/providers/presets/providerConfig.js'
import {
  clampEffortToValues,
  reasoningEffortWireFor,
  resolveShimEffortValues,
} from 'src/providers/model/reasoningCatalog.js'
import {
  dropHeadersInPlace,
  resolveOAuthProviderAuth,
} from 'src/providers/shims/openaiShim/oauthProviderAuth.js'
import { stripThinkTags } from 'src/providers/shims/thinkTagSanitizer.js'
import { normalizeToolArguments } from 'src/providers/shims/toolArgumentNormalization.js'
import { getClaudinUserAgent } from 'src/providers/transport/userAgent.js'
import { buildCopilotDynamicHeaders } from 'src/providers/oauth/copilotHeaders.js'
import {
  COPILOT_HEADERS,
  GITHUB_429_BASE_DELAY_SEC,
  GITHUB_429_MAX_DELAY_SEC,
  GITHUB_429_MAX_RETRIES,
} from 'src/providers/shims/openaiShim/constants.js'
import { filterAnthropicHeaders, formatRetryAfterHint } from 'src/providers/shims/openaiShim/headers.js'
import { makeMessageId, sleepMs } from 'src/providers/shims/openaiShim/helpers.js'
import { convertMessages, convertSystemPrompt } from 'src/providers/shims/openaiShim/messageConverter.js'
import {
  isAzureOpenAIUrl,
  isDeepSeekBaseUrl,
  isGeminiMode,
  isGithubModelsMode,
  isGlmCompatibleBaseUrl,
  isMistralMode,
  isMoonshotCompatibleBaseUrl,
  isOfficialOpenAIUrl,
  isOpencodeZenBaseUrl,
  normalizeDeepSeekReasoningEffort,
} from 'src/providers/shims/openaiShim/providerModes.js'
import { extractReasoningMessage } from 'src/providers/shims/openaiShim/reasoningNormalizer.js'
import { openaiStreamToAnthropic, OpenAIShimStream } from 'src/providers/shims/openaiShim/streamParser.js'
import {
  localModelServerDispatcher,
  resolveShimIdleTimeoutMs,
} from 'src/providers/shims/openaiShim/fetchTimeout.js'
import {
  getCachedOllamaModelInfo,
  isOllamaBaseUrl,
  loadOllamaModelInfo,
  refreshOllamaLoadedContext,
} from 'src/providers/model/ollamaModelInfo.js'
import { getSessionId } from 'src/platform/bootstrap/state.js'

// An Anthropic model by name, however a gateway spells it: `claude-…`,
// `anthropic/…`, a Bedrock region prefix (`us.anthropic.claude-…`) or a bare
// family alias (`sonnet-4-6`).
const ANTHROPIC_MODEL_RE = /(?:^|[/.:])(?:claude|anthropic)\b|(?:^|[/.:])(?:sonnet|opus|haiku)-\d/i

import { convertTools } from 'src/providers/shims/openaiShim/toolConverter.js'
import { isHy3Model, recoverXmlToolCallsFromText } from 'src/providers/shims/openaiShim/xmlToolCallParser.js'
import type { SecretValueSource } from 'src/providers/shims/openaiShim/types.js'
import { redactUrlForDiagnostics } from 'src/providers/shims/openaiShim/urlRedaction.js'

// The rough token count of each request body the shim sent, keyed by its
// response: the fallback usage for a server that reports none counts what
// actually went on the wire — tools included, which were most of it.
const requestBodyTokens = new WeakMap<Response, number>()

// Responses the `openai_responses` wire answered. Its request can fall back
// to chat inside _doRequest (wireFallback.ts), so the reader is chosen by what
// actually answered, not by the transport the request resolved to.
const responsesApiAnswers = new WeakSet<Response>()

/**
 * Messages + system prompt, for a stream that did not come from a Chat
 * Completions body. The messages may be in either the internal Claudin format
 * ({ type, message: { content } }) or the Anthropic SDK format
 * ({ role, content }) — extract content and delegate to
 * roughTokenCountEstimationForContent which handles all block types (text,
 * tool_use, tool_result, image, etc.).
 */
function estimateMessagesAndSystemTokens(params: ShimCreateParams): number {
  let tokens = 0
  for (const msg of params.messages) {
    const m = msg as Record<string, unknown>
    const content = m.message
      ? (m.message as Record<string, unknown>).content
      : m.content
    if (content != null && typeof content !== 'string' && !Array.isArray(content)) continue
    tokens += roughTokenCountEstimationForContent(content ?? undefined)
  }
  if (typeof params.system === 'string') {
    tokens += roughTokenCountEstimation(params.system)
  } else if (Array.isArray(params.system)) {
    tokens += roughTokenCountEstimationForContent(params.system)
  }
  return tokens
}

class OpenAIShimMessages {
  private defaultHeaders: Record<string, string>
  private reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh'

  constructor(defaultHeaders: Record<string, string>, reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh') {
    this.defaultHeaders = filterAnthropicHeaders(defaultHeaders)
    this.reasoningEffort = reasoningEffort
  }

  /** How to send the keep-alive ping for `params` (src/agent/cache/anthropic/keepAlive.ts). */
  keepAlivePingParams(params: Record<string, unknown>): Record<string, unknown> | null {
    const model = typeof params.model === 'string' ? params.model : undefined
    const request = resolveProviderRequest({ model })
    const pingable = geminiKeepAlivePingParams(request, params)
    return pingable && codexKeepAlivePingParams(request, pingable)
  }

  create(
    params: ShimCreateParams,
    options?: { signal?: AbortSignal; headers?: Record<string, string> },
  ) {
    const self = this

    let httpResponse: Response | undefined

    const promise = (async () => {
      // An Ollama model's info (thinking, Modelfile sampling, context window)
      // is read before anything below asks for it — the effort levels first.
      const target = resolveProviderRequest({ model: params.model })
      if (isOllamaBaseUrl(target.baseUrl)) {
        await loadOllamaModelInfo(target.baseUrl, target.resolvedModel)
      }

      // Resolve the effort level that will actually be sent. This applies the
      // same precedence chain used by the Anthropic path (env override →
      // appState / /effort → model default) so OpenAI-compatible shims get a
      // consistent effective effort.
      const resolvedEffortValue = resolveAppliedEffort(
        params.model,
        params.effortValue as EffortValue | undefined,
      )
      const reasoningEffort: ReasoningEffort | undefined =
        resolvedEffortValue === 'low' ||
        resolvedEffortValue === 'medium' ||
        resolvedEffortValue === 'high' ||
        resolvedEffortValue === 'xhigh' ||
        resolvedEffortValue === 'max'
          ? resolvedEffortValue
          : self.reasoningEffort
      const request = resolveProviderRequest({
        model: params.model,
        reasoningEffortOverride: reasoningEffort,
      })
      const geminiNative = isGeminiNativeRequest(request.baseUrl)
      const response = await self._doRequest(request, params, options)
      httpResponse = response
      const isOllama = isOllamaBaseUrl(request.baseUrl)
      if (isOllama && !getCachedOllamaModelInfo(request.resolvedModel)?.contextWindow) {
        // The runner answered, so /api/ps now lists the context it runs with.
        void refreshOllamaLoadedContext(request.baseUrl, request.resolvedModel)
      }

      // Names of tools advertised on this request. Used to recover XML-embedded
      // tool calls (models that emit `<tool_call>…` as text) while rejecting
      // unknown names as prose rather than phantom tool_use blocks.
      const toolNames = new Set(
        (params.tools ?? [])
          .map(t => (t as { name?: unknown }).name)
          .filter((n): n is string => typeof n === 'string'),
      )

      if (geminiNative) {
        const reply = geminiReplyContext(response, params)
        return params.stream
          ? new OpenAIShimStream(geminiStreamToAnthropic(response, request.resolvedModel, reply))
          : convertGeminiResponseToAnthropicMessage(await response.json(), request.resolvedModel, reply)
      }

      if (params.stream) {
        const isResponsesStream = response.url?.includes('/responses')
        // Estimate input tokens so the fallback path (providers that don't
        // emit usage) can report non-zero input instead of 0.
        const estimatedInputTokens =
          requestBodyTokens.get(response) ?? estimateMessagesAndSystemTokens(params)
        const responsesApi = responsesApiAnswers.has(response)
        return new OpenAIShimStream(
          (request.transport === 'codex_responses' || responsesApi || isResponsesStream)
            ? codexStreamToAnthropic(response, request.resolvedModel, options?.signal, {
                captureCodexItems: responsesApi ? responsesReplayActive(request) : codexReplayActive(request),
              })
            : openaiStreamToAnthropic(response, request.resolvedModel, options?.signal, estimatedInputTokens, toolNames, {
                kvCache: isOllama,
              }),
        )
      }

      if (request.transport === 'codex_responses' || responsesApiAnswers.has(response)) {
        const data = await collectCodexCompletedResponse(response, options?.signal)
        return convertCodexResponseToAnthropicMessage(
          data,
          request.resolvedModel,
          { captureCodexItems: responsesReplayActive(request) },
        )
      }

      const isResponsesNonStream = response.url?.includes('/responses')
      if (isResponsesNonStream || (request.transport === 'chat_completions' && isGithubModelsMode())) {
        const contentType = response.headers.get('content-type') ?? ''
        if (contentType.includes('application/json')) {
          const parsed = await response.json() as Record<string, unknown>
          if (
            parsed &&
            typeof parsed === 'object' &&
            ('output' in parsed || 'incomplete_details' in parsed)
          ) {
            return convertCodexResponseToAnthropicMessage(
              parsed,
              request.resolvedModel,
            )
          }
          return self._convertNonStreamingResponse(parsed, request.resolvedModel, toolNames, { kvCache: isOllama })
        }
      }

      const contentType = response.headers.get('content-type') ?? ''
      if (contentType.includes('application/json')) {
        const data = await response.json()
        return self._convertNonStreamingResponse(data, request.resolvedModel, toolNames, { kvCache: isOllama })
      }

      const textBody = await response.text().catch(() => '')
      throw APIError.generate(
        response.status,
        undefined,
        `OpenAI API error ${response.status}: unexpected response: ${textBody.slice(0, 500)}`,
        response.headers as unknown as Headers,
      )
    })()

      ; (promise as unknown as Record<string, unknown>).withResponse =
        async () => {
          const data = await promise
          return {
            data,
            response: httpResponse ?? new Response(),
            request_id:
              httpResponse?.headers.get('x-request-id') ?? makeMessageId(),
          }
        }

    return promise
  }

  private async _doRequest(
    request: ReturnType<typeof resolveProviderRequest>,
    params: ShimCreateParams,
    options?: { signal?: AbortSignal; headers?: Record<string, string> },
  ): Promise<Response> {
    const githubEndpointType = getGithubEndpointType(request.baseUrl)
    const isGithubMode = isGithubModelsMode()
    const isGithubWithCodexTransport = isGithubMode && request.transport === 'codex_responses'

    if (isGeminiNativeRequest(request.baseUrl)) {
      return performGeminiRequest({
        request,
        params,
        defaultHeaders: {
          ...this.defaultHeaders,
          ...filterAnthropicHeaders(options?.headers),
        },
        signal: options?.signal,
      })
    }

    if (request.transport === 'openai_responses') {
      return this._doResponsesApiRequest(request, params, options)
    }

    if (isGithubWithCodexTransport) {
      const profile = tryGetActiveProvider()
      const apiKey =
        profile?.extras?.githubToken ??
        profile?.apiKey ??
        ''
      if (!apiKey) {
        throw new Error(
          'GitHub Copilot auth is required. Run /provider and choose GitHub Copilot.',
        )
      }

      return performCodexRequest({
        request,
        credentials: {
          apiKey,
          source: 'env',
        },
        params,
        defaultHeaders: {
          ...this.defaultHeaders,
          ...filterAnthropicHeaders(options?.headers),
          ...COPILOT_HEADERS,
          ...buildCopilotDynamicHeaders(params.messages),
        },
        signal: options?.signal,
      })
    }

    if (request.transport === 'codex_responses' && !isGithubMode) {
      const refreshResult = await refreshCodexAccessTokenIfNeeded().catch(
        async error => {
          logForDebugging(
            `[codex] access token refresh failed before request: ${error instanceof Error ? error.message : String(error)}`,
            { level: 'warn' },
          )
          return {
            refreshed: false,
            credentials: await readCodexCredentialsAsync(),
          }
        },
      )
      const credentials = resolveRuntimeCodexCredentials({
        storedCredentials: refreshResult.credentials,
      })
      if (!credentials.apiKey) {
        const oauthHint = isBareMode() ? '' : ', choose Codex OAuth in /provider'
        const authHint = credentials.authPath
          ? `${oauthHint} or place a Codex auth.json at ${credentials.authPath}`
          : oauthHint
        const safeModel =
          redactSecretValueForDisplay(request.requestedModel, process.env as SecretValueSource) ??
          'the requested model'
        throw new Error(
          `Codex auth is required for ${safeModel}. Set CODEX_API_KEY${authHint}.`,
        )
      }
      if (!credentials.accountId) {
        throw new Error(
          'Codex auth is missing chatgpt_account_id. Re-login with Codex OAuth, the Codex CLI, or set CHATGPT_ACCOUNT_ID/CODEX_ACCOUNT_ID.',
        )
      }

      return performCodexRequest({
        request,
        credentials,
        params,
        defaultHeaders: {
          ...this.defaultHeaders,
          ...filterAnthropicHeaders(options?.headers),
        },
        signal: options?.signal,
      })
    }

    return this._doOpenAIRequest(request, params, options)
  }

  /**
   * An openai_compat profile on a host the wire table sends to its Responses
   * API (compatWires.ts): the Codex request builder, with the profile's key
   * and none of the Codex backend's headers. Effort is clamped as on the chat
   * path. A first request the host rejects goes out again over chat, and the
   * pair stays there (wireFallback.ts).
   */
  private async _doResponsesApiRequest(
    request: ReturnType<typeof resolveProviderRequest>,
    params: ShimCreateParams,
    options?: { signal?: AbortSignal; headers?: Record<string, string> },
  ): Promise<Response> {
    const profile = tryGetActiveProvider()
    const oauthAuth = await resolveOAuthProviderAuth(profile)
    const apiKey = profile?.apiKey ?? oauthAuth.accessToken ?? ''
    const levels = resolveShimEffortValues(request.baseUrl, request.resolvedModel)
    const effort = request.reasoning?.effort
    const clamped = effort && levels ? clampEffortToValues(effort, levels) : effort
    return withWireFallback(
      { wire: 'responses', baseUrl: request.baseUrl, model: request.resolvedModel },
      {
        primary: async () => {
          const response = await performCodexRequest({
            // The body forwards the level as the host's catalog spells it.
            request: {
              ...request,
              reasoning: clamped && clamped !== 'default' ? { effort: clamped as ReasoningEffort } : undefined,
            },
            credentials: { apiKey, source: 'env' },
            params,
            defaultHeaders: {
              ...this.defaultHeaders,
              ...filterAnthropicHeaders(options?.headers),
              ...(oauthAuth.userAgent && { 'User-Agent': oauthAuth.userAgent }),
            },
            authHeaders: isAzureOpenAIUrl(request.baseUrl) ? { 'api-key': apiKey } : undefined,
            signal: options?.signal,
          })
          responsesApiAnswers.add(response)
          return response
        },
        chat: () => this._doOpenAIRequest({ ...request, transport: 'chat_completions' }, params, options),
        // A replayed reasoning item the host cannot decrypt (one from another
        // account or backend) is the thinking-strip retry's to answer.
        keepsWire: body => body.includes(CODEX_REPLAY_REFUSED_CODE),
      },
    )
  }

  private async _doOpenAIRequest(
    request: ReturnType<typeof resolveProviderRequest>,
    params: ShimCreateParams,
    options?: { signal?: AbortSignal; headers?: Record<string, string> },
  ): Promise<Response> {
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

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.defaultHeaders,
      ...filterAnthropicHeaders(options?.headers),
      // Override upstream "claude-cli" User-Agent with Claudin branding
      'User-Agent': getClaudinUserAgent(),
    }

    const isGemini = isGeminiMode()
    // Every provider preset (including MiniMax/Bankr/Github) flows through
    // the active profile resolver — no MINIMAX_API_KEY / BNKR_API_KEY /
    // GITHUB_TOKEN env escapes are needed here.
    const profileForKey = tryGetActiveProvider()

    // OAuth-web providers on the openai_compat transport (xAI / Grok, Kimi Code, Z.ai):
    // swap in the rotated Bearer token from secure storage and collect any
    // provider-specific UA / device headers / headers to drop. All the per-provider
    // branching lives in the helper; here we just apply what it returns. A stale
    // access token would 401, force-refresh via withRetry, and retry.
    const oauthAuth = await resolveOAuthProviderAuth(profileForKey)

    const apiKey =
      profileForKey?.apiKey ??
      profileForKey?.extras?.githubToken ??
      oauthAuth.accessToken ??
      ''
    // Detect Azure endpoints by hostname (not raw URL) to prevent bypass via
    // path segments like https://evil.com/cognitiveservices.azure.com/
    const isAzure = isAzureOpenAIUrl(request.baseUrl)

    let isBankr = false
    try {
      isBankr = request.baseUrl.toLowerCase().includes('bankr')
    } catch { /* malformed URL — not Bankr */ }

    if (apiKey) {
      if (isAzure) {
        // Azure uses api-key header instead of Bearer token
        headers['api-key'] = apiKey
      } else if (isBankr) {
        // Bankr uses X-API-Key header instead of Bearer token
        headers['X-API-Key'] = apiKey
      } else {
        headers.Authorization = `Bearer ${apiKey}`
      }
      // OAuth-web provider UA + device headers (xAI honest UA; Kimi Code's
      // CLI UA + `X-Msh-*`, required on every coding request; ZCode's set for a
      // Z.ai login, which also drops Claudin's identity headers). The helper only
      // populates these when the active provider warrants them.
      if (oauthAuth.userAgent) {
        headers['User-Agent'] = oauthAuth.userAgent
      }
      if (oauthAuth.deviceHeaders) {
        Object.assign(headers, oauthAuth.deviceHeaders)
      }
      dropHeadersInPlace(headers, oauthAuth.dropHeaders)
    } else if (isGemini) {
      const geminiCredential = await resolveGeminiCredential(process.env)
      if (geminiCredential.kind !== 'none') {
        headers.Authorization = `Bearer ${geminiCredential.credential}`
        if (geminiCredential.kind !== 'api-key' && 'projectId' in geminiCredential && geminiCredential.projectId) {
          headers['x-goog-user-project'] = geminiCredential.projectId
        }
      }
    }

    if (isGithubCopilot) {
      Object.assign(
        headers,
        COPILOT_HEADERS,
        buildCopilotDynamicHeaders(params.messages),
      )
    } else if (isGithubModels) {
      headers['Accept'] = 'application/vnd.github+json'
      headers['X-GitHub-Api-Version'] = '2022-11-28'
    }

    // xAI / Grok: the prompt-cache routing key is an HTTP header, not a body
    // field — `prompt_cache_key` is documented only for xAI's Responses
    // endpoint, and we ride Chat Completions. xAI caches implicitly on prefix
    // match; a session-stable `x-grok-conv-id` routes every request of one
    // conversation to the same server, which is where that cache entry lives.
    // `/clear` regenerates the session id (a new conversation, correctly routed
    // elsewhere) and `/resume` restores the original, routing back to the
    // server that may still hold the prefix. `isXaiOAuthBaseUrl` is an exact
    // host check despite its name, so this covers the API-key profile too and
    // reaches no other OpenAI-compatible backend.
    // Killswitch: CLAUDIN_DISABLE_XAI_CONV_ID=1.
    if (
      isXaiOAuthBaseUrl(request.baseUrl) &&
      !isEnvTruthy(process.env.CLAUDIN_DISABLE_XAI_CONV_ID)
    ) {
      headers['x-grok-conv-id'] = getSessionId()
    }

    // OpenCode Zen / GO (`opencode.ai/zen/...`): the gateway asks external
    // clients to identify each conversation with a session-stable
    // `x-opencode-session` header so it can optimize routing and prompt
    // caching (opencode's Go docs list it as a client requirement, next to
    // "identify yourself with your own user agent" — which the
    // `getClaudinUserAgent()` override above already satisfies). Same
    // session semantics as `x-grok-conv-id`: `/clear` regenerates the id
    // (a new conversation, correctly routed elsewhere) and `/resume`
    // restores the original, routing back to the server that may still
    // hold the prefix. `isOpencodeZenBaseUrl` is an exact host + `/zen`
    // path check, so it covers both the `opencode-zen` and `opencode-go`
    // presets and reaches no other OpenAI-compatible backend.
    // Killswitch: CLAUDIN_DISABLE_OPENCODE_SESSION_ID=1.
    if (
      isOpencodeZenBaseUrl(request.baseUrl) &&
      !isEnvTruthy(process.env.CLAUDIN_DISABLE_OPENCODE_SESSION_ID)
    ) {
      headers['x-opencode-session'] = getSessionId()
    }

    const buildChatCompletionsUrl = (baseUrl: string): string => {
      // Azure Cognitive Services / Azure OpenAI require a deployment-specific
      // path and an api-version query parameter.
      if (isAzure) {
        const apiVersion = process.env.AZURE_OPENAI_API_VERSION ?? '2024-12-01-preview'
        const deployment = request.resolvedModel ?? profileForKey?.model ?? 'gpt-4o'

        // If base URL already contains /deployments/, use it as-is with api-version.
        if (/\/deployments\//i.test(baseUrl)) {
          const normalizedBase = baseUrl.replace(/\/+$/, '')
          return `${normalizedBase}/chat/completions?api-version=${apiVersion}`
        }

        // Strip trailing /v1 or /openai/v1 if present, then build Azure path.
        const normalizedBase = baseUrl
          .replace(/\/(openai\/)?v1\/?$/, '')
          .replace(/\/+$/, '')

        return `${normalizedBase}/openai/deployments/${deployment}/chat/completions?api-version=${apiVersion}`
      }

      return `${baseUrl}/chat/completions`
    }

    const localRetryBaseUrls = isLocal
      ? getLocalProviderRetryBaseUrls(request.baseUrl)
      : []

    let activeBaseUrl = isGemini ? geminiCompatBaseUrl(request.baseUrl) : request.baseUrl
    let chatCompletionsUrl = buildChatCompletionsUrl(activeBaseUrl)
    const attemptedLocalBaseUrls = new Set<string>([activeBaseUrl])
    let didRetryWithoutTools = false

    const promoteNextLocalBaseUrl = (
      reason: 'endpoint_not_found' | 'localhost_resolution_failed',
    ): boolean => {
      for (const candidateBaseUrl of localRetryBaseUrls) {
        if (attemptedLocalBaseUrls.has(candidateBaseUrl)) {
          continue
        }

        const previousUrl = chatCompletionsUrl
        attemptedLocalBaseUrls.add(candidateBaseUrl)
        activeBaseUrl = candidateBaseUrl
        chatCompletionsUrl = buildChatCompletionsUrl(activeBaseUrl)

        logForDebugging(
          `[OpenAIShim] self-heal retry reason=${reason} method=POST from=${redactUrlForDiagnostics(previousUrl)} to=${redactUrlForDiagnostics(chatCompletionsUrl)} model=${request.resolvedModel}`,
          { level: 'warn' },
        )

        return true
      }

      return false
    }

    // WHY: byte-identity required for implicit prefix caching in
    // OpenAI/Kimi/DeepSeek. stableStringify sorts object keys at every
    // depth so spurious insertion-order differences across rebuilds of
    // `body` (spread-merge, conditional assignments above) don't bust
    // the provider's prefix hash.
    let serializedBody = stableStringify(body)

    const refreshSerializedBody = (): void => {
      serializedBody = stableStringify(body)
    }

    // Bun reads `timeout` (its fetch idle timeout); under Node a local server
    // gets its own undici Agent carrying the same value (fetchTimeout.ts).
    const idleTimeoutMs = resolveShimIdleTimeoutMs(request.baseUrl)
    const buildFetchInit = () => ({
      method: 'POST' as const,
      headers,
      body: serializedBody,
      signal: options?.signal,
      timeout: idleTimeoutMs,
      ...(isLocal && { dispatcher: localModelServerDispatcher(idleTimeoutMs) }),
    })

    const maxSelfHealAttempts = isLocal
      ? localRetryBaseUrls.length + 1
      : 0
    const maxAttempts = (isGithub ? GITHUB_429_MAX_RETRIES : 1) + maxSelfHealAttempts

    // The annotation lives on the CONST, not on the arrow: TypeScript only
    // treats a call as never-returning (and therefore terminating, for
    // control-flow analysis) when the callee is a function declaration or a
    // const with an explicit type annotation. Without it `response` stays
    // `Response | undefined` after every catch that ends in one of these.
    const throwClassifiedTransportError: (
      error: unknown,
      requestUrl: string,
      preclassifiedFailure?: ReturnType<typeof classifyOpenAINetworkFailure>,
    ) => never = (error, requestUrl, preclassifiedFailure) => {
      if (options?.signal?.aborted) {
        throw error
      }

      const failure =
        preclassifiedFailure ??
        classifyOpenAINetworkFailure(error, {
          url: requestUrl,
        })
      const redactedUrl = redactUrlForDiagnostics(requestUrl)
      const safeMessage =
        redactSecretValueForDisplay(
          failure.message,
          process.env as SecretValueSource,
        ) || 'Request failed'

      logForDebugging(
        `[OpenAIShim] transport failure category=${failure.category} retryable=${failure.retryable} code=${failure.code ?? 'unknown'} method=POST url=${redactedUrl} model=${request.resolvedModel} message=${safeMessage}`,
        { level: 'warn' },
      )

      throw APIError.generate(
        503,
        undefined,
        buildOpenAICompatibilityErrorMessage(
          `OpenAI API transport error: ${safeMessage}${failure.code ? ` (code=${failure.code})` : ''}`,
          failure,
        ),
        new Headers(),
      )
    }

    const throwClassifiedHttpError: (
      status: number,
      errorBody: string,
      parsedBody: object | undefined,
      responseHeaders: Headers,
      requestUrl: string,
      rateHint?: string,
      preclassifiedFailure?: ReturnType<typeof classifyOpenAIHttpFailure>,
    ) => never = (
      status,
      errorBody,
      parsedBody,
      responseHeaders,
      requestUrl,
      rateHint = '',
      preclassifiedFailure,
    ) => {
      const failure =
        preclassifiedFailure ??
        classifyOpenAIHttpFailure({
          status,
          body: errorBody,
          headers: responseHeaders,
        })
      const redactedUrl = redactUrlForDiagnostics(requestUrl)

      logForDebugging(
        `[OpenAIShim] request failed category=${failure.category} retryable=${failure.retryable} status=${status} method=POST url=${redactedUrl} model=${request.resolvedModel}`,
        { level: 'warn' },
      )

      const message = buildOpenAICompatibilityErrorMessage(
        `OpenAI API error ${status}: ${errorBody}${rateHint}`,
        failure,
      )
      const error = APIError.generate(status, parsedBody, message, responseHeaders)
      // Handed a parsed body, the SDK builds the message from the body and
      // drops this one — the category marker and hint withRetry and the error
      // mapper read. The body stays on the error as `error.error`.
      error.message = `${status} ${message}`
      throw error
    }

    let response: Response | undefined
    // `logProvider` is the human-readable bucket for analytics/logging only.
    // `dispatcherProvider` MUST match the canonical APIProvider value used by
    // buildFetch() in client.ts so that disableKeepAlive/markProviderH1Only
    // invalidate the same per-provider Agent end-to-end (otherwise the shim
    // and the SDK paths would maintain divergent dispatcher buckets for the
    // same physical endpoint — invalidations from one path wouldn't reach
    // the other, breaking stale-pool eviction and h2-fallback stickiness).
    const logProvider = request.baseUrl.includes('nvidia') ? 'nvidia-nim'
      : request.baseUrl.includes('minimax') ? 'minimax'
      : request.baseUrl.includes('localhost:11434') || request.baseUrl.includes('localhost:11435') ? 'ollama'
      : request.baseUrl.includes('anthropic') ? 'anthropic'
      : 'openai'
    const dispatcherProvider = getAPIProvider()
    const { correlationId, startTime } = logApiCallStart(logProvider, request.resolvedModel)
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        response = await fetchWithProxyRetry(
          chatCompletionsUrl,
          buildFetchInit(),
          // A local server keeps the Agent above: the per-provider one would
          // replace it and bring back undici's 300 s headersTimeout.
          { provider: isLocal ? undefined : dispatcherProvider },
        )
      } catch (error) {
        const isAbortError =
          options?.signal?.aborted === true ||
          (typeof DOMException !== 'undefined' &&
            error instanceof DOMException &&
            error.name === 'AbortError') ||
          (typeof error === 'object' &&
            error !== null &&
            'name' in error &&
            error.name === 'AbortError')

        if (isAbortError) {
          throw error
        }

        const failure = classifyOpenAINetworkFailure(error, {
          url: chatCompletionsUrl,
        })

        if (
          isLocal &&
          failure.category === 'localhost_resolution_failed' &&
          promoteNextLocalBaseUrl('localhost_resolution_failed')
        ) {
          continue
        }

        throwClassifiedTransportError(error, chatCompletionsUrl, failure)
      }

      if (response.ok) {
        requestBodyTokens.set(response, roughTokenCountEstimation(serializedBody))
        let tokensIn = 0
        let tokensOut = 0
        // Skip clone() for streaming responses - it blocks until full body is received,
        // defeating the purpose of streaming. Usage data is already sent via
        // stream_options: { include_usage: true } and can be extracted from the stream.
        if (!params.stream) {
          try {
            const clone = response.clone()
            const data = await clone.json()
            tokensIn = data.usage?.prompt_tokens ?? 0
            tokensOut = data.usage?.completion_tokens ?? 0
          } catch { /* ignore */ }
        }
        logApiCallEnd(correlationId, startTime, request.resolvedModel, 'success', tokensIn, tokensOut, false)
        return response
      }

      if (
        isGithub &&
        response.status === 429 &&
        attempt < maxAttempts - 1
      ) {
        await response.text().catch(() => {})
        const delaySec = Math.min(
          GITHUB_429_BASE_DELAY_SEC * 2 ** attempt,
          GITHUB_429_MAX_DELAY_SEC,
        )
        await sleepMs(delaySec * 1000)
        continue
      }
      // Read body exactly once here — Response body is a stream that can only
      // be consumed a single time.
      const errorBody = await response.text().catch(() => 'unknown error')
      const rateHint =
        isGithub && response.status === 429 ? formatRetryAfterHint(response) : ''

      // If GitHub Copilot returns error about /chat/completions,
      // try the /responses endpoint (needed for GPT-5+ models)
      if (isGithub && response.status === 400) {
        if (errorBody.includes('/chat/completions') || errorBody.includes('not accessible')) {
          const responsesUrl = `${request.baseUrl}/responses`
          const responsesBody: Record<string, unknown> = {
            model: request.resolvedModel,
            input: convertAnthropicMessagesToResponsesInput(
              params.messages as Array<{
                role?: string
                message?: { role?: string; content?: unknown }
                content?: unknown
              }>,
            ),
            stream: params.stream ?? false,
            store: false,
            // Same gating as the chat-completions body above.
            ...(isOfficialOpenAIUrl(request.baseUrl) && {
              prompt_cache_key: getSessionId(),
              prompt_cache_retention: '24h',
            }),
          }

          if (!Array.isArray(responsesBody.input) || responsesBody.input.length === 0) {
            responsesBody.input = [
              {
                type: 'message',
                role: 'user',
                content: [{ type: 'input_text', text: '' }],
              },
            ]
          }

          const systemText = convertSystemPrompt(params.system)
          if (systemText) {
            responsesBody.instructions = systemText
          }

          if (body.max_tokens !== undefined) {
            responsesBody.max_output_tokens = body.max_tokens
          }

          if (params.tools && params.tools.length > 0) {
            const convertedTools = convertToolsToResponsesTools(
              params.tools as Array<{
                name?: string
                description?: string
                input_schema?: Record<string, unknown>
              }>,
            )
            if (convertedTools.length > 0) {
              responsesBody.tools = convertedTools
            }
          }

          let responsesResponse: Response
          try {
            responsesResponse = await fetchWithProxyRetry(responsesUrl, {
              method: 'POST',
              headers,
              body: stableStringify(responsesBody),
              signal: options?.signal,
            }, { provider: dispatcherProvider })
          } catch (error) {
            throwClassifiedTransportError(error, responsesUrl)
          }

          if (responsesResponse.ok) {
            return responsesResponse
          }
          const responsesErrorBody = await responsesResponse.text().catch(() => 'unknown error')
          const responsesFailure = classifyOpenAIHttpFailure({
            status: responsesResponse.status,
            body: responsesErrorBody,
            headers: responsesResponse.headers as unknown as Headers,
          })
          let responsesErrorResponse: object | undefined
          try { responsesErrorResponse = JSON.parse(responsesErrorBody) } catch { /* raw text */ }
          throwClassifiedHttpError(
            responsesResponse.status,
            responsesErrorBody,
            responsesErrorResponse,
            responsesResponse.headers,
            responsesUrl,
            '',
            responsesFailure,
          )
        }
      }

      const failure = classifyOpenAIHttpFailure({
        status: response.status,
        body: errorBody,
        headers: response.headers as unknown as Headers,
      })

      if (
        isLocal &&
        failure.category === 'endpoint_not_found' &&
        promoteNextLocalBaseUrl('endpoint_not_found')
      ) {
        continue
      }

      const hasToolsPayload =
        Array.isArray(body.tools) &&
        body.tools.length > 0

      if (
        !didRetryWithoutTools &&
        failure.category === 'tool_call_incompatible' &&
        shouldAttemptLocalToollessRetry({
          baseUrl: activeBaseUrl,
          hasTools: hasToolsPayload,
        })
      ) {
        didRetryWithoutTools = true
        delete body.tools
        delete body.tool_choice
        refreshSerializedBody()

        logForDebugging(
          `[OpenAIShim] self-heal retry reason=tool_call_incompatible mode=toolless method=POST url=${redactUrlForDiagnostics(chatCompletionsUrl)} model=${request.resolvedModel}`,
          { level: 'warn' },
        )
        continue
      }

      let errorResponse: object | undefined
      try { errorResponse = JSON.parse(errorBody) } catch { /* raw text */ }
      throwClassifiedHttpError(
        response.status,
        errorBody,
        errorResponse,
        response.headers as unknown as Headers,
        chatCompletionsUrl,
        rateHint,
        failure,
      )
    }

    throw APIError.generate(
      500, undefined, 'OpenAI shim: request loop exited unexpectedly',
      new Headers(),
    )
  }

  private _convertNonStreamingResponse(
    data: {
      id?: string
      model?: string
      choices?: Array<{
        message?: {
          role?: string
          content?:
            | string
            | null
            | Array<{ type?: string; text?: string }>
          reasoning_content?: string | null
          // Aliases used by other OpenAI-compat providers (OpenRouter, etc.).
          reasoning?: string | null
          reasoning_text?: string | null
          tool_calls?: Array<{
            id: string
            function: { name: string; arguments: string }
            extra_content?: Record<string, unknown>
          }>
        }
        finish_reason?: string
      }>
      usage?: {
        prompt_tokens?: number
        completion_tokens?: number
        prompt_tokens_details?: {
          cached_tokens?: number
        }
      }
    },
    model: string,
    toolNames?: Set<string>,
    opts: { kvCache?: boolean } = {},
  ) {
    const choice = data.choices?.[0]
    const content: Array<Record<string, unknown>> = []
    // Set when XML-embedded tool calls are recovered from the message text, so
    // the stop reason is rewritten to tool_use below.
    let recoveredXmlToolUse = false

    // Some reasoning models (e.g. GLM-5) put their chain-of-thought in a
    // reasoning field while content stays null. Different providers use
    // different aliases (`reasoning_content`, `reasoning`, `reasoning_text`,
    // `thinking`) — normalize via extractReasoningMessage. Preserve it as a
    // thinking block; do not surface it as visible assistant text.
    const reasoningText = extractReasoningMessage(
      (choice?.message ?? {}) as Record<string, unknown>,
    )
    if (reasoningText) {
      content.push({ type: 'thinking', thinking: reasoningText })
    }
    const rawContent =
      choice?.message?.content !== '' && choice?.message?.content != null
        ? choice?.message?.content
        : null
    if (typeof rawContent === 'string' && rawContent) {
      // Recover XML-embedded tool calls (GLM/Qwen/Hermes/HY3 emit `<tool_call>…`
      // as text instead of structured tool_calls). Gated by the request tool set
      // and the kill-switch; unknown names / no parse fall through to plain text.
      const xmlEnabled =
        !!toolNames &&
        toolNames.size > 0 &&
        !isEnvTruthy(process.env.CLAUDIN_DISABLE_XML_TOOL_CALLS)
      const recovered = xmlEnabled
        ? recoverXmlToolCallsFromText(rawContent, {
          allowHy3: isHy3Model(model),
          toolNames,
        })
        : null
      if (recovered) {
        if (recovered.visibleText) {
          content.push({ type: 'text', text: recovered.visibleText })
        }
        for (const tc of recovered.calls) {
          content.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: normalizeToolArguments(tc.name, JSON.stringify(tc.arguments)),
          })
        }
        recoveredXmlToolUse = true
      } else {
        content.push({
          type: 'text',
          text: stripThinkTags(rawContent),
        })
      }
    } else if (Array.isArray(rawContent) && rawContent.length > 0) {
      const parts: string[] = []
      for (const part of rawContent) {
        if (
          part &&
          typeof part === 'object' &&
          part.type === 'text' &&
          typeof part.text === 'string'
        ) {
          parts.push(part.text)
        }
      }
      const joined = parts.join('\n')
      if (joined) {
        content.push({
          type: 'text',
          text: stripThinkTags(joined),
        })
      }
    }

    if (choice?.message?.tool_calls) {
      for (const tc of choice.message.tool_calls) {
        const input = normalizeToolArguments(tc.function.name, tc.function.arguments)
        content.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function.name,
          input,
          ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
          // Extract Gemini signature from extra_content
          ...((tc.extra_content?.google as any)?.thought_signature
            ? { signature: (tc.extra_content?.google as any).thought_signature }
            : {}),
        })
      }
    }

    const stopReason =
      recoveredXmlToolUse || choice?.finish_reason === 'tool_calls'
        ? 'tool_use'
        : choice?.finish_reason === 'length'
          ? 'max_tokens'
          : 'end_turn'

    if (choice?.finish_reason === 'content_filter' || choice?.finish_reason === 'safety') {
      content.push({
        type: 'text',
        text: '\n\n[Content blocked by provider safety filter]',
      })
    }

    return {
      id: data.id ?? makeMessageId(),
      type: 'message',
      role: 'assistant',
      content,
      model: data.model ?? model,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: buildAnthropicUsageFromRawUsage(
        data.usage as unknown as Record<string, unknown> | undefined,
        { kvCache: opts.kvCache },
      ),
    }
  }
}

class OpenAIShimBeta {
  messages: OpenAIShimMessages
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh'

  constructor(defaultHeaders: Record<string, string>, reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh') {
    this.messages = new OpenAIShimMessages(defaultHeaders, reasoningEffort)
    this.reasoningEffort = reasoningEffort
  }
}

export function createOpenAIShimClient(options: {
  defaultHeaders?: Record<string, string>
  maxRetries?: number
  timeout?: number
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh'
}): unknown {
  hydrateGithubModelsTokenFromSecureStorage()

  const beta = new OpenAIShimBeta({
    ...(options.defaultHeaders ?? {}),
  }, options.reasoningEffort)

  return {
    beta,
    messages: beta.messages,
  }
}
