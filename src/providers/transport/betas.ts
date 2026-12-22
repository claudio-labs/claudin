import { feature } from 'bun:bundle'
import memoize from 'lodash-es/memoize.js'
import { getIsNonInteractiveSession, getSdkBetas } from 'src/platform/bootstrap/state.js'
import {
  BEDROCK_EXTRA_PARAMS_HEADERS,
  CLAUDE_CODE_20250219_BETA_HEADER,
  CONTEXT_1M_BETA_HEADER,
  CONTEXT_MANAGEMENT_BETA_HEADER,
  INTERLEAVED_THINKING_BETA_HEADER,
  PROMPT_CACHING_SCOPE_BETA_HEADER,
  REDACT_THINKING_BETA_HEADER,
  THINKING_BINDING_CONTROLS_BETA_HEADER,
  THINKING_TOKEN_COUNT_BETA_HEADER,
  TOKEN_EFFICIENT_TOOLS_BETA_HEADER,
  TOOL_SEARCH_BETA_HEADER_1P,
  TOOL_SEARCH_BETA_HEADER_3P,
  WEB_SEARCH_BETA_HEADER,
} from 'src/shared/constants/betas.js'
import { OAUTH_BETA_HEADER } from 'src/shared/constants/oauth.js'
import { isClaudeAISubscriber } from 'src/providers/auth/auth.js'
import { has1mContext } from 'src/agent/context/context.js'
import { isEnvDefinedFalsy, isEnvTruthy } from 'src/shared/envUtils.js'
import { getCanonicalName } from 'src/providers/model/model.js'
import { get3PModelCapabilityOverride } from 'src/providers/model/modelSupportOverrides.js'
import { getAPIProvider } from 'src/providers/model/providers.js'
import { onGlobalConfigChange } from 'src/platform/config/config.js'
import { getInitialSettings } from 'src/platform/settings/settings.js'
import {
  isAdoptedBetaEnabled,
  isRealFirstPartyEndpoint,
} from 'src/providers/transport/adoptedBetas.js'

/**
 * SDK-provided betas that are allowed for API key users.
 * Only betas in this list can be passed via SDK options.
 */
const ALLOWED_SDK_BETAS = [CONTEXT_1M_BETA_HEADER]

/**
 * Filter betas to only include those in the allowlist.
 * Returns allowed and disallowed betas separately.
 */
function partitionBetasByAllowlist(betas: string[]): {
  allowed: string[]
  disallowed: string[]
} {
  const allowed: string[] = []
  const disallowed: string[] = []
  for (const beta of betas) {
    if (ALLOWED_SDK_BETAS.includes(beta)) {
      allowed.push(beta)
    } else {
      disallowed.push(beta)
    }
  }
  return { allowed, disallowed }
}

/**
 * Filter SDK betas to only include allowed ones.
 * Warns about disallowed betas and subscriber restrictions.
 * Returns undefined if no valid betas remain or if user is a subscriber.
 */
export function filterAllowedSdkBetas(
  sdkBetas: string[] | undefined,
): string[] | undefined {
  if (!sdkBetas || sdkBetas.length === 0) {
    return undefined
  }

  if (isClaudeAISubscriber()) {
    // biome-ignore lint/suspicious/noConsole: intentional warning
    console.warn(
      'Warning: Custom betas are only available for API key users. Ignoring provided betas.',
    )
    return undefined
  }

  const { allowed, disallowed } = partitionBetasByAllowlist(sdkBetas)
  for (const beta of disallowed) {
    // biome-ignore lint/suspicious/noConsole: intentional warning
    console.warn(
      `Warning: Beta header '${beta}' is not allowed. Only the following betas are supported: ${ALLOWED_SDK_BETAS.join(', ')}`,
    )
  }
  return allowed.length > 0 ? allowed : undefined
}

// Generally, foundry supports all 1P features;
// however out of an abundance of caution, we do not enable any which are behind an experiment

export function modelSupportsISP(model: string): boolean {
  const supported3P = get3PModelCapabilityOverride(
    model,
    'interleaved_thinking',
  )
  if (supported3P !== undefined) {
    return supported3P
  }
  const canonical = getCanonicalName(model)
  const provider = getAPIProvider()
  // Foundry supports interleaved thinking for all models
  if (provider === 'foundry') {
    return true
  }
  if (provider === 'firstParty') {
    return !canonical.includes('claude-3-')
  }
  return (
    canonical.includes('claude-opus-4') ||
    canonical.includes('claude-opus-5') ||
    canonical.includes('claude-sonnet-5') ||
    canonical.includes('claude-sonnet-4') ||
    canonical.includes('claude-haiku-5')
  )
}

// Exported for WebSearchTool's Vertex enable check, which must agree with the
// beta header this gates.
export function vertexModelSupportsWebSearch(model: string): boolean {
  const canonical = getCanonicalName(model)
  // Web search only supported on Claude 4.0+ models on Vertex
  return (
    canonical.includes('claude-opus-4') ||
    canonical.includes('claude-opus-5') ||
    canonical.includes('claude-sonnet-5') ||
    canonical.includes('claude-sonnet-4') ||
    canonical.includes('claude-haiku-4') ||
    canonical.includes('claude-haiku-5')
  )
}

// Context management is supported on Claude 4+ models
export function modelSupportsContextManagement(model: string): boolean {
  const canonical = getCanonicalName(model)
  const provider = getAPIProvider()
  if (provider === 'foundry') {
    return true
  }
  if (provider === 'firstParty') {
    return !canonical.includes('claude-3-')
  }
  return (
    canonical.includes('claude-opus-4') ||
    canonical.includes('claude-opus-5') ||
    canonical.includes('claude-sonnet-5') ||
    canonical.includes('claude-sonnet-4') ||
    canonical.includes('claude-haiku-4') ||
    canonical.includes('claude-haiku-5')
  )
}

// @[MODEL LAUNCH]: Add the new model ID to this list if it supports structured outputs.
export function modelSupportsStructuredOutputs(model: string): boolean {
  const canonical = getCanonicalName(model)
  const provider = getAPIProvider()
  // Structured outputs only supported on firstParty and Foundry (not Bedrock/Vertex yet)
  if (provider !== 'firstParty' && provider !== 'foundry') {
    return false
  }
  return (
    canonical.includes('claude-fable-5') ||
    canonical.includes('claude-opus-5') ||
    canonical.includes('claude-sonnet-5') ||
    canonical.includes('claude-sonnet-4-6') ||
    canonical.includes('claude-sonnet-4-5') ||
    canonical.includes('claude-opus-4-1') ||
    canonical.includes('claude-opus-4-5') ||
    canonical.includes('claude-opus-4-6') ||
    canonical.includes('claude-opus-4-7') ||
    canonical.includes('claude-opus-4-8') ||
    canonical.includes('claude-haiku-4-5') ||
    // The side queries that ask for JSON (session titles, prompt hooks) run on
    // the small fast model, which is Haiku 5.5 on 1P.
    canonical.includes('claude-haiku-5')
  )
}

/**
 * Models that enforce "preserved thinking": every replayed thinking block
 * carries a signature the API validates against the system prompt, tools and
 * all preceding messages, byte for byte. A mismatch is a 400 by default for
 * API accounts created on or after 2026-08-31.
 *
 * Deliberately NOT a substring match on 'opus-5' — Opus 5 does not enforce it,
 * and sending the header where it buys nothing is one more beta to go wrong.
 *
 * Fable 5.1 and Sonnet 5.5 are the other models Anthropic documents as
 * enforcing it (Sonnet 5.5 on the Claude API, Bedrock and Vertex alike; Sonnet
 * 5 does not). They are included on the strength of a measurement rather than
 * the doc alone: under the
 * AGGRESSIVE cache profile — what every user without a configured /provider
 * gets — stripOldThinkingBlocks removes thinking from 3 of 4 past user turns,
 * which is precisely the prefix mutation the check rejects. Reproduce with
 * `CLAUDIN_CACHE_PROFILE=aggressive bun run
 * scripts/bench/tokens/thinking-replay-capture.ts --bin=claudindev --full
 * --user-turns=4`; see docs/tech/opus-5-5/wire-capture.md.
 *
 * The real API accepts the block_binding field on Sonnet 5.5 (200 with and
 * without a stripped prefix): scripts/bench/ab/model-launch-capture.ts replays
 * Claude Code's own request that way.
 *
 * Haiku 5.5 is listed on that replay alone (all four arms 200, Claude Code
 * 2.1.293): whether it enforces preserved thinking is unmeasured, because the
 * account the capture ran on predates 2026-08-31. The field is accepted, so
 * sending it costs nothing where enforcement is absent. Fable 5.2 is listed on
 * the same evidence (Claude Code 2.1.322, all four arms 200).
 */
export function modelSupportsThinkingBlockBinding(model: string): boolean {
  if (getAPIProvider() !== 'firstParty') {
    return false
  }
  const canonical = getCanonicalName(model)
  // 'claude-fable-5-1'/'-5-2' and not 'claude-fable-5': the retired Fable 5
  // predates preserved thinking, and its id is a prefix of the newer ones. Same
  // for Sonnet 5.5 against Sonnet 5.
  return (
    // Opus/Sonnet 5.6 are listed on inheritance, not measurement: they carry
    // 5.5's request shape, and the field is accepted where enforcement is
    // absent, so sending it is the safe side of an unmeasured gate. Claudin
    // rewrites its own prefix, so a model that DOES enforce and is missing here
    // 400s on the next clip.
    canonical.includes('claude-opus-5-6') ||
    canonical.includes('claude-sonnet-5-6') ||
    canonical.includes('claude-opus-5-5') ||
    canonical.includes('claude-fable-5-1') ||
    canonical.includes('claude-fable-5-2') ||
    canonical.includes('claude-sonnet-5-5') ||
    canonical.includes('claude-haiku-5-5')
  )
}

// Test hatch: feature('TRANSCRIPT_CLASSIFIER') folds at build time, so under
// bun test it reads false and modelSupportsAutoMode would always return false.
// Same pattern as __setBashClassifierEnabledForTests in bashClassifier.ts.
let __testAutoModeEnabled: boolean | undefined

/** @internal - test-only override; do not call from production code */
export function __setAutoModeEnabledForTests(v: boolean | undefined): void {
  __testAutoModeEnabled = v
}

export function modelSupportsAutoMode(model: string): boolean {
  if (!feature('TRANSCRIPT_CLASSIFIER') && __testAutoModeEnabled !== true) {
    return false
  }
  const m = getCanonicalName(model)
  // The auto-mode classifier prompt was authored for Claude tool-call
  // shape; non-Claude providers (OpenAI/Gemini/Mistral/Ollama/etc.) are
  // not validated and stay opt-out. Within Claude, deny families that
  // cannot run the classifier reliably (Claude 3.x and Claude 4 pre-4-6).
  // The `disableAutoMode` setting remains the opt-out for users who want
  // strict approval prompts.
  if (!m.startsWith('claude-')) return false
  if (m.includes('claude-3-')) return false
  if (/claude-(opus|sonnet|haiku)-4(?!-[6-9])/.test(m)) return false
  return true
}

/**
 * Get the correct tool search beta header for the current API provider.
 * - Claude API / Foundry: advanced-tool-use-2025-11-20
 * - Vertex AI / Bedrock: tool-search-tool-2025-10-19
 */
export function getToolSearchBetaHeader(): string {
  const provider = getAPIProvider()
  if (provider === 'vertex' || provider === 'bedrock') {
    return TOOL_SEARCH_BETA_HEADER_3P
  }
  return TOOL_SEARCH_BETA_HEADER_1P
}

/**
 * Check if experimental betas should be included.
 * These are betas that are only available on firstParty provider
 * and may not be supported by proxies or other providers.
 */
export function shouldIncludeFirstPartyOnlyBetas(): boolean {
  return (
    (getAPIProvider() === 'firstParty' || getAPIProvider() === 'foundry') &&
    !isEnvTruthy(process.env.CLAUDIN_DISABLE_EXPERIMENTAL_BETAS)
  )
}

/**
 * Global-scope prompt caching is firstParty only. Foundry is excluded because
 * GrowthBook never bucketed Foundry users into the rollout experiment — the
 * treatment data is firstParty-only.
 */
export function shouldUseGlobalCacheScope(): boolean {
  if (isEnvTruthy(process.env.CLAUDIN_DISABLE_GLOBAL_CACHE_SCOPE)) return false
  return (
    getAPIProvider() === 'firstParty' &&
    !isEnvTruthy(process.env.CLAUDIN_DISABLE_EXPERIMENTAL_BETAS)
  )
}

// The lists below are keyed by model only, yet read the active provider
// (getAPIProvider, isRealFirstPartyEndpoint), which a /provider switch changes
// mid-process with a global config save. Drop them on that save, as the
// resolved provider and the client cache do; installed on the first fill.
let configListenerInstalled = false

function ensureConfigListenerInstalled(): void {
  if (configListenerInstalled) return
  configListenerInstalled = true
  onGlobalConfigChange(() => {
    clearBetasCaches()
  })
}

export const getAllModelBetas = memoize((model: string): string[] => {
  ensureConfigListenerInstalled()
  const betaHeaders = []
  const isHaiku = getCanonicalName(model).includes('haiku')
  const provider = getAPIProvider()
  const includeFirstPartyOnlyBetas = shouldIncludeFirstPartyOnlyBetas()

  if (!isHaiku) {
    betaHeaders.push(CLAUDE_CODE_20250219_BETA_HEADER)
  }
  if (isClaudeAISubscriber()) {
    betaHeaders.push(OAUTH_BETA_HEADER)
  }
  if (has1mContext(model)) {
    betaHeaders.push(CONTEXT_1M_BETA_HEADER)
  }
  if (
    !isEnvTruthy(process.env.DISABLE_INTERLEAVED_THINKING) &&
    modelSupportsISP(model)
  ) {
    betaHeaders.push(INTERLEAVED_THINKING_BETA_HEADER)
  }

  // Skip the API-side Haiku thinking summarizer — the summary is only used
  // for ctrl+o display, which interactive users rarely open. The API returns
  // redacted_thinking blocks instead; AssistantRedactedThinkingMessage already
  // renders those as a stub. SDK / print-mode keep summaries because callers
  // may iterate over thinking content. Users can opt back in via settings.json
  // showThinkingSummaries.
  //
  // Not on the real first-party endpoint: there the request carries an
  // explicit `thinking.display` (streaming.ts), which is what redact-thinking
  // approximates, and the two are never sent together.
  if (
    includeFirstPartyOnlyBetas &&
    modelSupportsISP(model) &&
    !getIsNonInteractiveSession() &&
    getInitialSettings().showThinkingSummaries !== true &&
    !isRealFirstPartyEndpoint()
  ) {
    betaHeaders.push(REDACT_THINKING_BETA_HEADER)
    // With thinking display omitted (redact-thinking), the only signal of
    // reasoning progress is BetaThinkingDelta.estimated_tokens. This header
    // turns those per-frame counts on so the live token counter keeps moving
    // during a long redacted thinking phase instead of appearing frozen.
    betaHeaders.push(THINKING_TOKEN_COUNT_BETA_HEADER)
  }
  // The same counter on the real endpoint, where every Claude 5 model already
  // returns thinking empty by default: without it the spinner freezes for the
  // whole reasoning phase. Any session type, as Claude Code sends it.
  if (
    modelSupportsISP(model) &&
    isAdoptedBetaEnabled('thinkingTokenCount') &&
    !betaHeaders.includes(THINKING_TOKEN_COUNT_BETA_HEADER)
  ) {
    betaHeaders.push(THINKING_TOKEN_COUNT_BETA_HEADER)
  }

  const thinkingPreservationEnabled = modelSupportsContextManagement(model)

  // Adopted: the header goes out on the real endpoint, but only with the
  // `keep:"all"` edit — see getAPIContextManagement's `serverEdits`.
  if (
    (includeFirstPartyOnlyBetas || isAdoptedBetaEnabled('contextManagement')) &&
    thinkingPreservationEnabled
  ) {
    betaHeaders.push(CONTEXT_MANAGEMENT_BETA_HEADER)
  }
  // Preserved thinking: the API validates each replayed thinking block's
  // signature against the prefix it was produced under, and for accounts
  // created on/after 2026-08-31 a mismatch is a hard 400. Claudin rewrites its
  // own prefix on purpose — applyStableStubs restubs already-sent tool_results
  // and stripOldThinkingBlocks removes thinking from the middle of the history
  // — so without this header a long session on a preserved-thinking model dies
  // on an error the user cannot act on. The paired block_binding lives in
  // streaming.ts; this header is what makes the API accept it.
  //
  // Deliberately NOT behind includeFirstPartyOnlyBetas. cli.tsx defaults
  // CLAUDIN_DISABLE_EXPERIMENTAL_BETAS to 'true', so anything gated on it is
  // off for every user who has not opted in — and a guard against a hard 400
  // that ships disabled is worse than none, because it reads as done. Same
  // reasoning as EXTENDED_CACHE_TTL_BETA_HEADER, which is ungated for being
  // load-bearing rather than experimental. The predicate is firstParty-only on
  // its own.
  if (modelSupportsThinkingBlockBinding(model)) {
    betaHeaders.push(THINKING_BINDING_CONTROLS_BETA_HEADER)
  }
  // JSON tool_use format (FC v3) — Anthropic measured ~4.5% output token
  // reduction vs ANTML. Header value is the public v2 from 2026-03-28.
  // Off by default; opt in with CLAUDIN_JSON_TOOL_USE=1. Anthropic-direct
  // only because the parser pairs with the server-side beta.
  if (
    includeFirstPartyOnlyBetas &&
    isEnvTruthy(process.env.CLAUDIN_JSON_TOOL_USE)
  ) {
    betaHeaders.push(TOKEN_EFFICIENT_TOOLS_BETA_HEADER)
  }

  // Add web search beta for Vertex Claude 4.0+ models only
  if (provider === 'vertex' && vertexModelSupportsWebSearch(model)) {
    betaHeaders.push(WEB_SEARCH_BETA_HEADER)
  }
  // Foundry only ships models that already support Web Search
  if (provider === 'foundry') {
    betaHeaders.push(WEB_SEARCH_BETA_HEADER)
  }

  // The header is a no-op without a scope field, and on its own it is what
  // the adopted round sends: `scope:"global"` itself is a 400 for Claudin's
  // request shape (docs/tech/anthropic-betas/wire-matrix.md), so it stays
  // behind the experimental switch in shouldUseGlobalCacheScope.
  if (includeFirstPartyOnlyBetas || isAdoptedBetaEnabled('promptCachingScope')) {
    betaHeaders.push(PROMPT_CACHING_SCOPE_BETA_HEADER)
  }

  // If ANTHROPIC_BETAS is set, split it by commas and add to betaHeaders.
  // This is an explicit user opt-in, so honor it regardless of model.
  if (process.env.ANTHROPIC_BETAS) {
    betaHeaders.push(
      ...process.env.ANTHROPIC_BETAS.split(',')
        .map(_ => _.trim())
        .filter(Boolean),
    )
  }
  return betaHeaders
})

export const getModelBetas = memoize((model: string): string[] => {
  const modelBetas = getAllModelBetas(model)
  if (getAPIProvider() === 'bedrock') {
    return modelBetas.filter(b => !BEDROCK_EXTRA_PARAMS_HEADERS.has(b))
  }
  return modelBetas
})

export const getBedrockExtraBodyParamsBetas = memoize(
  (model: string): string[] => {
    const modelBetas = getAllModelBetas(model)
    return modelBetas.filter(b => BEDROCK_EXTRA_PARAMS_HEADERS.has(b))
  },
)

/**
 * Merge SDK-provided betas with auto-detected model betas.
 * SDK betas are read from global state (set via setSdkBetas in main.tsx).
 * The betas are pre-filtered by filterAllowedSdkBetas which handles
 * subscriber checks and allowlist validation with warnings.
 *
 * @param options.isAgenticQuery - When true, ensures the beta headers needed
 *   for agentic queries are present. For non-Haiku models these are already
 *   included by getAllModelBetas(); for Haiku they're excluded since
 *   non-agentic calls (compaction, classifiers, token estimation) don't need them.
 */
export function getMergedBetas(
  model: string,
  options?: { isAgenticQuery?: boolean },
): string[] {
  const baseBetas = [...getModelBetas(model)]

  // Agentic queries always need claude-code and cli-internal beta headers.
  // For non-Haiku models these are already in baseBetas; for Haiku they're
  // excluded by getAllModelBetas() since non-agentic Haiku calls don't need them.
  if (options?.isAgenticQuery) {
    if (!baseBetas.includes(CLAUDE_CODE_20250219_BETA_HEADER)) {
      baseBetas.push(CLAUDE_CODE_20250219_BETA_HEADER)
    }
  }

  const sdkBetas = getSdkBetas()

  if (!sdkBetas || sdkBetas.length === 0) {
    return baseBetas
  }

  // Merge SDK betas without duplicates (already filtered by filterAllowedSdkBetas)
  return [...baseBetas, ...sdkBetas.filter(b => !baseBetas.includes(b))]
}

export function clearBetasCaches(): void {
  getAllModelBetas.cache?.clear?.()
  getModelBetas.cache?.clear?.()
  getBedrockExtraBodyParamsBetas.cache?.clear?.()
}
