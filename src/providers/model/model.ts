// biome-ignore-all assist/source/organizeImports: internal-only import markers must not be reordered
import { getMainLoopModelOverride } from 'src/platform/bootstrap/state.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { getCurrentProjectConfig } from 'src/platform/config/config.js'
import { getActiveProviderProfile } from 'src/providers/presets/providerProfiles.js'
import {
  getSubscriptionType,
  isClaudeAISubscriber,
  isMaxSubscriber,
  isProSubscriber,
  isTeamPremiumSubscriber,
} from 'src/providers/auth/auth.js'
import {
  has1mContext,
  is1mContextDisabled,
  modelSupports1M,
} from 'src/agent/context/context.js'
import { isEnvTruthy } from 'src/shared/envUtils.js'
import { getPrimaryModel } from 'src/providers/presets/providerModels.js'
import { getModelStrings, resolveOverriddenModel } from 'src/providers/model/modelStrings.js'
import {
  formatModelPricing,
  getOpus46CostTier,
  getOpus5CostTier,
  getOpus55CostTier,
  getOpus56CostTier,
} from 'src/providers/usage/modelCost.js'
import { getInitialSettings } from 'src/platform/settings/settings.js'
import type { PermissionMode } from 'src/permissions/PermissionMode.js'
import { getAPIProvider } from 'src/providers/model/providers.js'
import { LIGHTNING_BOLT } from 'src/shared/constants/figures.js'
import { isModelAllowed } from 'src/providers/model/modelAllowlist.js'
import { type ModelAlias, isModelAlias } from 'src/providers/model/aliases.js'
import { COPILOT_DISPLAY_NAMES } from 'src/providers/model/copilotModels.js'
import { CODEX_DEFAULT_MODEL } from 'src/providers/model/codexModelCatalog.js'
import {
  GEMINI_FLAGSHIP_MODEL,
  GEMINI_FLASH_LITE_MODEL,
  GEMINI_FLASH_MODEL,
} from 'src/providers/model/configs.js'

export type ModelShortName = string
export type ModelName = string
export type ModelSetting = ModelName | ModelAlias | null

function normalizeModelSetting(value: unknown): ModelName | ModelAlias | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function getActiveProfileModel(): ModelName | undefined {
  const profile = tryGetActiveProvider()
  if (!profile?.model) return undefined
  return getPrimaryModel(profile.model)
}

export function getSmallFastModel(): ModelName {
  if (process.env.ANTHROPIC_SMALL_FAST_MODEL) return process.env.ANTHROPIC_SMALL_FAST_MODEL
  const profileModel = getActiveProfileModel()
  // For Gemini provider, use a fast model
  if (getAPIProvider() === 'gemini') {
    return profileModel || GEMINI_FLASH_LITE_MODEL
  }
  if (getAPIProvider() === 'mistral') {
    return profileModel || 'ministral-3b-latest'
  }
  // For OpenAI provider, use the profile model or a sensible default
  if (getAPIProvider() === 'openai') {
    return profileModel || 'gpt-4o-mini'
  }
  // Codex provider — the Codex default when no profile model (a ChatGPT
  // account refuses codex-spark).
  if (getAPIProvider() === 'codex') {
    return profileModel || CODEX_DEFAULT_MODEL
  }
  // For GitHub Copilot provider
  if (getAPIProvider() === 'github') {
    return profileModel || 'github:copilot'
  }
  // NVIDIA NIM — use a small Meta Llama variant as the conservative fallback.
  if (getAPIProvider() === 'nvidia-nim') {
    return profileModel || 'meta/llama-3.1-8b-instruct'
  }
  // MiniMax — fall back to the fastest tier (M2.5-highspeed) when missing.
  if (getAPIProvider() === 'minimax') {
    return profileModel || 'MiniMax-M2.5-highspeed'
  }
  return getDefaultHaikuModel()
}

export function isNonCustomOpusModel(model: ModelName): boolean {
  return (
    model === getModelStrings().opus40 ||
    model === getModelStrings().opus41 ||
    model === getModelStrings().opus45 ||
    model === getModelStrings().opus46 ||
    model === getModelStrings().opus47 ||
    model === getModelStrings().opus48 ||
    model === getModelStrings().opus5 ||
    model === getModelStrings().opus55 ||
    model === getModelStrings().opus56
  )
}

// @[MODEL LAUNCH]: Add the new model here if it runs at 1M context natively.
/**
 * True for models whose context window is 1M by default AND at maximum — no
 * 200k variant, no `[1m]` opt-in suffix, no context-1m beta header.
 *
 * Appending `[1m]` to one of these is always wrong: it pushes a beta header the
 * model never needs and breaks display-name resolution (there is no
 * `<model>[1m]` case for them in getPublicModelDisplayName).
 *
 * Keep this list in sync with the native-1M branch in
 * getContextWindowForModel (src/agent/context/context.ts).
 */
export function isNative1mModel(model: ModelName): boolean {
  const canonical = getCanonicalName(model)
  return (
    canonical.includes('opus-5') ||
    canonical.includes('sonnet-5') ||
    canonical.includes('fable-5') ||
    canonical.includes('haiku-5')
  )
}

/**
 * Helper to get the model from /model (including via /config), the --model flag, environment variable,
 * or the saved settings. The returned value can be a model alias if that's what the user specified.
 * Undefined if the user didn't configure anything, in which case we fall back to
 * the default (null).
 *
 * Priority order within this function:
 * 1. Model override during session (from /model command) - highest priority
 * 2. Model override at startup (from --model flag)
 * 3. ANTHROPIC_MODEL environment variable
 * 4. Settings (from user's saved settings)
 */
export function getUserSpecifiedModelSetting(): ModelSetting | undefined {
  let specifiedModel: ModelSetting | undefined

  const modelOverride = getMainLoopModelOverride()
  if (modelOverride !== undefined) {
    specifiedModel = modelOverride
  } else {
    const settings = getInitialSettings() || {}
    const setting = normalizeModelSetting(settings.model)
    // Read the model from the active provider profile to prevent cross-provider
    // leaks (e.g. an Anthropic model setting sent to the OpenAI API). When no
    // profile is active, fall back to the saved settings.model.
    const profileModel = getActiveProfileModel()
    // The global default that a project inherits when it has no pin of its own:
    // the effective profile's model, else the saved `settings.model`. `undefined`
    // lets `getMainLoopModel` resolve the subscription-aware default.
    const inheritedDefault = profileModel || setting || undefined

    // `/model` is always project-scoped now, independent of any per-project
    // provider override. Prefer the per-project pin when set.
    const projectConfig = getCurrentProjectConfig()
    const projectModel = normalizeModelSetting(projectConfig.activeModelForProject)
    if (projectModel) {
      // Cross-provider-leak guard: a per-project model is only valid against the
      // provider it was chosen for. Honor it only when the effective provider
      // profile still matches the one recorded at pick time. On mismatch, ignore
      // the stale pin and fall back to the inherited default (right shape).
      const effectiveProfileId = getActiveProviderProfile()?.id
      const savedProfileId = projectConfig.activeModelForProjectProfileId
      specifiedModel =
        savedProfileId === undefined || savedProfileId === effectiveProfileId
          ? projectModel
          : inheritedDefault
    } else {
      // No per-project pin (e.g. the user picked "Default (recommended)", which
      // clears it) → inherit the global default.
      specifiedModel = inheritedDefault
    }
  }

  // Ignore the user-specified model if it's not in the availableModels allowlist.
  if (specifiedModel && !isModelAllowed(specifiedModel)) {
    return undefined
  }

  return specifiedModel
}

/**
 * Get the main loop model to use for the current session.
 *
 * Model Selection Priority Order:
 * 1. Model override during session (from /model command) - highest priority
 * 2. Model override at startup (from --model flag)
 * 3. ANTHROPIC_MODEL environment variable
 * 4. Settings (from user's saved settings)
 * 5. Built-in default
 *
 * @returns The resolved model name to use
 */
export function getMainLoopModel(): ModelName {
  const model = getUserSpecifiedModelSetting()
  if (model !== undefined && model !== null) {
    return parseUserSpecifiedModel(model)
  }
  return getDefaultMainLoopModel()
}

export function getBestModel(): ModelName {
  return getDefaultOpusModel()
}

// @[MODEL LAUNCH]: Update the default Opus model (3P providers may lag so keep defaults unchanged).
export function getDefaultOpusModel(): ModelName {
  if (process.env.ANTHROPIC_DEFAULT_OPUS_MODEL) {
    return process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
  }
  const profileModel = getActiveProfileModel()
  // Gemini provider
  if (getAPIProvider() === 'gemini') {
    return profileModel || GEMINI_FLAGSHIP_MODEL
  }
  // Mistral provider
  if (getAPIProvider() === 'mistral') {
    return profileModel || 'devstral-latest'
  }
  // OpenAI provider: use user-specified model or default
  if (getAPIProvider() === 'openai') {
    return profileModel || 'gpt-4o'
  }
  // Codex provider: use user-specified model or the Codex default
  if (getAPIProvider() === 'codex') {
    return profileModel || CODEX_DEFAULT_MODEL
  }
  // GitHub Copilot provider
  if (getAPIProvider() === 'github') {
    return profileModel || 'github:copilot'
  }
  // NVIDIA NIM
  if (getAPIProvider() === 'nvidia-nim') {
    return profileModel || 'nvidia/llama-3.1-nemotron-70b-instruct'
  }
  // MiniMax — flagship tier for "opus"-equivalent.
  if (getAPIProvider() === 'minimax') {
    return profileModel || 'MiniMax-M2.7'
  }
  // 3P providers (Bedrock, Vertex, Foundry) — kept as a separate branch
  // even when values match, since 3P availability lags firstParty and
  // these will diverge again at the next model launch.
  // 4.8 is freshly launched and may not be available on 3P yet, so 3P
  // stays on 4.6 as default. Users can still pick 4.7/4.8 manually.
  if (getAPIProvider() !== 'firstParty') {
    return getModelStrings().opus46
  }
  return getModelStrings().opus56
}

// @[MODEL LAUNCH]: Update the default Sonnet model (3P providers may lag so keep defaults unchanged).
export function getDefaultSonnetModel(): ModelName {
  if (process.env.ANTHROPIC_DEFAULT_SONNET_MODEL) {
    return process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
  }
  const profileModel = getActiveProfileModel()
  // Gemini provider
  if (getAPIProvider() === 'gemini') {
    return profileModel || GEMINI_FLASH_MODEL
  }
  // Mistral provider
  if (getAPIProvider() === 'mistral') {
    return profileModel || 'mistral-medium-latest'
  }
  // OpenAI provider
  if (getAPIProvider() === 'openai') {
    return profileModel || 'gpt-4o'
  }
  // Codex provider
  if (getAPIProvider() === 'codex') {
    return profileModel || CODEX_DEFAULT_MODEL
  }
  // GitHub Copilot provider
  if (getAPIProvider() === 'github') {
    return profileModel || 'github:copilot'
  }
  // NVIDIA NIM
  if (getAPIProvider() === 'nvidia-nim') {
    return profileModel || 'nvidia/llama-3.1-nemotron-70b-instruct'
  }
  // MiniMax — mid tier for "sonnet"-equivalent.
  if (getAPIProvider() === 'minimax') {
    return profileModel || 'MiniMax-M2.5'
  }
  // Default to Sonnet 4.5 for 3P since they may not have Sonnet 5.x yet —
  // Claude Code 2.1.284 keeps the same per-provider default. Sonnet 5.5 is
  // offered there as an opt-in picker entry instead.
  if (getAPIProvider() !== 'firstParty') {
    return getModelStrings().sonnet45
  }
  return getModelStrings().sonnet56
}

// @[MODEL LAUNCH]: Update the default Haiku model (3P providers may lag so keep defaults unchanged).
export function getDefaultHaikuModel(): ModelName {
  if (process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL) {
    return process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
  }
  const profileModel = getActiveProfileModel()
  // Mistral provider
  if (getAPIProvider() === 'mistral') {
    return profileModel || 'ministral-3b-latest'
  }
  // OpenAI provider
  if (getAPIProvider() === 'openai') {
    return profileModel || 'gpt-4o-mini'
  }
  // Codex provider
  if (getAPIProvider() === 'codex') {
    return profileModel || CODEX_DEFAULT_MODEL
  }
  // GitHub Copilot provider
  if (getAPIProvider() === 'github') {
    return profileModel || 'github:copilot'
  }
  // Gemini provider
  if (getAPIProvider() === 'gemini') {
    return profileModel || GEMINI_FLASH_LITE_MODEL
  }
  // NVIDIA NIM
  if (getAPIProvider() === 'nvidia-nim') {
    return profileModel || 'meta/llama-3.1-8b-instruct'
  }
  // MiniMax — fastest tier for "haiku"-equivalent.
  if (getAPIProvider() === 'minimax') {
    return profileModel || 'MiniMax-M2.5-highspeed'
  }

  // Haiku 4.5 for 3P (Foundry, Bedrock, Vertex) since they may not have Haiku
  // 5.5 yet — Claude Code 2.1.293 keeps the same per-provider default and
  // offers 5.5 there as an opt-in picker entry instead.
  if (getAPIProvider() !== 'firstParty') {
    return getModelStrings().haiku45
  }
  return getModelStrings().haiku55
}

/**
 * Get the model to use for runtime, depending on the runtime context.
 * @param params Subset of the runtime context to determine the model to use.
 * @returns The model to use
 */
export function getRuntimeMainLoopModel(params: {
  permissionMode: PermissionMode
  mainLoopModel: string
  exceeds200kTokens?: boolean
}): ModelName {
  const { permissionMode, mainLoopModel, exceeds200kTokens = false } = params

  // opusplan uses Opus in plan mode without [1m] suffix.
  if (
    getUserSpecifiedModelSetting() === 'opusplan' &&
    permissionMode === 'plan' &&
    !exceeds200kTokens
  ) {
    return getDefaultOpusModel()
  }

  // sonnetplan by default
  if (getUserSpecifiedModelSetting() === 'haiku' && permissionMode === 'plan') {
    return getDefaultSonnetModel()
  }

  return mainLoopModel
}

/**
 * Get the default main loop model setting.
 *
 * This handles the built-in default:
 * - Opus for Max and Team Premium users
 * - Sonnet 5.6 for all other users (including Team Standard, Pro, Enterprise)
 *
 * @returns The default model setting to use
 */
export function getDefaultMainLoopModelSetting(): ModelName | ModelAlias {
  const profileModel = getActiveProfileModel()
  // GitHub Copilot provider: check settings.model first, then profile, then default
  if (getAPIProvider() === 'github') {
    const settings = getInitialSettings() || {}
    return (
      normalizeModelSetting(settings.model) ||
      profileModel ||
      'github:copilot'
    )
  }
  // Gemini provider: always use the configured Gemini model
  if (getAPIProvider() === 'gemini') {
    return profileModel || GEMINI_FLASH_MODEL
  }
  if (getAPIProvider() === 'mistral') {
    return profileModel || 'devstral-latest'
  }
  // OpenAI provider: always use the configured OpenAI model
  if (getAPIProvider() === 'openai') {
    return profileModel || 'gpt-4o'
  }
  // Codex provider: always use the configured Codex model (or the Codex default)
  if (getAPIProvider() === 'codex') {
    return profileModel || CODEX_DEFAULT_MODEL
  }

  // Max users and Team Premium get Opus as default. The [1m] merge suffix only
  // applies to a 200k Opus — Opus 5 (the current first-party default) is
  // native-1M, so appending [1m] would push a context-1m beta header for a model
  // that never needs one and break display-name resolution (there is no
  // opus5[1m] case). isOpus1mMergeEnabled() is already first-party-only.
  if (isMaxSubscriber() || isTeamPremiumSubscriber()) {
    const opusModel = getDefaultOpusModel()
    return (
      opusModel +
      (isOpus1mMergeEnabled() && !isNative1mModel(opusModel) ? '[1m]' : '')
    )
  }

  // PAYG (1P and 3P), Enterprise, Team Standard, and Pro get Sonnet as default
  // Note that PAYG (3P) may default to an older Sonnet model
  return getDefaultSonnetModel()
}

/**
 * Synchronous operation to get the default main loop model to use
 * (bypassing any user-specified values).
 */
export function getDefaultMainLoopModel(): ModelName {
  return parseUserSpecifiedModel(getDefaultMainLoopModelSetting())
}

// @[MODEL LAUNCH]: Add a canonical name mapping for the new model below.
/**
 * Pure string-match that strips date/provider suffixes from a first-party model
 * name. Input must already be a 1P-format ID (e.g. 'claude-3-7-sonnet-20250219',
 * 'us.anthropic.claude-opus-4-6-v1:0'). Does not touch settings, so safe at
 * module top-level (see MODEL_COSTS in modelCost.ts).
 */
export function firstPartyNameToCanonical(name: ModelName): ModelShortName {
  name = name.toLowerCase()
  // Special cases for Claude 4+ models to differentiate versions
  // Order matters: check more specific versions first (4-8 before 4-7 before 4-6 before 4)
  // Order matters twice over here: 'claude-fable-5-2' and 'claude-fable-5-1'
  // CONTAIN 'claude-fable-5', so their branches have to come first or every
  // request canonicalizes to Fable 5 and gets billed at its cache-read rate.
  // Gateways write the version dotted ('anthropic/claude-fable-5.2'), which
  // contains 'claude-fable-5' and neither hyphenated id — see Opus 5.5 below.
  if (name.includes('claude-fable-5-2') || name.includes('claude-fable-5.2')) {
    return 'claude-fable-5-2'
  }
  if (name.includes('claude-fable-5-1') || name.includes('claude-fable-5.1')) {
    return 'claude-fable-5-1'
  }
  // Fable 5 is retired from ALL_MODEL_CONFIGS, but stays canonicalizable on
  // purpose: an agent's `model:` frontmatter pin lives in a .md on disk, out of
  // reach of migrateFable5ToFable51. Without this branch it would fall to the
  // generic regex below ('claude-fable'), miss MODEL_COSTS, and silently bill at
  // the default model's price with no picker label.
  if (name.includes('claude-fable-5')) {
    return 'claude-fable-5'
  }
  // Same trap one tier down: 'claude-opus-5-5' contains 'claude-opus-5'. The
  // canonical name is the MODEL_COSTS key AND what every display path reads,
  // so without this branch Opus 5.5 bills at $5/$25 with a $0.50 cache read
  // instead of $4/$20 with $0.20, and renders as "Opus 5" in the footer.
  //
  // The 5.5 tiers also arrive dotted: GitHub Copilot's `claude-sonnet-5.5`,
  // OpenRouter's `anthropic/claude-opus-5.5`. Those contain 'claude-opus-5' but
  // not 'claude-opus-5-5', and resolved to the previous generation's name and
  // knowledge cutoff. Plain includes() rather than a module-level regex: this
  // runs while modelCost.ts builds MODEL_COSTS, before this module's consts exist.
  //
  // Opus 5.6 goes above 5.5 for the same reason one tier down: 'claude-opus-5-6'
  // contains neither 'claude-opus-5-5' nor its dotted form, but DOES contain
  // 'claude-opus-5', so without its own branch it bills and renders as Opus 5.
  if (name.includes('claude-opus-5-6') || name.includes('claude-opus-5.6')) {
    return 'claude-opus-5-6'
  }
  if (name.includes('claude-opus-5-5') || name.includes('claude-opus-5.5')) {
    return 'claude-opus-5-5'
  }
  if (name.includes('claude-opus-5')) {
    return 'claude-opus-5'
  }
  if (name.includes('claude-opus-4-8')) {
    return 'claude-opus-4-8'
  }
  if (name.includes('claude-opus-4-7')) {
    return 'claude-opus-4-7'
  }
  if (name.includes('claude-opus-4-6')) {
    return 'claude-opus-4-6'
  }
  if (name.includes('claude-opus-4-5')) {
    return 'claude-opus-4-5'
  }
  if (name.includes('claude-opus-4-1')) {
    return 'claude-opus-4-1'
  }
  if (name.includes('claude-opus-4')) {
    return 'claude-opus-4'
  }
  // Before the Sonnet 5 branch, which matches 'claude-sonnet-5-5' by substring
  // and would render Sonnet 5.5 as "Sonnet 5" with a January 2026 cutoff.
  if (name.includes('claude-sonnet-5-6') || name.includes('claude-sonnet-5.6')) {
    return 'claude-sonnet-5-6'
  }
  if (name.includes('claude-sonnet-5-5') || name.includes('claude-sonnet-5.5')) {
    return 'claude-sonnet-5-5'
  }
  if (name.includes('claude-sonnet-5')) {
    return 'claude-sonnet-5'
  }
  if (name.includes('claude-sonnet-4-6')) {
    return 'claude-sonnet-4-6'
  }
  if (name.includes('claude-sonnet-4-5')) {
    return 'claude-sonnet-4-5'
  }
  if (name.includes('claude-sonnet-4')) {
    return 'claude-sonnet-4'
  }
  // Dotted like the other 5.5 tiers on Copilot and OpenRouter. Without this
  // branch the generic regex below cuts the id to 'claude-haiku', which misses
  // MODEL_COSTS and every display path.
  if (name.includes('claude-haiku-5-5') || name.includes('claude-haiku-5.5')) {
    return 'claude-haiku-5-5'
  }
  if (name.includes('claude-haiku-4-5')) {
    return 'claude-haiku-4-5'
  }
  // Claude 3.x models use a different naming scheme (claude-3-{family})
  if (name.includes('claude-3-7-sonnet')) {
    return 'claude-3-7-sonnet'
  }
  if (name.includes('claude-3-5-sonnet')) {
    return 'claude-3-5-sonnet'
  }
  if (name.includes('claude-3-5-haiku')) {
    return 'claude-3-5-haiku'
  }
  if (name.includes('claude-3-opus')) {
    return 'claude-3-opus'
  }
  if (name.includes('claude-3-sonnet')) {
    return 'claude-3-sonnet'
  }
  if (name.includes('claude-3-haiku')) {
    return 'claude-3-haiku'
  }
  const match = name.match(/(claude-(\d+-\d+-)?\w+)/)
  if (match && match[1]) {
    return match[1]
  }
  // Fall back to the original name if no pattern matches
  return name
}

/**
 * Maps a full model string to a shorter canonical version that's unified across 1P and 3P providers.
 * For example, 'claude-3-5-haiku-20241022' and 'us.anthropic.claude-3-5-haiku-20241022-v1:0'
 * would both be mapped to 'claude-3-5-haiku'.
 * @param fullModelName The full model name (e.g., 'claude-3-5-haiku-20241022')
 * @returns The short name (e.g., 'claude-3-5-haiku') if found, or the original name if no mapping exists
 */
export function getCanonicalName(fullModelName: ModelName): ModelShortName {
  // Resolve overridden model IDs (e.g. Bedrock ARNs) back to canonical names.
  // resolved is always a 1P-format ID, so firstPartyNameToCanonical can handle it.
  return firstPartyNameToCanonical(resolveOverriddenModel(fullModelName))
}

// @[MODEL LAUNCH]: Update the default model description strings shown to users.
export function getClaudeAiUserDefaultModelDescription(
  fastMode = false,
): string {
  if (isMaxSubscriber() || isTeamPremiumSubscriber()) {
    // Opus 5.6 is native-1M — no 200k/merge distinction.
    return `Opus 5.6 · Most capable for complex work${fastMode ? getOpus56PricingSuffix(true) : ''}`
  }
  return 'Sonnet 5.6 · Best for everyday tasks'
}

export function renderDefaultModelSetting(
  setting: ModelName | ModelAlias,
): string {
  if (setting === 'opusplan') {
    return 'Opus 5.6 in plan mode, else Sonnet 5.6'
  }
  return renderModelName(parseUserSpecifiedModel(setting))
}

export function getOpus46PricingSuffix(fastMode: boolean): string {
  if (getAPIProvider() !== 'firstParty') return ''
  const pricing = formatModelPricing(getOpus46CostTier(fastMode))
  const fastModeIndicator = fastMode ? ` (${LIGHTNING_BOLT})` : ''
  return ` ·${fastModeIndicator} ${pricing}`
}

/**
 * Same shape as getOpus46PricingSuffix, but reads the Opus 5 cost entry so the
 * picker can't drift from /cost once real Opus 5 pricing is published.
 */
export function getOpus5PricingSuffix(fastMode: boolean): string {
  if (getAPIProvider() !== 'firstParty') return ''
  const pricing = formatModelPricing(getOpus5CostTier(fastMode))
  const fastModeIndicator = fastMode ? ` (${LIGHTNING_BOLT})` : ''
  return ` ·${fastModeIndicator} ${pricing}`
}

/** Same shape again, reading the Opus 5.5 cost entry. */
export function getOpus55PricingSuffix(fastMode: boolean): string {
  if (getAPIProvider() !== 'firstParty') return ''
  const pricing = formatModelPricing(getOpus55CostTier(fastMode))
  const fastModeIndicator = fastMode ? ` (${LIGHTNING_BOLT})` : ''
  return ` ·${fastModeIndicator} ${pricing}`
}

/** And again for Opus 5.6, the current default Opus. */
export function getOpus56PricingSuffix(fastMode: boolean): string {
  if (getAPIProvider() !== 'firstParty') return ''
  const pricing = formatModelPricing(getOpus56CostTier(fastMode))
  const fastModeIndicator = fastMode ? ` (${LIGHTNING_BOLT})` : ''
  return ` ·${fastModeIndicator} ${pricing}`
}

export function isOpus1mMergeEnabled(): boolean {
  if (
    is1mContextDisabled() ||
    isProSubscriber() ||
    getAPIProvider() !== 'firstParty'
  ) {
    return false
  }
  // Fail closed when a subscriber's subscription type is unknown. The VS Code
  // config-loading subprocess can have OAuth tokens with valid scopes but no
  // subscriptionType field (stale or partial refresh). Without this guard,
  // isProSubscriber() returns false for such users and the merge leaks
  // opus[1m] into the model dropdown — the API then rejects it with a
  // misleading "rate limit reached" error.
  if (isClaudeAISubscriber() && getSubscriptionType() === null) {
    return false
  }
  return true
}

// @[MODEL LAUNCH]: Add display name cases for the new model (base + [1m] variant if applicable).
/**
 * Returns a human-readable display name for known public models, or null
 * if the model is not recognized as a public model.
 */
export function getPublicModelDisplayName(model: ModelName): string | null {
  // For OpenAI/Gemini/Codex/GitHub providers, show the actual model name not a Claude alias
  if (getAPIProvider() === 'openai' || getAPIProvider() === 'gemini' || getAPIProvider() === 'codex' || getAPIProvider() === 'github') {
    if (COPILOT_DISPLAY_NAMES[model]) {
      return COPILOT_DISPLAY_NAMES[model]
    }
    if (getAPIProvider() === 'github') {
      // Live catalog covers models the hardcoded registry doesn't know yet.
      const { getCopilotDisplayName } =
        require('src/providers/model/copilotModelCatalog.js') as typeof import('src/providers/model/copilotModelCatalog.js')
      return getCopilotDisplayName(model) ?? null
    }
    return null
  }
  switch (model) {
    case 'gpt-5.5':
      return 'GPT-5.5'
    case 'gpt-5.4':
      return 'GPT-5.4'
    case 'gpt-5.3-codex-spark':
      return 'GPT-5.3 Codex Spark'
    case getModelStrings().fable52:
      // 1M context is the default on Fable 5.2 — no [1m] variant needed.
      return 'Fable 5.2'
    case getModelStrings().fable51:
      // 1M context is the default on Fable 5.1 — no [1m] variant needed.
      return 'Fable 5.1'
    case getModelStrings().opus56:
      // 1M context is the default on Opus 5.6 — no [1m] variant needed.
      return 'Opus 5.6'
    case getModelStrings().opus55:
      // 1M context is the default on Opus 5.5 — no [1m] variant needed.
      return 'Opus 5.5'
    case getModelStrings().opus5:
      // 1M context is the default on Opus 5 — no [1m] variant needed.
      return 'Opus 5'
    case getModelStrings().opus48:
      return 'Opus 4.8'
    case getModelStrings().opus48 + '[1m]':
      // Always annotate the 1M variant. The picker now offers both the 200k
      // and the [1m] flavor of each Opus generation (even for merged accounts),
      // so the "(1M context)" suffix is what distinguishes them — matching the
      // always-on annotation for Sonnet [1m] below.
      return 'Opus 4.8 (1M context)'
    case getModelStrings().opus47:
      return 'Opus 4.7'
    case getModelStrings().opus47 + '[1m]':
      return 'Opus 4.7 (1M context)'
    case getModelStrings().opus46:
      return 'Opus 4.6'
    case getModelStrings().opus46 + '[1m]':
      return 'Opus 4.6 (1M context)'
    case getModelStrings().opus45:
      return 'Opus 4.5'
    case getModelStrings().opus41:
      return 'Opus 4.1'
    case getModelStrings().opus40:
      return 'Opus 4'
    case getModelStrings().sonnet56:
      // 1M context is the default on Sonnet 5.6 — no [1m] variant needed.
      return 'Sonnet 5.6'
    case getModelStrings().sonnet55:
      // 1M context is the default on Sonnet 5.5 — no [1m] variant needed.
      return 'Sonnet 5.5'
    case getModelStrings().sonnet5:
      // 1M context is the default on Sonnet 5 — no [1m] variant needed.
      return 'Sonnet 5'
    case getModelStrings().sonnet46 + '[1m]':
      return 'Sonnet 4.6 (1M context)'
    case getModelStrings().sonnet46:
      return 'Sonnet 4.6'
    case getModelStrings().sonnet45 + '[1m]':
      return 'Sonnet 4.5 (1M context)'
    case getModelStrings().sonnet45:
      return 'Sonnet 4.5'
    case getModelStrings().sonnet40:
      return 'Sonnet 4'
    case getModelStrings().sonnet40 + '[1m]':
      return 'Sonnet 4 (1M context)'
    case getModelStrings().sonnet37:
      return 'Sonnet 3.7'
    case getModelStrings().sonnet35:
      return 'Sonnet 3.5'
    case getModelStrings().haiku55:
      // 1M context is the default on Haiku 5.5 — no [1m] variant needed.
      return 'Haiku 5.5'
    case getModelStrings().haiku45:
      return 'Haiku 4.5'
    case getModelStrings().haiku35:
      return 'Haiku 3.5'
    default:
      return null
  }
}

export function renderModelName(model: ModelName): string {
  const publicName = getPublicModelDisplayName(model)
  if (publicName) {
    return publicName
  }
  // Handle GitHub Copilot special model aliases
  if (model === 'github:copilot') {
    return 'GPT-4o'
  }
  return model
}

/**
 * Returns a full model name for use in this session, possibly after resolving
 * a model alias.
 *
 * This function intentionally does not support version numbers to align with
 * the model switcher.
 *
 * Supports [1m] suffix on any model alias (e.g., haiku[1m], sonnet[1m]) to enable
 * 1M context window without requiring each variant to be in MODEL_ALIASES.
 *
 * @param modelInput The model alias or name provided by the user.
 */
export function parseUserSpecifiedModel(
  modelInput: ModelName | ModelAlias,
): ModelName {
  const modelInputTrimmed = normalizeModelSetting(modelInput)
  if (!modelInputTrimmed) {
    return getDefaultSonnetModel()
  }
  const normalizedModel = modelInputTrimmed.toLowerCase()

  const has1mTag = has1mContext(normalizedModel)
  const modelString = has1mTag
    ? normalizedModel.replace(/\[1m]$/i, '').trim()
    : normalizedModel

  if (isModelAlias(modelString)) {
    // A [1m] tag is meaningless on a native-1M default (Opus 5 / Sonnet 5 /
    // Fable 5): they have no 200k variant, so 'opus[1m]' would resolve to
    // 'claude-opus-5[1m]' — a phantom ID that pushes a context-1m beta header
    // and has no display-name case. Drop the tag for those.
    const withTag = (model: ModelName): ModelName =>
      has1mTag && !isNative1mModel(model) ? model + '[1m]' : model
    switch (modelString) {
      case 'opusplan':
        return withTag(getDefaultSonnetModel()) // Sonnet is default, Opus in plan mode
      case 'sonnet':
        return withTag(getDefaultSonnetModel())
      case 'haiku':
        return withTag(getDefaultHaikuModel())
      case 'opus':
        return withTag(getDefaultOpusModel())
      case 'best':
        return getBestModel()
      default:
    }
  }

  // Handle Codex aliases - map to actual model names
  if (modelString === 'codexplan') {
    return CODEX_DEFAULT_MODEL
  }
  if (modelString === 'codexspark') {
    return 'gpt-5.3-codex-spark'
  }

  // 'fable' shortcut — resolves to the latest Fable, Claude Fable 5.2, as
  // Claude Code's alias does. Not in the switch above: single-version tier, no
  // [1m] variant (1M is the default). 'fable5' follows it rather than the
  // retired Fable 5: pointing it at a dead string would undo
  // migrateFable5ToFable51. 'fable51' is the way to stay on 5.1.
  if (
    modelString === 'fable' ||
    modelString === 'fable5' ||
    modelString === 'fable52'
  ) {
    return getModelStrings().fable52
  }
  if (modelString === 'fable51') {
    return getModelStrings().fable51
  }

  // Opus 4/4.1 are no longer available on the first-party API (same as
  // Claude.ai) — silently remap to the current Opus default. The 'opus'
  // alias already resolves to 4.6, so the only users on these explicit
  // strings pinned them in settings/env/--model/SDK before 4.5 launched.
  // 3P providers may not yet have 4.6 capacity, so pass through unchanged.
  if (
    getAPIProvider() === 'firstParty' &&
    isLegacyOpusFirstParty(modelString) &&
    isLegacyModelRemapEnabled()
  ) {
    return getDefaultOpusModel() + (has1mTag ? '[1m]' : '')
  }

  // Preserve original case for custom model names (e.g., Azure Foundry deployment IDs)
  // Only strip [1m] suffix if present, maintaining case of the base model
  if (has1mTag) {
    return modelInputTrimmed.replace(/\[1m\]$/i, '').trim() + '[1m]'
  }
  return modelInputTrimmed
}

/**
 * Resolves a skill's `model:` frontmatter against the current model, carrying
 * the `[1m]` suffix over when the target family supports it.
 *
 * A skill author writing `model: opus` means "use opus-class reasoning" — not
 * "downgrade to 200K". If the user is on opus[1m] at 230K tokens and invokes a
 * skill with `model: opus`, passing the bare alias through drops the effective
 * context window from 1M to 200K, which trips autocompact at 23% apparent usage
 * and surfaces "Context limit reached" even though nothing overflowed.
 *
 * We only carry [1m] when the target actually supports it (sonnet/opus). A skill
 * with `model: haiku` on a 1M session still downgrades — haiku has no 1M variant,
 * so the autocompact that follows is correct. Skills that already specify [1m]
 * are left untouched.
 */
export function resolveSkillModelOverride(
  skillModel: string,
  currentModel: string,
): string {
  if (has1mContext(skillModel) || !has1mContext(currentModel)) {
    return skillModel
  }
  // modelSupports1M matches on canonical IDs ('claude-opus-4-6', 'claude-sonnet-4');
  // a bare 'opus' alias falls through getCanonicalName unmatched. Resolve first.
  if (modelSupports1M(parseUserSpecifiedModel(skillModel))) {
    return skillModel + '[1m]'
  }
  return skillModel
}

const LEGACY_OPUS_FIRSTPARTY = [
  'claude-opus-4-20250514',
  'claude-opus-4-1-20250805',
  'claude-opus-4-0',
  'claude-opus-4-1',
]

function isLegacyOpusFirstParty(model: string): boolean {
  return LEGACY_OPUS_FIRSTPARTY.includes(model)
}

/**
 * Opt-out for the legacy Opus 4.0/4.1 → current Opus remap.
 */
export function isLegacyModelRemapEnabled(): boolean {
  return !isEnvTruthy(process.env.CLAUDIN_DISABLE_LEGACY_MODEL_REMAP)
}

export function modelDisplayString(model: ModelSetting): string {
  if (model === null) {
    if (isClaudeAISubscriber()) {
      return `Default (${getClaudeAiUserDefaultModelDescription()})`
    }
    return `Default (${getDefaultMainLoopModel()})`
  }
  const resolvedModel = parseUserSpecifiedModel(model)
  return model === resolvedModel ? resolvedModel : `${model} (${resolvedModel})`
}

// @[MODEL LAUNCH]: Add a marketing name mapping for the new model below.
export function getMarketingNameForModel(modelId: string): string | undefined {
  if (getAPIProvider() === 'foundry') {
    // deployment ID is user-defined in Foundry, so it may have no relation to the actual model
    return undefined
  }

  const has1m = modelId.toLowerCase().includes('[1m]')
  const canonical = getCanonicalName(modelId)

  // Before the Fable 5 branch: 'claude-fable-5-2' and 'claude-fable-5-1'
  // contain 'claude-fable-5'.
  if (canonical.includes('claude-fable-5-2')) {
    return 'Fable 5.2'
  }
  if (canonical.includes('claude-fable-5-1')) {
    return 'Fable 5.1'
  }
  if (canonical.includes('claude-fable-5')) {
    return 'Fable 5'
  }
  // Before the Opus 5.5 branch — see firstPartyNameToCanonical.
  if (canonical.includes('claude-opus-5-6')) {
    // 1M context is the default on Opus 5.6 — no [1m] variant.
    return 'Opus 5.6'
  }
  // Before the Opus 5 branch — see firstPartyNameToCanonical.
  if (canonical.includes('claude-opus-5-5')) {
    // 1M context is the default on Opus 5.5 — no [1m] variant.
    return 'Opus 5.5'
  }
  if (canonical.includes('claude-opus-5')) {
    // 1M context is the default on Opus 5 — no [1m] variant.
    return 'Opus 5'
  }
  if (canonical.includes('claude-opus-4-8')) {
    return has1m ? 'Opus 4.8 (with 1M context)' : 'Opus 4.8'
  }
  if (canonical.includes('claude-opus-4-7')) {
    return has1m ? 'Opus 4.7 (with 1M context)' : 'Opus 4.7'
  }
  if (canonical.includes('claude-opus-4-6')) {
    return has1m ? 'Opus 4.6 (with 1M context)' : 'Opus 4.6'
  }
  if (canonical.includes('claude-opus-4-5')) {
    return 'Opus 4.5'
  }
  if (canonical.includes('claude-opus-4-1')) {
    return 'Opus 4.1'
  }
  if (canonical.includes('claude-opus-4')) {
    return 'Opus 4'
  }
  // Before the Sonnet 5.5 branch — see firstPartyNameToCanonical.
  if (canonical.includes('claude-sonnet-5-6')) {
    return 'Sonnet 5.6'
  }
  // Before the Sonnet 5 branch — see firstPartyNameToCanonical.
  if (canonical.includes('claude-sonnet-5-5')) {
    return 'Sonnet 5.5'
  }
  if (canonical.includes('claude-sonnet-5')) {
    return 'Sonnet 5'
  }
  if (canonical.includes('claude-sonnet-4-6')) {
    return has1m ? 'Sonnet 4.6 (with 1M context)' : 'Sonnet 4.6'
  }
  if (canonical.includes('claude-sonnet-4-5')) {
    return has1m ? 'Sonnet 4.5 (with 1M context)' : 'Sonnet 4.5'
  }
  if (canonical.includes('claude-sonnet-4')) {
    return has1m ? 'Sonnet 4 (with 1M context)' : 'Sonnet 4'
  }
  if (canonical.includes('claude-3-7-sonnet')) {
    return 'Claude 3.7 Sonnet'
  }
  if (canonical.includes('claude-3-5-sonnet')) {
    return 'Claude 3.5 Sonnet'
  }
  if (canonical.includes('claude-haiku-5-5')) {
    return 'Haiku 5.5'
  }
  if (canonical.includes('claude-haiku-4-5')) {
    return 'Haiku 4.5'
  }
  if (canonical.includes('claude-3-5-haiku')) {
    return 'Claude 3.5 Haiku'
  }

  return undefined
}

export function normalizeModelStringForAPI(model: string): string {
  return model.replace(/\[(1|2)m\]/gi, '')
}

// @[MODEL LAUNCH]: Add the new model here if its API rejects non-default sampling
// params (temperature/top_p/top_k → 400 invalid_request_error). Applies to the
// Opus 4.7+ family; other providers' models never canonicalize to opus, so they
// keep their existing temperature behavior.
export function modelRejectsSamplingParams(model: string): boolean {
  const canonical = getCanonicalName(model)
  return (
    canonical.includes('opus-4-7') ||
    canonical.includes('opus-4-8') ||
    canonical.includes('opus-5') ||
    canonical.includes('fable-5') ||
    canonical.includes('sonnet-5') ||
    // Measured 2026-10-07: `temperature: 0` and `top_p` are a 400 on Haiku 5.5.
    canonical.includes('haiku-5')
  )
}
