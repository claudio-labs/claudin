// biome-ignore-all assist/source/organizeImports: internal-only import markers must not be reordered
import { CONTEXT_1M_BETA_HEADER } from 'src/shared/constants/betas.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { getGlobalConfig } from 'src/platform/config/config.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import { getCanonicalName } from 'src/providers/model/model.js'
import { getModelCapability } from 'src/providers/model/modelCapabilities.js'
import { getOpenAIContextWindow, getOpenAIMaxOutputTokens } from 'src/providers/model/openaiContextWindows.js'
import {
  converseContextWindow,
  converseMaxOutputTokens,
  usesConverse,
} from 'src/providers/shims/bedrockConverse/models.js'
import { getTokenCountFromUsage } from 'src/agent/context/usageTokens.js'

function isOpenAIShimTransport(): boolean {
  const transport = tryGetActiveProvider()?.transport
  return (
    transport === 'openai_compat' ||
    transport === 'gemini' ||
    transport === 'mistral' ||
    transport === 'github_copilot' ||
    transport === 'codex_responses'
  )
}

/** A non-Claude model on Bedrock: Converse, with its own limits. */
function isBedrockConverseModel(model: string): boolean {
  return tryGetActiveProvider()?.transport === 'bedrock' && usesConverse(model)
}

// Model context window size (200k tokens for all models right now)
export const MODEL_CONTEXT_WINDOW_DEFAULT = 200_000

// Fallback context window for unknown 3P models. Must be large enough that
// the effective context (this minus output token reservation) stays positive,
// otherwise auto-compact fires on every message (issue #635).
// Override via CLAUDIN_OPENAI_FALLBACK_CONTEXT_WINDOW env var to avoid
// hardcoding when deploying models not yet in openaiContextWindows.ts.
export const OPENAI_FALLBACK_CONTEXT_WINDOW = (() => {
  const v = parseInt(process.env.CLAUDIN_OPENAI_FALLBACK_CONTEXT_WINDOW ?? '', 10)
  return !isNaN(v) && v > 0 ? v : 128_000
})()

// Maximum output tokens for compact operations
export const COMPACT_MAX_OUTPUT_TOKENS = 20_000

// Models already warned about the 128k fallback: a dozen callers ask on every
// turn, so an unconditional warning printed four times in a single -p run.
const warnedFallbackModels = new Set<string>()

// Default max output tokens
const MAX_OUTPUT_TOKENS_DEFAULT = 32_000
const MAX_OUTPUT_TOKENS_UPPER_LIMIT = 64_000

/**
 * Check if 1M context is disabled via environment variable.
 * Used by C4E admins to disable 1M context for HIPAA compliance.
 */
export function is1mContextDisabled(): boolean {
  return isEnvTruthy(process.env.CLAUDIN_DISABLE_1M_CONTEXT)
}

export function has1mContext(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  return /\[1m\]/i.test(model)
}

// @[MODEL LAUNCH]: Update this pattern if the new model supports 1M context
export function modelSupports1M(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  const canonical = getCanonicalName(model)
  return (
    canonical.includes('claude-sonnet-5') ||
    canonical.includes('claude-sonnet-4') ||
    canonical.includes('claude-haiku-5') ||
    canonical.includes('opus-4-6') ||
    canonical.includes('opus-4-7') ||
    canonical.includes('opus-4-8') ||
    canonical.includes('opus-5') ||
    canonical.includes('fable-5')
  )
}

export function getContextWindowForModel(
  model: string,
  betas?: string[],
): number {

  // [1m] suffix — explicit client-side opt-in, respected over all detection
  if (has1mContext(model)) {
    return 1_000_000
  }

  // OpenAI-compatible provider — use known context windows for the model.
  // Unknown models get a conservative 128k default. This was previously 8k,
  // but that caused auto-compact to fire on every turn because the effective
  // context (8k minus output reservation) became negative (issue #635).
  if (isOpenAIShimTransport()) {
    const openaiWindow = getOpenAIContextWindow(model)
    if (openaiWindow !== undefined) {
      return openaiWindow
    }
    if (!warnedFallbackModels.has(model)) {
      warnedFallbackModels.add(model)
      console.error(
        `[context] Warning: model "${model}" not in context window table — using conservative 128k default. ` +
        'Add it to src/providers/model/openaiContextWindows.ts for accurate compaction.',
      )
    }
    return OPENAI_FALLBACK_CONTEXT_WINDOW
  }

  if (isBedrockConverseModel(model)) {
    return converseContextWindow(model)
  }

  // Dormant in the external build: getModelCapability() is a stub that always
  // returns undefined (the internal model-capabilities fetch/cache path isn't
  // mirrored here — see modelCapabilities.ts), so this branch never fires. It's
  // kept as the integration seam should that data source ever be wired in; the
  // fable-5/sonnet-5 and beta-header fallbacks below carry the real behavior.
  const cap = getModelCapability(model)
  if (cap?.max_input_tokens && cap.max_input_tokens >= 100_000) {
    if (
      cap.max_input_tokens > MODEL_CONTEXT_WINDOW_DEFAULT &&
      is1mContextDisabled()
    ) {
      return MODEL_CONTEXT_WINDOW_DEFAULT
    }
    return cap.max_input_tokens
  }

  // Fable 5, Sonnet 5, Opus 5 and Haiku 5.5 run at 1M context by default — no [1m] suffix
  // or beta header needed (has1mContext is false, so betas.ts never pushes the
  // context-1m header, and the beta path below never fires for them). Without
  // this branch they'd fall through to the 200k default and auto-compact at
  // 200k despite the picker advertising 1M. (is1mContextDisabled() still wins,
  // for HIPAA-style opt-outs.)
  // Keep this list in sync with isNative1mModel (src/providers/model/model.ts),
  // which strips the meaningless [1m] suffix for these same models.
  if (
    !is1mContextDisabled() &&
    (getCanonicalName(model).includes('fable-5') ||
      getCanonicalName(model).includes('sonnet-5') ||
      getCanonicalName(model).includes('opus-5') ||
      getCanonicalName(model).includes('haiku-5'))
  ) {
    return 1_000_000
  }

  if (betas?.includes(CONTEXT_1M_BETA_HEADER) && modelSupports1M(model)) {
    return 1_000_000
  }
  if (getSonnet1mExpTreatmentEnabled(model)) {
    return 1_000_000
  }
  return MODEL_CONTEXT_WINDOW_DEFAULT
}

export function getSonnet1mExpTreatmentEnabled(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  // Only applies to sonnet 4.6 without an explicit [1m] suffix
  if (has1mContext(model)) {
    return false
  }
  if (!getCanonicalName(model).includes('sonnet-4-6')) {
    return false
  }
  return getGlobalConfig().clientDataCache?.['coral_reef_sonnet'] === 'true'
}

/**
 * Calculate context window usage percentage from token usage data: the last
 * response's input, cache and output, which the next request reads back. With
 * nothing sent since, that is the count autocompact fires on
 * (tokenCountWithEstimation), from the same sum. Returns null values if no
 * usage data.
 */
export function calculateContextPercentages(
  currentUsage: {
    input_tokens: number
    cache_creation_input_tokens: number
    cache_read_input_tokens: number
    output_tokens: number
  } | null,
  contextWindowSize: number,
): { used: number | null; remaining: number | null } {
  if (!currentUsage) {
    return { used: null, remaining: null }
  }

  const usedPercentage = Math.round(
    (getTokenCountFromUsage(currentUsage) / contextWindowSize) * 100,
  )
  const clampedUsed = Math.min(100, Math.max(0, usedPercentage))

  return {
    used: clampedUsed,
    remaining: 100 - clampedUsed,
  }
}

/**
 * Returns the model's default and upper limit for max output tokens.
 */
export function getModelMaxOutputTokens(model: string): {
  default: number
  upperLimit: number
} {
  let defaultTokens: number
  let upperLimit: number

  // OpenAI-compatible provider — use known output limits to avoid 400 errors
  if (isOpenAIShimTransport()) {
    const openaiMax = getOpenAIMaxOutputTokens(model)
    if (openaiMax !== undefined) {
      return { default: openaiMax, upperLimit: openaiMax }
    }
  }

  if (isBedrockConverseModel(model)) {
    const max = converseMaxOutputTokens(model)
    return { default: max, upperLimit: max }
  }

  const m = getCanonicalName(model)

  // Before the opus-5/sonnet-5/fable-5 branch: 'claude-opus-5-5/-5-6',
  // 'claude-sonnet-5-5/-5-6' and 'claude-fable-5-2' contain those ids and would
  // otherwise inherit their 64K DEFAULT. Claude Code sends max_tokens: 128000
  // for all three 5.5 models and Fable 5.2 — docs/tech/opus-5-5/
  // wire-capture.md and src/providers/model/__fixtures__/claude-code-wire/.
  // Haiku 5.5 would otherwise fall to Haiku 4.5's 32K/64K below.
  // Opus/Sonnet 5.6 document the same 128K max output (no fixture: registered
  // from the public docs, see CLAUDE_OPUS_5_6_CONFIG).
  if (
    m.includes('opus-5-6') ||
    m.includes('sonnet-5-6') ||
    m.includes('opus-5-5') ||
    m.includes('sonnet-5-5') ||
    m.includes('haiku-5-5') ||
    m.includes('fable-5-2')
  ) {
    defaultTokens = 128_000
    upperLimit = 128_000
  } else if (
    m.includes('fable-5') ||
    m.includes('opus-5') ||
    // Sonnet 5 had no case and fell through to the 32K default below; Claude
    // Code sends 64000 (docs/tech/anthropic-betas/wire-matrix.md).
    m.includes('sonnet-5') ||
    m.includes('opus-4-7') ||
    m.includes('opus-4-6')
  ) {
    defaultTokens = 64_000
    upperLimit = 128_000
  } else if (m.includes('sonnet-4-6')) {
    defaultTokens = 32_000
    upperLimit = 128_000
  } else if (
    m.includes('opus-4-5') ||
    m.includes('sonnet-4') ||
    m.includes('haiku-4')
  ) {
    defaultTokens = 32_000
    upperLimit = 64_000
  } else if (m.includes('opus-4-1') || m.includes('opus-4')) {
    defaultTokens = 32_000
    upperLimit = 32_000
  } else if (m.includes('claude-3-opus')) {
    defaultTokens = 4_096
    upperLimit = 4_096
  } else if (m.includes('claude-3-sonnet')) {
    defaultTokens = 8_192
    upperLimit = 8_192
  } else if (m.includes('claude-3-haiku')) {
    defaultTokens = 4_096
    upperLimit = 4_096
  } else if (m.includes('3-5-sonnet') || m.includes('3-5-haiku')) {
    defaultTokens = 8_192
    upperLimit = 8_192
  } else if (m.includes('3-7-sonnet')) {
    defaultTokens = 32_000
    upperLimit = 64_000
  } else {
    defaultTokens = MAX_OUTPUT_TOKENS_DEFAULT
    upperLimit = MAX_OUTPUT_TOKENS_UPPER_LIMIT
  }

  const cap = getModelCapability(model)
  if (cap?.max_tokens && cap.max_tokens >= 4_096) {
    upperLimit = cap.max_tokens
    defaultTokens = Math.min(defaultTokens, upperLimit)
  }

  return { default: defaultTokens, upperLimit }
}

/**
 * Returns the max thinking budget tokens for a given model. The max
 * thinking tokens should be strictly less than the max output tokens.
 *
 * Deprecated since newer models use adaptive thinking rather than a
 * strict thinking token budget.
 */
export function getMaxThinkingTokensForModel(model: string): number {
  return getModelMaxOutputTokens(model).upperLimit - 1
}
