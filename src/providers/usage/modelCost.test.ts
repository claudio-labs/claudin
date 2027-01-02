import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { describe, expect, it } from 'bun:test'

import { updateUsage } from 'src/providers/shims/claude/streamUsage.js'
import { EMPTY_USAGE } from 'src/providers/usage/emptyUsage.js'
import {
  COST_TIER_3_15,
  COST_TIER_5_25,
  calculateUSDCost,
  getModelCosts,
  getModelPricingString,
  lookupNonClaudeCost,
} from 'src/providers/usage/modelCost.js'

const usageOneM: Usage = {
  input_tokens: 1_000_000,
  output_tokens: 0,
} as Usage

describe('getModelCosts — non-Claude families', () => {
  // platform.claude.com/docs/en/about-claude/pricing: 0.05x the input for Sonnet 5.5 (since 2026-10-07) and 5.6, as
  // for Opus 5.5 and 5.6. Sonnet 5 keeps the standard 0.1x.
  it.each([
    ['claude-sonnet-5-5', 0.1],
    ['claude-sonnet-5-6', 0.1],
    ['claude-sonnet-5', 0.2],
    ['claude-opus-5-6', 0.2],
  ] as const)('%s reads its cache at $%d per Mtok', (model, read) => {
    expect(getModelCosts(model, usageOneM).promptCacheReadTokens).toBe(read)
  })

  it('returns DeepSeek pricing instead of Opus default', () => {
    const cost = getModelCosts('deepseek-chat', usageOneM)
    expect(cost.inputTokens).toBe(0.14)
    expect(cost.outputTokens).toBe(0.28)
    // Cache hit ratio matters: shims populate cache_read_input_tokens.
    expect(cost.promptCacheReadTokens).toBe(0.0028)
  })

  it('returns DeepSeek pricing for reasoner variant', () => {
    expect(getModelCosts('deepseek-reasoner', usageOneM).inputTokens).toBe(0.14)
  })

  it('returns Gemini Flash 2.5 pricing', () => {
    const cost = getModelCosts('gemini-2.5-flash', usageOneM)
    expect(cost.inputTokens).toBe(0.30)
    expect(cost.outputTokens).toBe(2.50)
  })

  it('returns Gemini Pro 2.5 pricing', () => {
    expect(getModelCosts('gemini-2.5-pro', usageOneM).inputTokens).toBe(1.25)
  })

  it('returns Gemini 2.0 Flash pricing', () => {
    expect(getModelCosts('gemini-2.0-flash', usageOneM).inputTokens).toBe(0.10)
  })

  // ai.google.dev/gemini-api/docs/pricing, Standard, prompts ≤200k (2026-10-28).
  // The 3.x ids fell through to the 2.0 Flash row and the generic Pro row.
  // Read at that date: some rows change price on a date of their own.
  const PRICED_ON = Date.UTC(2026, 9, 28)
  it.each([
    ['gemini-3-flash-preview', 0.50, 3.00, 0.05],
    ['gemini-3.1-pro-preview', 2.00, 12.00, 0.20],
    ['gemini-3.1-flash-lite', 0.25, 1.50, 0.025],
    ['gemini-3.5-flash-lite', 0.30, 2.50, 0.03],
    ['gemini-3.6-flash', 0.75, 3.75, 0.075],
    ['gemini-3.8-flash', 0.75, 3.75, 0.075],
    ['gemini-2.5-flash-lite', 0.10, 0.40, 0.01],
    ['gemini-4-argon', 2.00, 10.00, 0.10],
  ])('returns %s list pricing', (model, input, output, cacheRead) => {
    const cost = lookupNonClaudeCost(model, PRICED_ON)!
    expect(cost.inputTokens).toBe(input)
    expect(cost.outputTokens).toBe(output)
    expect(cost.promptCacheReadTokens).toBe(cacheRead)
  })

  it('gemini-4-argon doubles on 2026-12-01, 3.6/3.8 Flash on 2027-01-01', () => {
    const lastArgonDay = lookupNonClaudeCost('gemini-4-argon', Date.UTC(2026, 10, 30, 23, 59))!
    const argon = lookupNonClaudeCost('gemini-4-argon', Date.UTC(2026, 11, 1))!
    expect([lastArgonDay.inputTokens, argon.inputTokens, argon.outputTokens, argon.promptCacheReadTokens]).toEqual([
      2, 4, 20, 0.20,
    ])
    const flash = lookupNonClaudeCost('gemini-3.8-flash', Date.UTC(2027, 0, 1))!
    expect([flash.inputTokens, flash.outputTokens, flash.promptCacheReadTokens]).toEqual([1.50, 7.50, 0.15])
  })

  it('the Pro models bill a request over 200k prompt tokens at the long tier', () => {
    const longPrompt = { input_tokens: 300_000, output_tokens: 0 } as Usage
    const shortPrompt = { input_tokens: 100_000, output_tokens: 0 } as Usage
    expect(calculateUSDCost('gemini-3.1-pro-preview', longPrompt)).toBeCloseTo(0.3 * 4, 6)
    expect(calculateUSDCost('gemini-3.1-pro-preview', shortPrompt)).toBeCloseTo(0.1 * 2, 6)
    expect(calculateUSDCost('gemini-2.5-pro', longPrompt)).toBeCloseTo(0.3 * 2.5, 6)
  })

  it('getModelCosts reads the row in force today', () => {
    expect(getModelCosts('gemini-4-argon', usageOneM)).toBe(lookupNonClaudeCost('gemini-4-argon')!)
  })

  it('prices a vendor-prefixed Gemini 3 id the same', () => {
    expect(getModelCosts('google/gemini-3-flash-preview', usageOneM).inputTokens).toBe(0.50)
  })

  // The gpt-6.x family had NO row: `/gpt-5/i` does not match a 6, so every
  // Codex session reported an unknown cost. Prices from
  // developers.openai.com/api/docs/pricing.
  it.each([
    ['gpt-6.3-astra', 8, 40, 0.40],
    ['gpt-6.2-cyber', 40, 200, 2],
    ['gpt-6.2-astra', 8, 40, 0.40],
    ['gpt-6.2-sol', 2, 10, 0.10],
    ['gpt-6.1-terra', 1, 5, 0.05],
    ['gpt-6.1-sol', 2, 10, 0.10],
    ['gpt-6-astra', 10, 50, 0.50],
    ['gpt-6-rosalind', 10, 50, 0.50],
    ['gpt-6-luna', 0.10, 0.50, 0.005],
  ])('returns %s pricing', (model, input, output, cacheRead) => {
    const cost = getModelCosts(model, usageOneM)
    expect([cost.inputTokens, cost.outputTokens, cost.promptCacheReadTokens]).toEqual([
      input,
      output,
      cacheRead,
    ])
  })

  // A gpt-6-astra id must not take the 6.3/6.2 row by substring, and the
  // `-law` variants bill as their base model.
  it('keeps the gpt-6 generations apart and prices the -law variants with them', () => {
    expect(getModelCosts('gpt-6.3-astra-law', usageOneM).inputTokens).toBe(8)
    expect(getModelCosts('gpt-6-astra-law', usageOneM).inputTokens).toBe(10)
  })

  it('Astra and Sol switch tiers above a 272k prompt', () => {
    const longPrompt = { input_tokens: 300_000, output_tokens: 0 } as Usage
    const shortPrompt = { input_tokens: 100_000, output_tokens: 0 } as Usage
    expect(calculateUSDCost('gpt-6.3-astra', longPrompt)).toBeCloseTo(0.3 * 16, 6)
    expect(calculateUSDCost('gpt-6.3-astra', shortPrompt)).toBeCloseTo(0.1 * 8, 6)
    expect(calculateUSDCost('gpt-6.2-sol', longPrompt)).toBeCloseTo(0.3 * 4, 6)
  })

  // Each of these used to fall through to a generic row: Carbon/Neon/Helium to
  // `gemini` (Flash prices), Grok 4.5-4.7 to Grok 4's $3/$15, GLM 5.4 to the
  // $0.50 generic, K3 to K2's $0.60, and Mistral 5 to nothing at all.
  it.each([
    ['gemini-4-carbon', 4, 20, 0.40],
    ['gemini-4-neon', 3, 15, 0.30],
    ['gemini-helium', 1.50, 7.50, 0.15],
    ['grok-4.7', 2, 6, 0.50],
    ['grok-4.5', 2, 6, 0.50],
    ['glm-5.4', 1.40, 4.40, 0.26],
    ['glm-5.3-flash', 0.15, 0.50, 0.03],
    ['kimi-k3', 3, 15, 0.30],
    ['k3', 3, 15, 0.30],
    ['mistral-5-nano', 0.105, 0.30, 0.0125],
    ['mistral-5-flash', 0.21, 0.60, 0.025],
  ])('returns %s pricing instead of a generic fallback', (model, input, output, cacheRead) => {
    const cost = getModelCosts(model, usageOneM)
    expect([cost.inputTokens, cost.outputTokens, cost.promptCacheReadTokens]).toEqual([
      input,
      output,
      cacheRead,
    ])
  })

  it('Grok 4.7 doubles above a 200k prompt, and Grok 4 keeps its own price', () => {
    const longPrompt = { input_tokens: 300_000, output_tokens: 0 } as Usage
    expect(calculateUSDCost('grok-4.7', longPrompt)).toBeCloseTo(0.3 * 4, 6)
    expect(getModelCosts('x-ai/grok-4', usageOneM).inputTokens).toBe(3)
    // The fast variants are matched before the 4.5-4.7 row.
    expect(getModelCosts('grok-4-fast-reasoning', usageOneM).inputTokens).toBe(0.20)
  })

  it('returns GPT-5 pricing with 90% cache discount', () => {
    const cost = getModelCosts('gpt-5', usageOneM)
    expect(cost.inputTokens).toBe(1.25)
    expect(cost.outputTokens).toBe(10)
    expect(cost.promptCacheReadTokens).toBe(0.125)
  })

  it('returns GPT-5 mini pricing', () => {
    expect(getModelCosts('gpt-5-mini', usageOneM).inputTokens).toBe(0.25)
  })

  it('returns GPT-4o pricing with 50% cache discount', () => {
    const cost = getModelCosts('gpt-4o-2024-08-06', usageOneM)
    expect(cost.inputTokens).toBe(2.50)
    expect(cost.promptCacheReadTokens).toBe(1.25)
  })

  it('returns GPT-4o mini pricing', () => {
    expect(getModelCosts('gpt-4o-mini', usageOneM).inputTokens).toBe(0.15)
  })

  it('returns o3 pricing', () => {
    expect(getModelCosts('o3-2025-04-16', usageOneM).inputTokens).toBe(15)
  })

  it('returns Mistral Large 3 pricing', () => {
    expect(getModelCosts('mistral-large-3-2512', usageOneM).inputTokens).toBe(0.50)
  })

  it('returns Llama 3.3 70B pricing', () => {
    expect(getModelCosts('llama-3.3-70b-instruct', usageOneM).inputTokens).toBe(0.59)
  })

  it('returns Qwen pricing', () => {
    expect(getModelCosts('qwen-2.5-coder-32b', usageOneM).inputTokens).toBe(0.50)
  })

  it('returns kimi-for-coding pricing (Moonshot Anthropic-compat)', () => {
    expect(getModelCosts('kimi-for-coding', usageOneM).inputTokens).toBe(1)
  })

  it('returns Kimi K2 generic pricing', () => {
    expect(getModelCosts('kimi-k2.5', usageOneM).inputTokens).toBe(0.60)
  })

  it('returns Moonshot pricing', () => {
    expect(getModelCosts('moonshot-v1-8k', usageOneM).inputTokens).toBe(0.60)
  })

  it('returns Devstral pricing (Mistral coding model)', () => {
    expect(getModelCosts('devstral-latest', usageOneM).inputTokens).toBe(0.10)
  })

  it('returns Grok 4 pricing', () => {
    expect(getModelCosts('x-ai/grok-4', usageOneM).inputTokens).toBe(3)
  })

  it('returns Grok 4 Fast pricing (cheaper variant)', () => {
    expect(getModelCosts('grok-4-fast-reasoning', usageOneM).inputTokens).toBe(0.20)
  })

  it('returns Cohere Command R+ pricing', () => {
    expect(getModelCosts('cohere/command-r-plus', usageOneM).inputTokens).toBe(2.50)
  })

  it('returns Cohere Command R7B pricing (cheap variant)', () => {
    expect(getModelCosts('command-r7b', usageOneM).inputTokens).toBe(0.0375)
  })

  it('returns Gemma 3 27B pricing', () => {
    expect(getModelCosts('google/gemma-3-27b-it', usageOneM).inputTokens).toBe(0.08)
  })

  it('returns Phi-4 pricing', () => {
    expect(getModelCosts('microsoft/phi-4', usageOneM).inputTokens).toBe(0.13)
  })

  it('falls back to default tier for genuinely unknown model', () => {
    const cost = getModelCosts('totally-novel-model-xyz', usageOneM)
    // Falls through to default-main-loop / DEFAULT_UNKNOWN; will be Claude-tier.
    expect(cost).toBeDefined()
    expect(cost.inputTokens).toBeGreaterThan(0)
  })

  it('Claude pricing still wins (priority over family lookup)', () => {
    const cost = getModelCosts('claude-sonnet-4-5-20250514', usageOneM)
    // Sonnet 4.5 → COST_TIER_3_15
    expect(cost).toBe(COST_TIER_3_15)
  })

  it('claude-* never accidentally matches a non-Claude pattern', () => {
    // Defensive regression: confirm none of the regex patterns
    // (\bo1\b, \bo3\b, gpt-, gemini, etc.) accidentally fire on Claude names.
    // Stringified to read as docs if this ever fails.
    const claudeNames = [
      'claude-opus-4-7-20260115',
      'claude-sonnet-4-6-20251210',
      'claude-haiku-4-5-20251001',
      'claude-3-5-sonnet-20240620',
    ]
    for (const name of claudeNames) {
      const cost = getModelCosts(name, usageOneM)
      // Must be a known Claude tier — i.e. shortName resolved correctly.
      // None of these should fall through to family-table-only matches.
      expect(cost).toBeDefined()
      expect(cost.inputTokens).toBeGreaterThan(0)
      // Sanity: input rate must be one of the published Claude tiers.
      expect([0.8, 1, 3, 5, 15]).toContain(cost.inputTokens)
    }
  })

  it('gpt-5-codex falls through to gpt-5 pricing (same rate, documented)', () => {
    // OpenAI publishes gpt-5-codex at $1.25/$10 input/output — identical
    // to gpt-5. The generic /gpt-5/i pattern handles both. If OpenAI ever
    // diverges the rate, add a dedicated `gpt-5-codex` row above the generic.
    const cost = getModelCosts('gpt-5-codex', usageOneM)
    expect(cost.inputTokens).toBe(1.25)
    expect(cost.outputTokens).toBe(10)
  })
})

describe('calculateUSDCost — non-Claude end-to-end', () => {
  it('charges DeepSeek correctly (1M input ≈ $0.14)', () => {
    const cost = calculateUSDCost('deepseek-chat', usageOneM)
    expect(cost).toBeCloseTo(0.14, 5)
  })

  it('charges Gemini Flash correctly', () => {
    const cost = calculateUSDCost('gemini-2.5-flash', usageOneM)
    expect(cost).toBeCloseTo(0.30, 5)
  })

  it('previously-broken DeepSeek now reports correctly (was $5/Mtok)', () => {
    const cost = calculateUSDCost('deepseek-chat', usageOneM)
    // Pre-fix this returned 5 (DEFAULT_UNKNOWN_MODEL_COST = COST_TIER_5_25).
    expect(cost).toBeLessThan(1)
    expect(cost).not.toBe(COST_TIER_5_25.inputTokens)
  })
})

describe('calculateUSDCost — TTL cache breakdown (1h vs 5m)', () => {
  // Sonnet 4.5 → COST_TIER_3_15: 5m write = $3.75/Mtok, 1h write = $6/Mtok
  const sonnet = 'claude-sonnet-4-5-20250514'

  it('bills 1h-only cache_creation at the 2× rate', () => {
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation: {
        ephemeral_1h_input_tokens: 1_000_000,
        ephemeral_5m_input_tokens: 0,
      },
    } as unknown as Usage
    const cost = calculateUSDCost(sonnet, usage)
    expect(cost).toBeCloseTo(6, 5)
  })

  it('bills 5m-only cache_creation at the 1.25× rate (regression)', () => {
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation: {
        ephemeral_1h_input_tokens: 0,
        ephemeral_5m_input_tokens: 1_000_000,
      },
    } as unknown as Usage
    const cost = calculateUSDCost(sonnet, usage)
    expect(cost).toBeCloseTo(3.75, 5)
  })

  it('bills mixed 1h+5m at the sum of both buckets', () => {
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation: {
        ephemeral_1h_input_tokens: 500_000,
        ephemeral_5m_input_tokens: 500_000,
      },
    } as unknown as Usage
    const cost = calculateUSDCost(sonnet, usage)
    // 0.5 * 6 + 0.5 * 3.75 = 3 + 1.875 = 4.875
    expect(cost).toBeCloseTo(4.875, 5)
  })

  it('falls back to scalar cache_creation_input_tokens at 5m rate when split absent', () => {
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 1_000_000,
    } as unknown as Usage
    const cost = calculateUSDCost(sonnet, usage)
    // Pre-fix behavior preserved for shims/replay paths without TTL split.
    expect(cost).toBeCloseTo(3.75, 5)
  })

  // An OpenAI-compat relay, or a vendor's /anthropic endpoint, may report the
  // tokens written and no split; updateUsage hands a zeroed one over then.
  it('bills a streamed reply that reports its writes without a split at the 5m rate', () => {
    const streamed = updateUsage(EMPTY_USAGE, {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 1_000_000,
      cache_read_input_tokens: 0,
    } as Usage)
    expect(streamed.cache_creation).toEqual({ ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 })
    expect(calculateUSDCost(sonnet, streamed as unknown as Usage)).toBeCloseTo(3.75, 5)
  })

  it('bills writes that come with both the split and their total once', () => {
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 1_000_000,
      cache_creation: {
        ephemeral_1h_input_tokens: 600_000,
        ephemeral_5m_input_tokens: 400_000,
      },
    } as unknown as Usage
    // 0.6 * 6 + 0.4 * 3.75 = 3.6 + 1.5 = 5.1
    expect(calculateUSDCost(sonnet, usage)).toBeCloseTo(5.1, 5)
  })

  it('non-Anthropic models bill 1h bucket at the 5m fallback price (no 1h product)', () => {
    // DeepSeek has no 1h ephemeral concept; the bucket still bills at the
    // model's only cache-write rate (here equal to input: $0.14/Mtok).
    const usage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation: {
        ephemeral_1h_input_tokens: 1_000_000,
        ephemeral_5m_input_tokens: 0,
      },
    } as unknown as Usage
    const cost = calculateUSDCost('deepseek-chat', usage)
    expect(cost).toBeCloseTo(0.14, 5)
  })
})

describe('getModelPricingString — non-Claude', () => {
  it('formats DeepSeek pricing', () => {
    expect(getModelPricingString('deepseek-chat')).toBe('$0.14/$0.28 per Mtok')
  })

  it('formats Gemini Flash pricing', () => {
    expect(getModelPricingString('gemini-2.5-flash')).toBe('$0.30/$2.50 per Mtok')
  })

  it('returns undefined for genuinely unknown model', () => {
    expect(getModelPricingString('completely-made-up-name')).toBeUndefined()
  })
})
