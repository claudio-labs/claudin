import type { ModelName } from 'src/providers/model/model.js'
import type { APIProvider } from 'src/providers/model/providers.js'
import { CODEX_DEFAULT_MODEL } from 'src/providers/model/codexModelCatalog.js'

export type ModelConfig = Record<APIProvider, ModelName>

// ---------------------------------------------------------------------------
// OpenAI-compatible model mappings
// Maps Claude model tiers to sensible defaults for popular providers.
// Override with OPENAI_MODEL, ANTHROPIC_MODEL, or settings.model
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Gemini model mappings
// Maps Claude model tiers to Google Gemini equivalents.
// Override with GEMINI_MODEL env var.
// ---------------------------------------------------------------------------

// Opus/Fable → the flagship, Sonnet → the stable Flash, Haiku → Flash-Lite.
// From ai.google.dev/gemini-api/docs/models (updated 2026-10-22), which lists
// 2.0 Flash/Flash-Lite, 3 Pro Preview and 3.1 Flash-Lite Preview as shut down.
// A Gemini profile normally names its own model; these back the tier aliases
// (`opus`, `sonnet`, `haiku`, a sub-agent's `model:`) and the fallbacks in
// model.ts.
export const GEMINI_FLAGSHIP_MODEL = 'gemini-4-argon'
export const GEMINI_FLASH_MODEL = 'gemini-3.8-flash'
export const GEMINI_FLASH_LITE_MODEL = 'gemini-3.1-flash-lite'

// @[MODEL LAUNCH]: Add a new CLAUDE_*_CONFIG constant here. Double check the correct model strings
// here since the pattern may change.

export const CLAUDE_3_7_SONNET_CONFIG = {
  firstParty: 'claude-3-7-sonnet-20250219',
  bedrock: 'us.anthropic.claude-3-7-sonnet-20250219-v1:0',
  vertex: 'claude-3-7-sonnet@20250219',
  foundry: 'claude-3-7-sonnet',
  openai: 'gpt-4o-mini',
  gemini: GEMINI_FLASH_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'mistral-medium-latest',
} as const satisfies ModelConfig

export const CLAUDE_3_5_V2_SONNET_CONFIG = {
  firstParty: 'claude-3-5-sonnet-20241022',
  bedrock: 'anthropic.claude-3-5-sonnet-20241022-v2:0',
  vertex: 'claude-3-5-sonnet-v2@20241022',
  foundry: 'claude-3-5-sonnet',
  openai: 'gpt-4o-mini',
  gemini: GEMINI_FLASH_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'mistral-medium-latest',
} as const satisfies ModelConfig

export const CLAUDE_3_5_HAIKU_CONFIG = {
  firstParty: 'claude-3-5-haiku-20241022',
  bedrock: 'us.anthropic.claude-3-5-haiku-20241022-v1:0',
  vertex: 'claude-3-5-haiku@20241022',
  foundry: 'claude-3-5-haiku',
  openai: 'gpt-4o-mini',
  gemini: GEMINI_FLASH_LITE_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'ministral-3b-latest',
} as const satisfies ModelConfig

export const CLAUDE_HAIKU_4_5_CONFIG = {
  firstParty: 'claude-haiku-4-5-20251001',
  bedrock: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  vertex: 'claude-haiku-4-5@20251001',
  foundry: 'claude-haiku-4-5',
  openai: 'gpt-4o-mini',
  gemini: GEMINI_FLASH_LITE_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'ministral-3b-latest',
} as const satisfies ModelConfig

// Claude Haiku 5.5 (2026-10-07) — the first-party default Haiku, replacing Haiku
// 4.5. Despite the family name it is a 5.5-generation model, shaped like Sonnet
// 5.5 and Opus 5.5 rather than like Haiku 4.5: native 1M context, 128K max
// output, adaptive thinking always on ({type:'disabled'} is a 400), effort
// ladder low→max with a medium default, June 2026 cutoff. The price is tiered on
// prompt size: $0.10/$0.50 up to 100K prompt tokens, $0.50/$2.50 above
// (COST_HAIKU_55). Claude Code 2.1.293's wire, captured in
// src/providers/model/__fixtures__/claude-code-wire/, is the reference.
//
// The trap runs the other way from Sonnet 5.5's: the id does not contain Haiku
// 4.5's, but every predicate that reads `haiku` as "small legacy model" matches
// it. 3P defaults stay on Haiku 4.5, as in Claude Code's per-provider map.
export const CLAUDE_HAIKU_5_5_CONFIG = {
  firstParty: 'claude-haiku-5-5',
  bedrock: 'anthropic.claude-haiku-5-5',
  vertex: 'claude-haiku-5-5',
  foundry: 'claude-haiku-5-5',
  openai: 'gpt-4o-mini',
  gemini: GEMINI_FLASH_LITE_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'ministral-3b-latest',
} as const satisfies ModelConfig

export const CLAUDE_SONNET_4_CONFIG = {
  firstParty: 'claude-sonnet-4-20250514',
  bedrock: 'us.anthropic.claude-sonnet-4-20250514-v1:0',
  vertex: 'claude-sonnet-4@20250514',
  foundry: 'claude-sonnet-4',
  openai: 'gpt-4o-mini',
  gemini: GEMINI_FLASH_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'mistral-medium-latest',
} as const satisfies ModelConfig

export const CLAUDE_SONNET_4_5_CONFIG = {
  firstParty: 'claude-sonnet-4-5-20250929',
  bedrock: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0',
  vertex: 'claude-sonnet-4-5@20250929',
  foundry: 'claude-sonnet-4-5',
  openai: 'gpt-4o',
  gemini: GEMINI_FLASH_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'mistral-medium-latest',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_CONFIG = {
  firstParty: 'claude-opus-4-20250514',
  bedrock: 'us.anthropic.claude-opus-4-20250514-v1:0',
  vertex: 'claude-opus-4@20250514',
  foundry: 'claude-opus-4',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_1_CONFIG = {
  firstParty: 'claude-opus-4-1-20250805',
  bedrock: 'us.anthropic.claude-opus-4-1-20250805-v1:0',
  vertex: 'claude-opus-4-1@20250805',
  foundry: 'claude-opus-4-1',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_5_CONFIG = {
  firstParty: 'claude-opus-4-5-20251101',
  bedrock: 'us.anthropic.claude-opus-4-5-20251101-v1:0',
  vertex: 'claude-opus-4-5@20251101',
  foundry: 'claude-opus-4-5',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_6_CONFIG = {
  firstParty: 'claude-opus-4-6',
  bedrock: 'us.anthropic.claude-opus-4-6-v1',
  vertex: 'claude-opus-4-6',
  foundry: 'claude-opus-4-6',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_7_CONFIG = {
  firstParty: 'claude-opus-4-7',
  bedrock: 'us.anthropic.claude-opus-4-7-v1',
  vertex: 'claude-opus-4-7',
  foundry: 'claude-opus-4-7',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

export const CLAUDE_OPUS_4_8_CONFIG = {
  firstParty: 'claude-opus-4-8',
  bedrock: 'anthropic.claude-opus-4-8',
  vertex: 'claude-opus-4-8',
  foundry: 'claude-opus-4-8',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

// Claude Opus 5 — new default Opus tier (2026-07-23). 1M context is the default
// AND the maximum (no 200k variant, no opt-in header), 128K max output, thinking
// on by default. Same request-shaping as Fable 5 / Sonnet 5: adaptive thinking
// always on (budget_tokens and {type:'disabled'} both 400), non-default sampling
// params (temperature/top_p/top_k) rejected. Effort ladder low→max (xhigh + max
// supported). Safety fallback is Opus 4.8. Bedrock uses the Messages-API
// endpoint id (no legacy ARN). Dateless ID is itself the pinned snapshot.
export const CLAUDE_OPUS_5_CONFIG = {
  firstParty: 'claude-opus-5',
  bedrock: 'anthropic.claude-opus-5',
  vertex: 'claude-opus-5',
  foundry: 'claude-opus-5',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

// Claude Opus 5.5 (2026-09-22) — the default Opus tier, replacing Opus 5.
// Carries Opus 5's request shape wholesale: 1M context as both the default and
// the maximum (no 200k variant, no opt-in header), adaptive thinking always on
// (budget_tokens and {type:'disabled'} both 400), non-default sampling params
// rejected, effort ladder low→max. Two things it does NOT share with Opus 5:
// max output is 128K rather than 64K by default, and the price drops to $4/$20
// with an irregular 0.05x cache-read multiplier (see COST_TIER_4_20 in
// src/providers/usage/modelCost.ts). Knowledge cutoff June 2026. Dateless ID is
// itself the pinned snapshot; Bedrock uses the Messages-API endpoint id.
//
// The ID CONTAINS 'claude-opus-5', so every `includes('opus-5')` predicate
// matches it for free — which is right for the capability gates and wrong for
// anything that RESOLVES a version. Those sites need a 5.5 branch placed
// BEFORE the Opus 5 one; firstPartyNameToCanonical documents the same trap for
// claude-fable-5-1.
export const CLAUDE_OPUS_5_5_CONFIG = {
  firstParty: 'claude-opus-5-5',
  bedrock: 'anthropic.claude-opus-5-5',
  vertex: 'claude-opus-5-5',
  foundry: 'claude-opus-5-5',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

// Claude Opus 5.6 (2026-12-21) — the default Opus tier, replacing Opus 5.5.
// Carries 5.5's request shape and price wholesale: 1M context as both the
// default and the maximum (no 200k variant, no opt-in header), 128K max output,
// adaptive thinking always on — extended/budget thinking is not accepted on any
// model after Opus/Sonnet 4.6 — non-default sampling params rejected (the API
// removed temperature/top_p/top_k in version 2026-10-21), effort ladder low→max
// with `medium` as the documented default, and $4/$20 with the irregular 0.05x
// cache read (COST_TIER_4_20). Knowledge cutoff October 2026. Dateless ID is
// itself the pinned snapshot; Bedrock uses the Messages-API endpoint id.
//
// Not captured from Claude Code: this launch was registered from
// platform.claude.com/docs/en/models/opus-5-6/overview rather than from a
// model-launch-capture run, so there is no fixture under
// __fixtures__/claude-code-wire/ for it and claudeCodeParity.test.ts does not
// cover it. Re-run scripts/bench/ab/model-launch-capture.ts when a Claude Code
// build that knows 5.6 is installed.
//
// The ID CONTAINS 'claude-opus-5' AND 'claude-opus-5-5' is NOT a prefix of it,
// so every `includes('opus-5')` capability gate matches it for free while each
// site that RESOLVES a version needs a 5.6 branch placed BEFORE the 5.5 one.
export const CLAUDE_OPUS_5_6_CONFIG = {
  firstParty: 'claude-opus-5-6',
  bedrock: 'anthropic.claude-opus-5-6',
  vertex: 'claude-opus-5-6',
  foundry: 'claude-opus-5-6',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

// Claude Fable 5.1 (2026-09-01) — frontier tier above Opus, replacing Fable 5.
// 1M context by default, 128K max output, new tokenizer (~30% more tokens than
// Opus-tier), thinking always on (adaptive only — budget_tokens and explicit
// disabled both 400), default effort 'high'. Forced tool use is rejected, which
// is why the auto-mode classifier routes Fable-class models through the XML
// path. NOT eligible for the output-300k batch beta. Dateless ID is itself the
// pinned snapshot; Bedrock uses the Messages-API endpoint id (no legacy ARN).
//
// Pricing carries the one irregularity in the whole table: cache reads are
// 0.025x the base input price ($0.25/MTok), not the standard 0.1x every other
// model uses. See COST_TIER_10_50 in src/providers/usage/modelCost.ts.
export const CLAUDE_FABLE_5_1_CONFIG = {
  firstParty: 'claude-fable-5-1',
  bedrock: 'anthropic.claude-fable-5-1',
  vertex: 'claude-fable-5-1',
  foundry: 'claude-fable-5-1',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

// Claude Fable 5.2 (2026-11-09) — the latest Fable, with 5.1 kept as the
// previous generation. Fable 5.1's request shape (1M native, adaptive thinking
// only, sampling params rejected, effort low→max) with three differences from
// Claude Code 2.1.322's catalog and wire: max output is 128K by default, the
// default effort is medium, and it costs $8/$40 (COST_TIER_8_40_CACHE_READ_0_20).
// It enforces preserved thinking like 5.1 (modelSupportsThinkingBlockBinding).
// src/providers/model/__fixtures__/claude-code-wire/2.1.322/ is the reference.
//
// The ID CONTAINS 'claude-fable-5', so every site that RESOLVES a version needs
// a 5.2 branch placed before the 5.1 and Fable 5 ones.
export const CLAUDE_FABLE_5_2_CONFIG = {
  firstParty: 'claude-fable-5-2',
  bedrock: 'anthropic.claude-fable-5-2',
  vertex: 'claude-fable-5-2',
  foundry: 'claude-fable-5-2',
  openai: 'gpt-4o',
  gemini: GEMINI_FLAGSHIP_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'devstral-latest',
} as const satisfies ModelConfig

export const CLAUDE_SONNET_4_6_CONFIG = {
  firstParty: 'claude-sonnet-4-6',
  bedrock: 'us.anthropic.claude-sonnet-4-6',
  vertex: 'claude-sonnet-4-6',
  foundry: 'claude-sonnet-4-6',
  openai: 'gpt-4o',
  gemini: GEMINI_FLASH_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'mistral-medium-latest',
} as const satisfies ModelConfig

// Claude Sonnet 5 — new default Sonnet tier. 1M context is the default AND the
// maximum (no 200k variant, no opt-in header), new tokenizer (~30% more tokens
// than Sonnet 4.6). Adaptive thinking always on; budget-mode thinking and
// non-default sampling params (temperature/top_p/top_k) both 400. Dateless ID is
// itself the pinned snapshot. Bedrock uses the Messages-API endpoint id (no
// legacy `us.…-v1:0` ARN).
export const CLAUDE_SONNET_5_CONFIG = {
  firstParty: 'claude-sonnet-5',
  bedrock: 'anthropic.claude-sonnet-5',
  vertex: 'claude-sonnet-5',
  foundry: 'claude-sonnet-5',
  openai: 'gpt-4o',
  gemini: GEMINI_FLASH_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'mistral-medium-latest',
} as const satisfies ModelConfig

// Claude Sonnet 5.5 (2026-09-28) — the default Sonnet tier, replacing Sonnet 5.
// Carries Sonnet 5's request shape and price: 1M context as both the default
// and the maximum, same tokenizer, adaptive thinking always on, sampling params
// rejected, effort ladder low→max, $2/$10. What it does NOT share: a cache read
// costs half as much (COST_TIER_2_10_CACHE_READ_0_10), max output is 128K by
// default rather than 64K, the knowledge cutoff is June 2026, and it enforces
// preserved thinking (see
// modelSupportsThinkingBlockBinding in src/providers/transport/betas.ts). Claude
// Code 2.1.284's wire, captured in
// src/providers/model/__fixtures__/claude-code-wire/, is the reference.
//
// The ID CONTAINS 'claude-sonnet-5', the same containment trap as Opus 5.5:
// capability predicates match it for free, and every site that RESOLVES a
// version needs a 5.5 branch placed before the Sonnet 5 one.
export const CLAUDE_SONNET_5_5_CONFIG = {
  firstParty: 'claude-sonnet-5-5',
  bedrock: 'anthropic.claude-sonnet-5-5',
  vertex: 'claude-sonnet-5-5',
  foundry: 'claude-sonnet-5-5',
  openai: 'gpt-4o',
  gemini: GEMINI_FLASH_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'mistral-medium-latest',
} as const satisfies ModelConfig

// Claude Sonnet 5.6 (2026-12-21) — the default Sonnet tier, replacing Sonnet
// 5.5, and launched the same day as Opus 5.6. Same request shape and the same
// price (COST_TIER_2_10_CACHE_READ_0_10): 1M context as default and maximum,
// 128K max output, adaptive thinking always on, sampling params rejected,
// effort ladder low→max with a `medium` default. Like Opus 5.6 it was
// registered from the public docs rather than a Claude Code capture — no wire
// fixture.
//
// Same containment trap: the ID contains 'claude-sonnet-5', so capability gates
// match it for free and every version-resolving site needs a 5.6 branch first.
export const CLAUDE_SONNET_5_6_CONFIG = {
  firstParty: 'claude-sonnet-5-6',
  bedrock: 'anthropic.claude-sonnet-5-6',
  vertex: 'claude-sonnet-5-6',
  foundry: 'claude-sonnet-5-6',
  openai: 'gpt-4o',
  gemini: GEMINI_FLASH_MODEL,
  github: 'github:copilot',
  codex: CODEX_DEFAULT_MODEL,
  'nvidia-nim': 'nvidia/llama-3.1-nemotron-70b-instruct',
  minimax: 'MiniMax-M2.5',
  mistral: 'mistral-medium-latest',
} as const satisfies ModelConfig

// @[MODEL LAUNCH]: Register the new config here.
export const ALL_MODEL_CONFIGS = {
  haiku35: CLAUDE_3_5_HAIKU_CONFIG,
  haiku45: CLAUDE_HAIKU_4_5_CONFIG,
  haiku55: CLAUDE_HAIKU_5_5_CONFIG,
  sonnet35: CLAUDE_3_5_V2_SONNET_CONFIG,
  sonnet37: CLAUDE_3_7_SONNET_CONFIG,
  sonnet40: CLAUDE_SONNET_4_CONFIG,
  sonnet45: CLAUDE_SONNET_4_5_CONFIG,
  sonnet46: CLAUDE_SONNET_4_6_CONFIG,
  sonnet5: CLAUDE_SONNET_5_CONFIG,
  sonnet55: CLAUDE_SONNET_5_5_CONFIG,
  sonnet56: CLAUDE_SONNET_5_6_CONFIG,
  opus40: CLAUDE_OPUS_4_CONFIG,
  opus41: CLAUDE_OPUS_4_1_CONFIG,
  opus45: CLAUDE_OPUS_4_5_CONFIG,
  opus46: CLAUDE_OPUS_4_6_CONFIG,
  opus47: CLAUDE_OPUS_4_7_CONFIG,
  opus48: CLAUDE_OPUS_4_8_CONFIG,
  opus5: CLAUDE_OPUS_5_CONFIG,
  opus55: CLAUDE_OPUS_5_5_CONFIG,
  opus56: CLAUDE_OPUS_5_6_CONFIG,
  fable51: CLAUDE_FABLE_5_1_CONFIG,
  fable52: CLAUDE_FABLE_5_2_CONFIG,
} as const satisfies Record<string, ModelConfig>

export type ModelKey = keyof typeof ALL_MODEL_CONFIGS

/** Union of all canonical first-party model IDs, e.g. 'claude-opus-4-6' | 'claude-sonnet-4-5-20250929' | … */
export type CanonicalModelId =
  (typeof ALL_MODEL_CONFIGS)[ModelKey]['firstParty']


/** Map canonical ID → internal short key. Used to apply settings-based modelOverrides. */
export const CANONICAL_ID_TO_KEY: Record<CanonicalModelId, ModelKey> =
  Object.fromEntries(
    (Object.entries(ALL_MODEL_CONFIGS) as [ModelKey, ModelConfig][]).map(
      ([key, cfg]) => [cfg.firstParty, key],
    ),
  ) as Record<CanonicalModelId, ModelKey>
