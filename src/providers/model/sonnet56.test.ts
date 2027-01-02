import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { resetModelStringsForTestingOnly } from 'src/platform/bootstrap/state.js'

// Provider isolation — see sonnet5.test.ts for the rationale and fable52.test.ts
// for the mutable pin the 3P fallback tests need.
const realProviders = { ...(await import('src/providers/model/providers.js')) }
let provider = 'firstParty'
const pinProvider = () => {
  mock.module('./providers.js', () => ({
    ...realProviders,
    getAPIProvider: () => provider,
  }))
  resetModelStringsForTestingOnly()
}
pinProvider()

beforeEach(() => {
  provider = 'firstParty'
  pinProvider()
})

afterEach(() => {
  provider = 'firstParty'
  resetModelStringsForTestingOnly()
})

afterAll(() => {
  mock.module('./providers.js', () => realProviders)
  resetModelStringsForTestingOnly()
})

import {
  firstPartyNameToCanonical,
  getMarketingNameForModel,
  getPublicModelDisplayName,
  isNative1mModel,
  modelRejectsSamplingParams,
  parseUserSpecifiedModel,
} from 'src/providers/model/model.js'
import {
  getModelMaxOutputTokens,
  modelSupports1M,
} from 'src/agent/context/context.js'
import {
  modelRequiresAdaptiveThinking,
  modelSupportsAdaptiveThinking,
} from 'src/agent/context/thinking.js'
import {
  getAvailableEffortLevels,
  getDefaultEffortForModel,
} from 'src/providers/effort/effort.js'
import { COST_TIER_2_10_CACHE_READ_0_10, MODEL_COSTS } from 'src/providers/usage/modelCost.js'
import {
  CLAUDE_SONNET_4_5_CONFIG,
  CLAUDE_SONNET_5_6_CONFIG,
} from 'src/providers/model/configs.js'
import { get3PFallbackSuggestion } from 'src/providers/model/validateModel.js'
import { get3PModelFallbackSuggestion } from 'src/providers/transport/errors.js'
import { modelSupportsThinkingBlockBinding } from 'src/providers/transport/betas.js'
import { getKnowledgeCutoff } from 'src/agent/prompts/prompts.js'
import { sanitizeModelName } from 'src/vcs/git/commitAttribution.js'

// Claude Sonnet 5.6 (2026-12-21) is the default Sonnet tier, launched beside
// Opus 5.6 and carrying Sonnet 5.5's request shape and $2/$10 price. Its id
// contains 'claude-sonnet-5', so the capability gates match it for free; what
// this file pins is every site that RESOLVES a version, plus that Sonnet 5.5
// keeps its own answers now that a newer id sits next to it. Registered from
// the public docs — there is no Claude Code wire fixture for it.

test('canonicalizes to claude-sonnet-5-6, not to claude-sonnet-5', () => {
  expect(firstPartyNameToCanonical('claude-sonnet-5-6')).toBe('claude-sonnet-5-6')
  expect(firstPartyNameToCanonical('anthropic.claude-sonnet-5-6')).toBe(
    'claude-sonnet-5-6',
  )
  // Dotted, as GitHub Copilot and OpenRouter write it.
  expect(firstPartyNameToCanonical('anthropic/claude-sonnet-5.6')).toBe(
    'claude-sonnet-5-6',
  )
  expect(firstPartyNameToCanonical('claude-sonnet-5.6')).toBe('claude-sonnet-5-6')
  expect(firstPartyNameToCanonical('claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
  expect(firstPartyNameToCanonical('claude-sonnet-5')).toBe('claude-sonnet-5')
})

test('config uses the dateless pinned-snapshot IDs', () => {
  expect(CLAUDE_SONNET_5_6_CONFIG.firstParty).toBe('claude-sonnet-5-6')
  expect(CLAUDE_SONNET_5_6_CONFIG.bedrock).toBe('anthropic.claude-sonnet-5-6')
  expect(CLAUDE_SONNET_5_6_CONFIG.vertex).toBe('claude-sonnet-5-6')
  expect(CLAUDE_SONNET_5_6_CONFIG.foundry).toBe('claude-sonnet-5-6')
})

test('keeps the Sonnet 5 request shape: 1M native, adaptive only, no sampling params', () => {
  expect(modelSupports1M('claude-sonnet-5-6')).toBe(true)
  expect(isNative1mModel('claude-sonnet-5-6')).toBe(true)
  expect(modelRequiresAdaptiveThinking('claude-sonnet-5-6')).toBe(true)
  expect(modelSupportsAdaptiveThinking('claude-sonnet-5-6')).toBe(true)
  expect(modelRejectsSamplingParams('claude-sonnet-5-6')).toBe(true)
  expect(getAvailableEffortLevels('claude-sonnet-5-6')).toEqual([
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ])
})

// Reached through the named non-flagship list, whose includes('sonnet-5')
// already covers 5.6 — pinned so a narrowing of that list is visible.
test('defaults to medium effort on first party', () => {
  expect(getDefaultEffortForModel('claude-sonnet-5-6')).toBe('medium')
})

// The sonnet-5 branch would cap the DEFAULT at 64k.
test('gets the full 128k max-output default', () => {
  expect(getModelMaxOutputTokens('claude-sonnet-5-6')).toEqual({
    default: 128_000,
    upperLimit: 128_000,
  })
})

test('bills at the $2/$10 tier, like Sonnet 5.5', () => {
  const canonical = firstPartyNameToCanonical(CLAUDE_SONNET_5_6_CONFIG.firstParty)
  expect(MODEL_COSTS[canonical]).toBe(COST_TIER_2_10_CACHE_READ_0_10)
  expect(MODEL_COSTS['claude-sonnet-5-5']).toBe(COST_TIER_2_10_CACHE_READ_0_10)
})

test('names itself Sonnet 5.6 on every display path', () => {
  expect(getMarketingNameForModel('claude-sonnet-5-6')).toBe('Sonnet 5.6')
  expect(getPublicModelDisplayName('claude-sonnet-5-6')).toBe('Sonnet 5.6')
  expect(getMarketingNameForModel('claude-sonnet-5-5')).toBe('Sonnet 5.5')
  // Inferred from the shared launch day with Opus 5.6 — see getKnowledgeCutoff.
  expect(getKnowledgeCutoff('claude-sonnet-5-6')).toBe('October 2026')
  expect(getKnowledgeCutoff('claude-sonnet-5-5')).toBe('June 2026')
})

// Native-1M: the tag is dropped rather than producing a phantom
// 'claude-sonnet-5-6[1m]' with no display-name case.
test('resolves the sonnet alias on first party and strips the [1m] tag', () => {
  expect(parseUserSpecifiedModel('sonnet')).toBe('claude-sonnet-5-6')
  expect(parseUserSpecifiedModel('sonnet[1m]')).toBe('claude-sonnet-5-6')
  // 3P availability lags, so the alias stays on Sonnet 4.5 there.
  provider = 'vertex'
  pinProvider()
  // Per-provider id, not the first-party one: Vertex spells the date with an @.
  expect(parseUserSpecifiedModel('sonnet')).toBe(CLAUDE_SONNET_4_5_CONFIG.vertex)
})

test('opts into thinking block-binding, and Sonnet 5 still does not', () => {
  expect(modelSupportsThinkingBlockBinding('claude-sonnet-5-6')).toBe(true)
  expect(modelSupportsThinkingBlockBinding('claude-sonnet-5-5')).toBe(true)
  expect(modelSupportsThinkingBlockBinding('claude-sonnet-5')).toBe(false)
})

test('commit trailers name 5.6', () => {
  expect(sanitizeModelName('claude-sonnet-5-6')).toBe('claude-sonnet-5-6')
  expect(sanitizeModelName('claude-sonnet-5-5')).toBe('claude-sonnet-5-5')
})

test('a 3P Sonnet 5.6 that is unavailable suggests Sonnet 5.5 in both places', () => {
  provider = 'vertex'
  pinProvider()
  for (const suggest of [get3PModelFallbackSuggestion, get3PFallbackSuggestion]) {
    expect(suggest('claude-sonnet-5-6')).toBe('claude-sonnet-5-5')
    expect(suggest('claude-sonnet-5-5')).toBe('claude-sonnet-5')
  }
})

test('first party gets no 3P fallback suggestion', () => {
  expect(get3PModelFallbackSuggestion('claude-sonnet-5-6')).toBeUndefined()
  expect(get3PFallbackSuggestion('claude-sonnet-5-6')).toBeUndefined()
})
