import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { setHasUnknownModelCost } from 'src/platform/bootstrap/state.js'
import { isFastModeEnabled } from 'src/providers/fastMode.js'
import {
  CLAUDE_3_5_HAIKU_CONFIG,
  CLAUDE_3_5_V2_SONNET_CONFIG,
  CLAUDE_3_7_SONNET_CONFIG,
  CLAUDE_FABLE_5_1_CONFIG,
  CLAUDE_FABLE_5_2_CONFIG,
  CLAUDE_HAIKU_4_5_CONFIG,
  CLAUDE_HAIKU_5_5_CONFIG,
  CLAUDE_OPUS_4_1_CONFIG,
  CLAUDE_OPUS_4_5_CONFIG,
  CLAUDE_OPUS_4_6_CONFIG,
  CLAUDE_OPUS_4_7_CONFIG,
  CLAUDE_OPUS_4_8_CONFIG,
  CLAUDE_OPUS_5_CONFIG,
  CLAUDE_OPUS_5_5_CONFIG,
  CLAUDE_OPUS_5_6_CONFIG,
  CLAUDE_OPUS_4_CONFIG,
  CLAUDE_SONNET_4_5_CONFIG,
  CLAUDE_SONNET_4_6_CONFIG,
  CLAUDE_SONNET_4_CONFIG,
  CLAUDE_SONNET_5_CONFIG,
  CLAUDE_SONNET_5_5_CONFIG,
  CLAUDE_SONNET_5_6_CONFIG,
} from 'src/providers/model/configs.js'
import {
  firstPartyNameToCanonical,
  getCanonicalName,
  getDefaultMainLoopModelSetting,
  type ModelShortName,
} from 'src/providers/model/model.js'
import { tryGetActiveProvider } from 'src/providers/presets/activeProvider.js'
import { isLocalProviderUrl } from 'src/providers/presets/providerConfig.js'
import { formatTokens } from 'src/shared/text/format.js'

// @see https://platform.claude.com/docs/en/about-claude/pricing
export type ModelCosts = {
  inputTokens: number
  outputTokens: number
  promptCacheWriteTokens: number
  // 1h ephemeral cache write price per Mtok. Anthropic-only; when omitted, the
  // 1h TTL bucket falls back to `promptCacheWriteTokens` (5m pricing).
  promptCacheWrite1hTokens?: number
  promptCacheReadTokens: number
  webSearchRequests: number
  // The rates a request bills at once its prompt — input, cache reads and cache
  // writes together — is over `abovePromptTokens`. Every rate switches, output
  // included, as Claude Code's `long_prompt` does. Haiku 5.5 is the first model
  // priced this way.
  longPrompt?: Omit<ModelCosts, 'webSearchRequests' | 'longPrompt'> & {
    abovePromptTokens: number
  }
}

// Pricing tier for Sonnet 5: $2 input / $10 output per Mtok
export const COST_TIER_2_10 = {
  inputTokens: 2,
  outputTokens: 10,
  promptCacheWriteTokens: 2.5,
  promptCacheWrite1hTokens: 4,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Sonnet 5.5 and 5.6: Sonnet 5's $2/$10 with a cache read of
// 0.05x the input ($0.10), as Opus 5.5 and 5.6 have. 5.5 launched at 0.1x and
// was cut on 2026-10-07 (API release notes); 5.6 launched with the lower one.
export const COST_TIER_2_10_CACHE_READ_0_10 = {
  ...COST_TIER_2_10,
  promptCacheReadTokens: 0.1,
} as const satisfies ModelCosts

// Standard pricing tier for Sonnet models: $3 input / $15 output per Mtok
export const COST_TIER_3_15 = {
  inputTokens: 3,
  outputTokens: 15,
  promptCacheWriteTokens: 3.75,
  promptCacheWrite1hTokens: 6,
  promptCacheReadTokens: 0.3,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Opus 4/4.1: $15 input / $75 output per Mtok
export const COST_TIER_15_75 = {
  inputTokens: 15,
  outputTokens: 75,
  promptCacheWriteTokens: 18.75,
  promptCacheWrite1hTokens: 30,
  promptCacheReadTokens: 1.5,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Opus 4.5: $5 input / $25 output per Mtok
export const COST_TIER_5_25 = {
  inputTokens: 5,
  outputTokens: 25,
  promptCacheWriteTokens: 6.25,
  promptCacheWrite1hTokens: 10,
  promptCacheReadTokens: 0.5,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Claude Opus 5.5: $4 input / $20 output per Mtok — 20% under
// Opus 5. The cache read is the second irregular number in this table: 0.05x
// the base input price ($0.20), where the standard multiplier is 0.1x ($0.40)
// and Fable 5.1 uses 0.025x. Anthropic's pricing page carries a footnote for
// exactly this model. Do not "fix" it to $0.40 to match the pattern.
export const COST_TIER_4_20 = {
  inputTokens: 4,
  outputTokens: 20,
  promptCacheWriteTokens: 5,
  promptCacheWrite1hTokens: 8,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// PROVISIONAL fast-mode tier for Opus 5.5: $8 input / $40 output per Mtok.
// That figure comes from the launch announcement, not from the docs pricing
// table, and it is a 2x premium where every earlier Opus fast tier was 6x
// (COST_TIER_30_150 against COST_TIER_5_25). Verify against the pricing page's
// fast-mode section and correct this if it is published differently.
// Not exported: getOpus55CostTier below is the only consumer, and an exported
// constant nothing imports is what deadcode:exports flags.
const COST_TIER_8_40 = {
  inputTokens: 8,
  outputTokens: 40,
  promptCacheWriteTokens: 10,
  promptCacheWrite1hTokens: 16,
  promptCacheReadTokens: 0.4,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Claude Fable 5.1: $10 input / $50 output per Mtok.
// The cache read is the one irregular number in the whole table: Fable 5.1 and
// Mythos 5.1 price it at 0.025x the base input ($0.25), where every other model
// uses the standard 0.1x. Do not "fix" it to $1 to match the pattern.
export const COST_TIER_10_50 = {
  inputTokens: 10,
  outputTokens: 50,
  promptCacheWriteTokens: 12.5,
  promptCacheWrite1hTokens: 20,
  promptCacheReadTokens: 0.25,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for Claude Fable 5.2: $8 input / $40 output per Mtok, 20% under
// Fable 5.1, with 5.1's irregular 0.025x cache read ($0.20, not the standard
// $0.80). Claude Code's catalog calls it tier_8_40_cache_read_0_20. Not the
// Opus 5.5 fast tier above, which shares $8/$40 but reads at $0.40.
export const COST_TIER_8_40_CACHE_READ_0_20 = {
  inputTokens: 8,
  outputTokens: 40,
  promptCacheWriteTokens: 10,
  promptCacheWrite1hTokens: 16,
  promptCacheReadTokens: 0.2,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing tier for the retired Claude Fable 5: same $10/$50 as Fable 5.1, but
// its cache read used the standard 0.1x multiplier. Reachable only through an
// agent frontmatter pin — see the Fable 5 branch in firstPartyNameToCanonical.
export const COST_TIER_10_50_FABLE_5 = {
  inputTokens: 10,
  outputTokens: 50,
  promptCacheWriteTokens: 12.5,
  promptCacheWrite1hTokens: 20,
  promptCacheReadTokens: 1,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Fast mode pricing for Opus 4.6/4.7: $30 input / $150 output per Mtok
export const COST_TIER_30_150 = {
  inputTokens: 30,
  outputTokens: 150,
  promptCacheWriteTokens: 37.5,
  promptCacheWrite1hTokens: 60,
  promptCacheReadTokens: 3,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing for Haiku 3.5: $0.80 input / $4 output per Mtok
export const COST_HAIKU_35 = {
  inputTokens: 0.8,
  outputTokens: 4,
  promptCacheWriteTokens: 1,
  promptCacheWrite1hTokens: 1.6,
  promptCacheReadTokens: 0.08,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing for Haiku 4.5: $1 input / $5 output per Mtok
export const COST_HAIKU_45 = {
  inputTokens: 1,
  outputTokens: 5,
  promptCacheWriteTokens: 1.25,
  promptCacheWrite1hTokens: 2,
  promptCacheReadTokens: 0.1,
  webSearchRequests: 0.01,
} as const satisfies ModelCosts

// Pricing for Haiku 5.5: $0.10 input / $0.50 output per Mtok for prompts up to
// 100K tokens, $0.50 / $2.50 above. The cache multipliers are the standard
// 1.25x / 2x / 0.1x at both sizes.
export const COST_HAIKU_55 = {
  inputTokens: 0.1,
  outputTokens: 0.5,
  promptCacheWriteTokens: 0.125,
  promptCacheWrite1hTokens: 0.2,
  promptCacheReadTokens: 0.01,
  webSearchRequests: 0.01,
  longPrompt: {
    abovePromptTokens: 100_000,
    inputTokens: 0.5,
    outputTokens: 2.5,
    promptCacheWriteTokens: 0.625,
    promptCacheWrite1hTokens: 1,
    promptCacheReadTokens: 0.05,
  },
} as const satisfies ModelCosts

const DEFAULT_UNKNOWN_MODEL_COST = COST_TIER_5_25

/**
 * Public list pricing snapshot for non-Claude models (2026-04). Without this,
 * non-Anthropic providers fell through to `DEFAULT_UNKNOWN_MODEL_COST` ($5/$25
 * Opus tier) — DeepSeek at $0.14/Mtok appeared as $5/Mtok in `/cost`.
 *
 * Cache read rates are populated by `cacheMetrics.ts` for OpenAI/DeepSeek/Codex
 * (mapping `prompt_cache_hit_tokens` / `prompt_tokens_details.cached_tokens`),
 * so getting `promptCacheReadTokens` right matters for `/cost`. Cache write is
 * hardcoded 0 in non-Anthropic shims today; values here are kept coherent with
 * each provider's public list pricing for forward-compat.
 *
 * Pattern matching is order-sensitive (more specific first). Refresh manually
 * when providers re-price; sources noted inline.
 *
 * A row with `until` (epoch ms) is the price up to that instant; the next row
 * matching the same model takes over after it. For prices announced with a
 * date, so the table does not go stale on its own.
 */
export const NON_CLAUDE_MODEL_COSTS: ReadonlyArray<{
  pattern: RegExp
  cost: ModelCosts
  label: string
  until?: number
}> = [
  // OpenAI GPT-6 family (developers.openai.com/api/docs/pricing). Cache reads
  // are 0.05x the base input across the family, and there is no cache-WRITE
  // charge, so promptCacheWriteTokens mirrors the input rate as it does for
  // every other OpenAI row here. Astra and Sol switch to a higher tier above a
  // 272k prompt — the same `longPrompt` mechanism the Gemini Pro rows use.
  // Without these rows the whole gpt-6.x family fell through the table (the
  // gpt-5 row does not match a 6) and reported an unknown cost.
  { pattern: /gpt-6\.3-astra/i,  label: 'gpt-6.3-astra',  cost: { inputTokens: 8,    outputTokens: 40,   promptCacheWriteTokens: 8,    promptCacheReadTokens: 0.40,  webSearchRequests: 0, longPrompt: { abovePromptTokens: 272_000, inputTokens: 16, outputTokens: 60, promptCacheWriteTokens: 16, promptCacheReadTokens: 0.80 } } },
  { pattern: /gpt-6\.2-cyber/i,  label: 'gpt-6.2-cyber',  cost: { inputTokens: 40,   outputTokens: 200,  promptCacheWriteTokens: 40,   promptCacheReadTokens: 2,     webSearchRequests: 0 } },
  { pattern: /gpt-6\.2-astra/i,  label: 'gpt-6.2-astra',  cost: { inputTokens: 8,    outputTokens: 40,   promptCacheWriteTokens: 8,    promptCacheReadTokens: 0.40,  webSearchRequests: 0 } },
  { pattern: /gpt-6\.2-sol/i,    label: 'gpt-6.2-sol',    cost: { inputTokens: 2,    outputTokens: 10,   promptCacheWriteTokens: 2,    promptCacheReadTokens: 0.10,  webSearchRequests: 0, longPrompt: { abovePromptTokens: 272_000, inputTokens: 4, outputTokens: 15, promptCacheWriteTokens: 4, promptCacheReadTokens: 0.20 } } },
  { pattern: /gpt-6\.1-terra/i,  label: 'gpt-6.1-terra',  cost: { inputTokens: 1,    outputTokens: 5,    promptCacheWriteTokens: 1,    promptCacheReadTokens: 0.05,  webSearchRequests: 0 } },
  { pattern: /gpt-6(?:\.1)?-sol/i, label: 'gpt-6-sol',    cost: { inputTokens: 2,    outputTokens: 10,   promptCacheWriteTokens: 2,    promptCacheReadTokens: 0.10,  webSearchRequests: 0 } },
  { pattern: /gpt-6-rosalind/i,  label: 'gpt-6-rosalind', cost: { inputTokens: 10,   outputTokens: 50,   promptCacheWriteTokens: 10,   promptCacheReadTokens: 0.50,  webSearchRequests: 0 } },
  { pattern: /gpt-6-astra/i,     label: 'gpt-6-astra',    cost: { inputTokens: 10,   outputTokens: 50,   promptCacheWriteTokens: 10,   promptCacheReadTokens: 0.50,  webSearchRequests: 0 } },
  { pattern: /gpt-6-luna/i,      label: 'gpt-6-luna',     cost: { inputTokens: 0.10, outputTokens: 0.50, promptCacheWriteTokens: 0.10, promptCacheReadTokens: 0.005, webSearchRequests: 0 } },
  // OpenAI GPT-5 family — 90% cache discount
  { pattern: /gpt-5-nano/i,     label: 'gpt-5-nano',     cost: { inputTokens: 0.05, outputTokens: 0.40, promptCacheWriteTokens: 0.05, promptCacheReadTokens: 0.005, webSearchRequests: 0 } },
  { pattern: /gpt-5-mini/i,     label: 'gpt-5-mini',     cost: { inputTokens: 0.25, outputTokens: 2,    promptCacheWriteTokens: 0.25, promptCacheReadTokens: 0.025, webSearchRequests: 0 } },
  { pattern: /gpt-5/i,          label: 'gpt-5',          cost: { inputTokens: 1.25, outputTokens: 10,   promptCacheWriteTokens: 1.25, promptCacheReadTokens: 0.125, webSearchRequests: 0 } },
  // OpenAI 4.x and 4o — 50% cache discount
  { pattern: /gpt-4o-mini/i,    label: 'gpt-4o-mini',    cost: { inputTokens: 0.15, outputTokens: 0.60, promptCacheWriteTokens: 0.15, promptCacheReadTokens: 0.075, webSearchRequests: 0 } },
  { pattern: /gpt-4o/i,         label: 'gpt-4o',         cost: { inputTokens: 2.50, outputTokens: 10,   promptCacheWriteTokens: 2.50, promptCacheReadTokens: 1.25,  webSearchRequests: 0 } },
  { pattern: /gpt-4\.1/i,       label: 'gpt-4.1',        cost: { inputTokens: 2,    outputTokens: 8,    promptCacheWriteTokens: 2,    promptCacheReadTokens: 0.50,  webSearchRequests: 0 } },
  // OpenAI o-series — 50% cache discount
  { pattern: /o4-mini/i,        label: 'o4-mini',        cost: { inputTokens: 0.55, outputTokens: 2.20, promptCacheWriteTokens: 0.55, promptCacheReadTokens: 0.275, webSearchRequests: 0 } },
  { pattern: /\bo3\b/i,         label: 'o3',             cost: { inputTokens: 15,   outputTokens: 60,   promptCacheWriteTokens: 15,   promptCacheReadTokens: 7.50,  webSearchRequests: 0 } },
  { pattern: /\bo1\b/i,         label: 'o1',             cost: { inputTokens: 15,   outputTokens: 60,   promptCacheWriteTokens: 15,   promptCacheReadTokens: 7.50,  webSearchRequests: 0 } },
  // Google Gemini — ~10% cache discount. Gemini 4/3.x and 2.5 Flash-Lite:
  // Standard list prices (ai.google.dev/gemini-api/docs/pricing, 2026-10-28),
  // with the >200k-prompt tier of the Pro models and the announced re-pricing
  // of 4 Argon (2026-12-01) and 3.6/3.8 Flash (2027-01-01).
  { pattern: /gemini-4-argon/i,           label: 'gemini-4-argon',        until: Date.UTC(2026, 11, 1), cost: { inputTokens: 2,    outputTokens: 10,   promptCacheWriteTokens: 2,    promptCacheReadTokens: 0.10,  webSearchRequests: 0 } },
  { pattern: /gemini-4-argon/i,           label: 'gemini-4-argon',        cost: { inputTokens: 4,    outputTokens: 20,   promptCacheWriteTokens: 4,    promptCacheReadTokens: 0.20,  webSearchRequests: 0 } },
  // Gemini 4 Carbon/Neon and Helium (aistudio.google.com/docs/pricing). Named
  // rather than matched by family: without a row each fell to the generic
  // `gemini` row at the bottom and billed at Flash prices.
  { pattern: /gemini-4-carbon/i,          label: 'gemini-4-carbon',       cost: { inputTokens: 4,    outputTokens: 20,   promptCacheWriteTokens: 4,    promptCacheReadTokens: 0.40,  webSearchRequests: 0 } },
  { pattern: /gemini-4-neon/i,            label: 'gemini-4-neon',         cost: { inputTokens: 3,    outputTokens: 15,   promptCacheWriteTokens: 3,    promptCacheReadTokens: 0.30,  webSearchRequests: 0 } },
  { pattern: /gemini-(?:4-)?helium/i,     label: 'gemini-helium',         cost: { inputTokens: 1.50, outputTokens: 7.50, promptCacheWriteTokens: 1.50, promptCacheReadTokens: 0.15,  webSearchRequests: 0 } },
  { pattern: /gemini-3(?:\.\d+)?-pro/i,   label: 'gemini-3-pro',          cost: { inputTokens: 2,    outputTokens: 12,   promptCacheWriteTokens: 2,    promptCacheReadTokens: 0.20,  webSearchRequests: 0, longPrompt: { abovePromptTokens: 200_000, inputTokens: 4, outputTokens: 18, promptCacheWriteTokens: 4, promptCacheReadTokens: 0.40 } } },
  { pattern: /gemini-3\.1-flash-lite/i,   label: 'gemini-3.1-flash-lite', cost: { inputTokens: 0.25, outputTokens: 1.50, promptCacheWriteTokens: 0.25, promptCacheReadTokens: 0.025, webSearchRequests: 0 } },
  { pattern: /gemini-3\.5-flash-lite/i,   label: 'gemini-3.5-flash-lite', cost: { inputTokens: 0.30, outputTokens: 2.50, promptCacheWriteTokens: 0.30, promptCacheReadTokens: 0.03,  webSearchRequests: 0 } },
  { pattern: /gemini-3\.[68]-flash/i,     label: 'gemini-3.8-flash',      until: Date.UTC(2027, 0, 1), cost: { inputTokens: 0.75, outputTokens: 3.75, promptCacheWriteTokens: 0.75, promptCacheReadTokens: 0.075, webSearchRequests: 0 } },
  { pattern: /gemini-3\.[68]-flash/i,     label: 'gemini-3.8-flash',      cost: { inputTokens: 1.50, outputTokens: 7.50, promptCacheWriteTokens: 1.50, promptCacheReadTokens: 0.15,  webSearchRequests: 0 } },
  { pattern: /gemini-3-flash/i,           label: 'gemini-3-flash',        cost: { inputTokens: 0.50, outputTokens: 3,    promptCacheWriteTokens: 0.50, promptCacheReadTokens: 0.05,  webSearchRequests: 0 } },
  { pattern: /gemini.*2\.5.*pro/i,   label: 'gemini-2.5-pro',   cost: { inputTokens: 1.25, outputTokens: 10,   promptCacheWriteTokens: 1.25, promptCacheReadTokens: 0.125, webSearchRequests: 0, longPrompt: { abovePromptTokens: 200_000, inputTokens: 2.50, outputTokens: 15, promptCacheWriteTokens: 2.50, promptCacheReadTokens: 0.25 } } },
  { pattern: /gemini.*2\.5.*flash.*lite/i, label: 'gemini-2.5-flash-lite', cost: { inputTokens: 0.10, outputTokens: 0.40, promptCacheWriteTokens: 0.10, promptCacheReadTokens: 0.01, webSearchRequests: 0 } },
  { pattern: /gemini.*2\.5.*flash/i, label: 'gemini-2.5-flash', cost: { inputTokens: 0.30, outputTokens: 2.50, promptCacheWriteTokens: 0.30, promptCacheReadTokens: 0.030, webSearchRequests: 0 } },
  { pattern: /gemini.*flash/i,       label: 'gemini-flash',     cost: { inputTokens: 0.10, outputTokens: 0.40, promptCacheWriteTokens: 0.10, promptCacheReadTokens: 0.025, webSearchRequests: 0 } },
  { pattern: /gemini.*pro/i,         label: 'gemini-pro',       cost: { inputTokens: 1.25, outputTokens: 5,    promptCacheWriteTokens: 1.25, promptCacheReadTokens: 0.125, webSearchRequests: 0 } },
  { pattern: /gemini/i,              label: 'gemini',           cost: { inputTokens: 0.30, outputTokens: 2.50, promptCacheWriteTokens: 0.30, promptCacheReadTokens: 0.030, webSearchRequests: 0 } },
  // DeepSeek — ~98% cache discount (cache hit $0.0028 vs miss $0.14)
  { pattern: /deepseek/i,            label: 'deepseek',         cost: { inputTokens: 0.14, outputTokens: 0.28, promptCacheWriteTokens: 0.14, promptCacheReadTokens: 0.0028, webSearchRequests: 0 } },
  // Moonshot / Kimi — kimi-for-coding endpoint ~$1/$2; kimi-k2 ~$0.60/$2.50
  { pattern: /kimi-for-coding/i,     label: 'kimi-for-coding',  cost: { inputTokens: 1,    outputTokens: 2,    promptCacheWriteTokens: 1,    promptCacheReadTokens: 0.10, webSearchRequests: 0 } },
  // K3 is the generation above K2 and costs 5x it (platform.moonshot.ai/docs/
  // pricing/chat-k3). `\bk3\b` also catches the bare `k3` id the Moonshot
  // endpoint uses, which no row matched before.
  { pattern: /\bk3\b/i,              label: 'kimi-k3',          cost: { inputTokens: 3,    outputTokens: 15,   promptCacheWriteTokens: 3,    promptCacheReadTokens: 0.30, webSearchRequests: 0 } },
  { pattern: /kimi/i,                label: 'kimi',             cost: { inputTokens: 0.60, outputTokens: 2.50, promptCacheWriteTokens: 0.60, promptCacheReadTokens: 0.06, webSearchRequests: 0 } },
  { pattern: /moonshot/i,            label: 'moonshot',         cost: { inputTokens: 0.60, outputTokens: 2.50, promptCacheWriteTokens: 0.60, promptCacheReadTokens: 0.06, webSearchRequests: 0 } },
  // Mistral — sem cache discount publicado
  // Mistral 5 Nano and Flash (public preview 2026-12-17) DO publish a cached
  // input rate, unlike the older tiers below.
  { pattern: /mistral-5(?:-0)?-nano/i,  label: 'mistral-5-nano',  cost: { inputTokens: 0.105, outputTokens: 0.30, promptCacheWriteTokens: 0.105, promptCacheReadTokens: 0.0125, webSearchRequests: 0 } },
  { pattern: /mistral-5(?:-0)?-flash/i, label: 'mistral-5-flash', cost: { inputTokens: 0.21,  outputTokens: 0.60, promptCacheWriteTokens: 0.21,  promptCacheReadTokens: 0.025,  webSearchRequests: 0 } },
  { pattern: /devstral/i,            label: 'devstral',         cost: { inputTokens: 0.10, outputTokens: 0.30, promptCacheWriteTokens: 0.10, promptCacheReadTokens: 0.10, webSearchRequests: 0 } },
  { pattern: /mistral.*large.*3/i,   label: 'mistral-large-3',  cost: { inputTokens: 0.50, outputTokens: 1.50, promptCacheWriteTokens: 0.50, promptCacheReadTokens: 0.50, webSearchRequests: 0 } },
  { pattern: /mistral.*large/i,      label: 'mistral-large',    cost: { inputTokens: 2,    outputTokens: 6,    promptCacheWriteTokens: 2,    promptCacheReadTokens: 2,    webSearchRequests: 0 } },
  { pattern: /mistral.*medium/i,     label: 'mistral-medium',   cost: { inputTokens: 0.40, outputTokens: 2,    promptCacheWriteTokens: 0.40, promptCacheReadTokens: 0.40, webSearchRequests: 0 } },
  { pattern: /mistral.*small/i,      label: 'mistral-small',    cost: { inputTokens: 0.10, outputTokens: 0.30, promptCacheWriteTokens: 0.10, promptCacheReadTokens: 0.10, webSearchRequests: 0 } },
  { pattern: /ministral.*8b/i,       label: 'ministral-8b',     cost: { inputTokens: 0.10, outputTokens: 0.10, promptCacheWriteTokens: 0.10, promptCacheReadTokens: 0.10, webSearchRequests: 0 } },
  { pattern: /ministral.*3b/i,       label: 'ministral-3b',     cost: { inputTokens: 0.04, outputTokens: 0.04, promptCacheWriteTokens: 0.04, promptCacheReadTokens: 0.04, webSearchRequests: 0 } },
  // Llama — preços médios (Groq tier); host varia
  { pattern: /llama.*405/i,          label: 'llama-405b',       cost: { inputTokens: 3.50, outputTokens: 3.50, promptCacheWriteTokens: 3.50, promptCacheReadTokens: 3.50, webSearchRequests: 0 } },
  { pattern: /llama.*70/i,           label: 'llama-70b',        cost: { inputTokens: 0.59, outputTokens: 0.79, promptCacheWriteTokens: 0.59, promptCacheReadTokens: 0.59, webSearchRequests: 0 } },
  { pattern: /llama.*8b/i,           label: 'llama-8b',         cost: { inputTokens: 0.10, outputTokens: 0.10, promptCacheWriteTokens: 0.10, promptCacheReadTokens: 0.10, webSearchRequests: 0 } },
  // Outros providers OpenAI-compat
  { pattern: /qwen/i,                label: 'qwen',             cost: { inputTokens: 0.50, outputTokens: 1.50, promptCacheWriteTokens: 0.50, promptCacheReadTokens: 0.50, webSearchRequests: 0 } },
  { pattern: /minimax/i,             label: 'minimax',          cost: { inputTokens: 0.20, outputTokens: 1.10, promptCacheWriteTokens: 0.20, promptCacheReadTokens: 0.20, webSearchRequests: 0 } },
  // Z.ai GLM (docs.z.ai) — 5.4 and the 5.3 Flash tier price well above the
  // generic row below, which every GLM id used to take.
  { pattern: /glm-5\.4/i,            label: 'glm-5.4',          cost: { inputTokens: 1.40, outputTokens: 4.40, promptCacheWriteTokens: 1.40, promptCacheReadTokens: 0.26, webSearchRequests: 0 } },
  { pattern: /glm-5\.3-flash/i,      label: 'glm-5.3-flash',    cost: { inputTokens: 0.15, outputTokens: 0.50, promptCacheWriteTokens: 0.15, promptCacheReadTokens: 0.03, webSearchRequests: 0 } },
  { pattern: /\bglm/i,               label: 'glm',              cost: { inputTokens: 0.50, outputTokens: 1.50, promptCacheWriteTokens: 0.50, promptCacheReadTokens: 0.50, webSearchRequests: 0 } },
  // Grok (xAI) — fast variants 25% of flagship; ~75% cache discount on fast tier
  { pattern: /grok.*4.*fast/i,       label: 'grok-4-fast',      cost: { inputTokens: 0.20, outputTokens: 0.50, promptCacheWriteTokens: 0.20, promptCacheReadTokens: 0.05,  webSearchRequests: 0 } },
  // Grok 4.5/4.6/4.7 share one price with a second tier above a 200k prompt
  // (docs.grok.com/developers/grok-4-7). Before the generic grok-4 row, which
  // would bill them at Grok 4's $3/$15.
  { pattern: /grok-4\.[567]/i,       label: 'grok-4.7',         cost: { inputTokens: 2,    outputTokens: 6,    promptCacheWriteTokens: 2,    promptCacheReadTokens: 0.50,  webSearchRequests: 0, longPrompt: { abovePromptTokens: 200_000, inputTokens: 4, outputTokens: 12, promptCacheWriteTokens: 4, promptCacheReadTokens: 1 } } },
  { pattern: /grok.*4\.20/i,         label: 'grok-4.20',        cost: { inputTokens: 2,    outputTokens: 6,    promptCacheWriteTokens: 2,    promptCacheReadTokens: 0.50,  webSearchRequests: 0 } },
  { pattern: /grok.*4/i,             label: 'grok-4',           cost: { inputTokens: 3,    outputTokens: 15,   promptCacheWriteTokens: 3,    promptCacheReadTokens: 0.75,  webSearchRequests: 0 } },
  { pattern: /grok/i,                label: 'grok',             cost: { inputTokens: 2,    outputTokens: 6,    promptCacheWriteTokens: 2,    promptCacheReadTokens: 0.50,  webSearchRequests: 0 } },
  // Cohere Command — sem cache discount publicado
  { pattern: /command-?r-?plus|command-r\+/i, label: 'command-r-plus', cost: { inputTokens: 2.50, outputTokens: 10,   promptCacheWriteTokens: 2.50, promptCacheReadTokens: 2.50, webSearchRequests: 0 } },
  { pattern: /command-?a\b/i,        label: 'command-a',        cost: { inputTokens: 2.50, outputTokens: 10,   promptCacheWriteTokens: 2.50, promptCacheReadTokens: 2.50, webSearchRequests: 0 } },
  { pattern: /command-?r7b/i,        label: 'command-r7b',      cost: { inputTokens: 0.0375, outputTokens: 0.15, promptCacheWriteTokens: 0.0375, promptCacheReadTokens: 0.0375, webSearchRequests: 0 } },
  { pattern: /command-?r/i,          label: 'command-r',        cost: { inputTokens: 0.15, outputTokens: 0.60, promptCacheWriteTokens: 0.15, promptCacheReadTokens: 0.15, webSearchRequests: 0 } },
  // Gemma (Google open) — preços via DeepInfra/AI Studio
  { pattern: /gemma.*27b/i,          label: 'gemma-27b',        cost: { inputTokens: 0.08, outputTokens: 0.16, promptCacheWriteTokens: 0.08, promptCacheReadTokens: 0.08, webSearchRequests: 0 } },
  { pattern: /gemma.*12b/i,          label: 'gemma-12b',        cost: { inputTokens: 0.04, outputTokens: 0.13, promptCacheWriteTokens: 0.04, promptCacheReadTokens: 0.04, webSearchRequests: 0 } },
  { pattern: /gemma/i,               label: 'gemma',            cost: { inputTokens: 0.04, outputTokens: 0.08, promptCacheWriteTokens: 0.04, promptCacheReadTokens: 0.04, webSearchRequests: 0 } },
  // Phi (Microsoft) — Azure direct pricing
  { pattern: /phi-?4-?mini/i,        label: 'phi-4-mini',       cost: { inputTokens: 0.075, outputTokens: 0.30, promptCacheWriteTokens: 0.075, promptCacheReadTokens: 0.075, webSearchRequests: 0 } },
  { pattern: /phi-?4/i,              label: 'phi-4',            cost: { inputTokens: 0.13, outputTokens: 0.50, promptCacheWriteTokens: 0.13, promptCacheReadTokens: 0.13, webSearchRequests: 0 } },
  { pattern: /\bphi\b/i,             label: 'phi',              cost: { inputTokens: 0.13, outputTokens: 0.50, promptCacheWriteTokens: 0.13, promptCacheReadTokens: 0.13, webSearchRequests: 0 } },
]

/** `now` is a parameter so the dated rows can be tested on both sides. */
export function lookupNonClaudeCost(
  model: string,
  now: number = Date.now(),
): ModelCosts | undefined {
  for (const entry of NON_CLAUDE_MODEL_COSTS) {
    if (entry.until !== undefined && now >= entry.until) continue
    if (entry.pattern.test(model)) return entry.cost
  }
  return undefined
}

/**
 * Get the cost tier for Opus 4.6/4.7 based on fast mode. Both versions share
 * the same pricing as of launch — adjust here if 4.7 prices change.
 */
export function getOpus46CostTier(fastMode: boolean): ModelCosts {
  if (isFastModeEnabled() && fastMode) {
    return COST_TIER_30_150
  }
  return COST_TIER_5_25
}

// @[MODEL LAUNCH]: Add a pricing entry for the new model below.
// Costs from https://platform.claude.com/docs/en/about-claude/pricing
// Web search cost: $10 per 1000 requests = $0.01 per request
export const MODEL_COSTS: Record<ModelShortName, ModelCosts> = {
  [firstPartyNameToCanonical(CLAUDE_3_5_HAIKU_CONFIG.firstParty)]:
    COST_HAIKU_35,
  [firstPartyNameToCanonical(CLAUDE_HAIKU_4_5_CONFIG.firstParty)]:
    COST_HAIKU_45,
  [firstPartyNameToCanonical(CLAUDE_HAIKU_5_5_CONFIG.firstParty)]:
    COST_HAIKU_55,
  [firstPartyNameToCanonical(CLAUDE_3_5_V2_SONNET_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_3_7_SONNET_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_5_CONFIG.firstParty)]:
    COST_TIER_3_15,
  [firstPartyNameToCanonical(CLAUDE_SONNET_4_6_CONFIG.firstParty)]:
    COST_TIER_3_15,
  // $2/$10 is Sonnet 5's STANDARD price, not an intro rate — the increase to
  // $3/$15 once scheduled for 2026-09-01 was cancelled, per the pricing docs.
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_CONFIG.firstParty)]:
    COST_TIER_2_10,
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_5_CONFIG.firstParty)]:
    COST_TIER_2_10_CACHE_READ_0_10,
  [firstPartyNameToCanonical(CLAUDE_SONNET_5_6_CONFIG.firstParty)]:
    COST_TIER_2_10_CACHE_READ_0_10,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_CONFIG.firstParty)]: COST_TIER_15_75,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_1_CONFIG.firstParty)]:
    COST_TIER_15_75,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_5_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_6_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_7_CONFIG.firstParty)]:
    COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_4_8_CONFIG.firstParty)]:
    COST_TIER_5_25,
  // Opus 5 pricing not yet published by Anthropic — provisional placeholder at
  // the Opus 4.8 tier ($5/$25, COST_TIER_5_25). Verify and update once official
  // Opus 5 pricing lands.
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_CONFIG.firstParty)]: COST_TIER_5_25,
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_5_CONFIG.firstParty)]: COST_TIER_4_20,
  // Opus 5.6 ships at Opus 5.5's published rates: $4/$20, cache write $5 (5m)
  // and $8 (1h), cache read $0.20 — the same irregular 0.05x multiplier.
  [firstPartyNameToCanonical(CLAUDE_OPUS_5_6_CONFIG.firstParty)]: COST_TIER_4_20,
  [firstPartyNameToCanonical(CLAUDE_FABLE_5_1_CONFIG.firstParty)]:
    COST_TIER_10_50,
  [firstPartyNameToCanonical(CLAUDE_FABLE_5_2_CONFIG.firstParty)]:
    COST_TIER_8_40_CACHE_READ_0_20,
  // Retired, and deliberately not derived from a config: Fable 5 is gone from
  // ALL_MODEL_CONFIGS, but an agent frontmatter pin still canonicalizes here.
  'claude-fable-5': COST_TIER_10_50_FABLE_5,
}

/**
 * Get the cost tier for Opus 5 based on fast mode. Reads the standard rate from
 * MODEL_COSTS (currently a provisional placeholder) so that publishing real
 * Opus 5 pricing there is enough — unlike getOpus46CostTier, which hardcodes the
 * 4.6/4.7/4.8 tier. Fast mode bills at the same premium rate as the 4.x tiers.
 */
export function getOpus5CostTier(fastMode: boolean): ModelCosts {
  if (isFastModeEnabled() && fastMode) {
    return COST_TIER_30_150
  }
  return (
    MODEL_COSTS[firstPartyNameToCanonical(CLAUDE_OPUS_5_CONFIG.firstParty)] ??
    COST_TIER_5_25
  )
}

/**
 * Opus 5.5 is the first Opus whose fast tier is NOT the flat $30/$150 the
 * 4.6–5 generations share, so this cannot reuse getOpus5CostTier. The standard
 * rate still comes from MODEL_COSTS so publishing a correction there is enough.
 */
export function getOpus55CostTier(fastMode: boolean): ModelCosts {
  if (isFastModeEnabled() && fastMode) {
    return COST_TIER_8_40
  }
  return (
    MODEL_COSTS[firstPartyNameToCanonical(CLAUDE_OPUS_5_5_CONFIG.firstParty)] ??
    COST_TIER_4_20
  )
}

/**
 * Opus 5.6's standard rate comes from MODEL_COSTS like 5.5's. Its FAST-mode
 * rate is unpublished: $8/$40 is carried over from Opus 5.5, itself taken from
 * that launch announcement rather than the pricing table. Correct both here
 * when Anthropic publishes a fast-mode rate for 5.6.
 */
export function getOpus56CostTier(fastMode: boolean): ModelCosts {
  if (isFastModeEnabled() && fastMode) {
    return COST_TIER_8_40
  }
  return (
    MODEL_COSTS[firstPartyNameToCanonical(CLAUDE_OPUS_5_6_CONFIG.firstParty)] ??
    COST_TIER_4_20
  )
}

/**
 * Calculates the USD cost based on token usage and model cost configuration
 */
function tokensToUSDCost(costs: ModelCosts, usage: Usage): number {
  const modelCosts = ratesForPrompt(costs, usage)
  const cacheWrite1hPrice =
    modelCosts.promptCacheWrite1hTokens ?? modelCosts.promptCacheWriteTokens

  // The per-TTL breakdown (`cache_creation`) bills what went to the 1h
  // ephemeral cache at the correct 2× rate; every other write bills at the
  // 1.25× 5m one. A provider that sends no split (OpenAI-compat relays,
  // vendors' /anthropic endpoints, replay paths) reports the total alone, and
  // streaming fills the split in with zeros, so the total decides.
  const split = usage.cache_creation
  const written1h = split?.ephemeral_1h_input_tokens ?? 0
  const written5m = Math.max(
    split?.ephemeral_5m_input_tokens ?? 0,
    (usage.cache_creation_input_tokens ?? 0) - written1h,
  )
  const cacheWriteCost =
    (written5m / 1_000_000) * modelCosts.promptCacheWriteTokens +
    (written1h / 1_000_000) * cacheWrite1hPrice

  return (
    (usage.input_tokens / 1_000_000) * modelCosts.inputTokens +
    (usage.output_tokens / 1_000_000) * modelCosts.outputTokens +
    ((usage.cache_read_input_tokens ?? 0) / 1_000_000) *
      modelCosts.promptCacheReadTokens +
    cacheWriteCost +
    (usage.server_tool_use?.web_search_requests ?? 0) *
      modelCosts.webSearchRequests
  )
}

// The prompt size is per request, so a long session of short requests stays
// on the base rates while one request over the threshold bills entirely at
// the long ones.
function ratesForPrompt(costs: ModelCosts, usage: Usage): ModelCosts {
  const long = costs.longPrompt
  if (!long) return costs
  const promptTokens =
    usage.input_tokens +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  if (promptTokens <= long.abovePromptTokens) return costs
  const { abovePromptTokens: _, ...rates } = long
  return { ...rates, webSearchRequests: costs.webSearchRequests }
}

export function getModelCosts(model: string, usage: Usage): ModelCosts {
  const shortName = getCanonicalName(model)

  // Check if this is an Opus 4.6 / 4.7 / 4.8 model with fast mode active.
  if (
    shortName === firstPartyNameToCanonical(CLAUDE_OPUS_4_6_CONFIG.firstParty) ||
    shortName === firstPartyNameToCanonical(CLAUDE_OPUS_4_7_CONFIG.firstParty) ||
    shortName === firstPartyNameToCanonical(CLAUDE_OPUS_4_8_CONFIG.firstParty)
  ) {
    const isFastMode = usage.speed === 'fast'
    return getOpus46CostTier(isFastMode)
  }

  // Opus 5 is fast-mode eligible too — without this branch a fast-mode session
  // would bill at the standard tier while the picker advertises the premium one.
  if (
    shortName === firstPartyNameToCanonical(CLAUDE_OPUS_5_5_CONFIG.firstParty)
  ) {
    return getOpus55CostTier(usage.speed === 'fast')
  }
  if (
    shortName === firstPartyNameToCanonical(CLAUDE_OPUS_5_CONFIG.firstParty)
  ) {
    return getOpus5CostTier(usage.speed === 'fast')
  }

  const costs = MODEL_COSTS[shortName]
  if (!costs) {
    // Try non-Claude family table before falling back to the unknown default.
    // Avoids reporting DeepSeek/Gemini/etc. at the Opus 4.5 default tier.
    const familyCost = lookupNonClaudeCost(model)
    if (familyCost) return familyCost
    trackUnknownModelCost(model, shortName)
    return (
      MODEL_COSTS[getCanonicalName(getDefaultMainLoopModelSetting())] ??
      DEFAULT_UNKNOWN_MODEL_COST
    )
  }
  return costs
}

function trackUnknownModelCost(model: string, shortName: ModelShortName): void {
  setHasUnknownModelCost()
}

// Calculate the cost of a query in US dollars.
// If the model's costs are not found, use the default model's costs.
export function calculateUSDCost(resolvedModel: string, usage: Usage): number {
  // A model served from the user's own machine or LAN (Ollama, llama.cpp,
  // vLLM) costs nothing, whatever its name matches in the price tables: a
  // local qwen was billed as $0.0059 a turn. A paid gateway on a private
  // address reads as free too — accepted.
  if (isLocalProviderUrl(tryGetActiveProvider()?.baseUrl)) return 0
  const modelCosts = getModelCosts(resolvedModel, usage)
  return tokensToUSDCost(modelCosts, usage)
}

/**
 * Calculate cost from raw token counts without requiring a full BetaUsage object.
 * Useful for side queries (e.g. classifier) that track token counts independently.
 */
export function calculateCostFromTokens(
  model: string,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheCreationInputTokens: number
  },
): number {
  const usage: Usage = {
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_input_tokens: tokens.cacheReadInputTokens,
    cache_creation_input_tokens: tokens.cacheCreationInputTokens,
  } as Usage
  return calculateUSDCost(model, usage)
}

function formatPrice(price: number): string {
  // Format price: integers without decimals, others with 2 decimal places
  // e.g., 3 -> "$3", 0.8 -> "$0.80", 22.5 -> "$22.50"
  if (Number.isInteger(price)) {
    return `$${price}`
  }
  return `$${price.toFixed(2)}`
}

/**
 * Format model costs as a pricing string for display
 * e.g., "$3/$15 per Mtok", or with a long-prompt tier
 * "$0.10/$0.50 per Mtok ($0.50/$2.50 for prompts over 100k)"
 */
export function formatModelPricing(costs: ModelCosts): string {
  const base = `${formatPrice(costs.inputTokens)}/${formatPrice(costs.outputTokens)} per Mtok`
  const long = costs.longPrompt
  if (!long) return base
  return `${base} (${formatPrice(long.inputTokens)}/${formatPrice(long.outputTokens)} for prompts over ${formatTokens(long.abovePromptTokens)})`
}

/**
 * Get formatted pricing string for a model
 * Accepts either a short name or full model name
 * Returns undefined if model is not found
 */
export function getModelPricingString(model: string): string | undefined {
  const shortName = getCanonicalName(model)
  const costs = MODEL_COSTS[shortName] ?? lookupNonClaudeCost(model)
  if (!costs) return undefined
  return formatModelPricing(costs)
}
