import { afterAll, afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { resetModelStringsForTestingOnly } from 'src/platform/bootstrap/state.js'

// Provider isolation — see sonnet5.test.ts for the full rationale, opus55.test.ts
// for why the model-string cache is cleared with it, and fable52.test.ts for the
// mutable pin the 3P fallback tests need.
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
  isNonCustomOpusModel,
  modelRejectsSamplingParams,
  parseUserSpecifiedModel,
} from 'src/providers/model/model.js'
import {
  getModelMaxOutputTokens,
  modelSupports1M,
} from 'src/agent/context/context.js'
import { isFastModeSupportedByModel } from 'src/providers/fastMode.js'
import {
  modelRequiresAdaptiveThinking,
  modelSupportsAdaptiveThinking,
  modelSupportsThinking,
} from 'src/agent/context/thinking.js'
import {
  getAvailableEffortLevels,
  getDefaultEffortForModel,
  modelSupportsEffort,
  modelSupportsMaxEffort,
  modelSupportsXhighEffort,
} from 'src/providers/effort/effort.js'
import { COST_TIER_4_20, MODEL_COSTS } from 'src/providers/usage/modelCost.js'
import { CLAUDE_OPUS_5_6_CONFIG } from 'src/providers/model/configs.js'
import { get3PFallbackSuggestion } from 'src/providers/model/validateModel.js'
import { get3PModelFallbackSuggestion } from 'src/providers/transport/errors.js'
import {
  clearBetasCaches,
  getAllModelBetas,
  modelSupportsThinkingBlockBinding,
} from 'src/providers/transport/betas.js'
import { THINKING_BINDING_CONTROLS_BETA_HEADER } from 'src/shared/constants/betas.js'
import { getKnowledgeCutoff } from 'src/agent/prompts/prompts.js'
import { isMitigationExemptModel } from 'src/tools/FileReadTool/resultContent.js'
import { getVertexRegionForModel } from 'src/shared/envUtils.js'
import { sanitizeModelName } from 'src/vcs/git/commitAttribution.js'
import { getHardcodedTeammateModelFallback } from 'src/agent/coordinator/swarm/teammateModel.js'

// Claude Opus 5.6 (2026-12-21) is the default Opus tier. It inherits Opus 5.5's
// request shape and price wholesale, so most capability predicates match it for
// free through the `opus-5` substring. This file pins the other half: every site
// that RESOLVES a version, where 'claude-opus-5-6' containing 'claude-opus-5'
// silently yields Opus 5's answer — and that 5.5 keeps its own answers now that
// a newer id sits next to it.
//
// Unlike the 5.5 and Fable 5.2 launches there is no Claude Code wire capture
// behind this one (see CLAUDE_OPUS_5_6_CONFIG), so claudeCodeParity.test.ts does
// not cover 5.6 and these assertions come from Anthropic's published docs.

// THE load-bearing one: the canonical name is the MODEL_COSTS key and what every
// display path reads.
test('canonicalizes to claude-opus-5-6, not to claude-opus-5', () => {
  expect(firstPartyNameToCanonical('claude-opus-5-6')).toBe('claude-opus-5-6')
  expect(firstPartyNameToCanonical('anthropic.claude-opus-5-6')).toBe(
    'claude-opus-5-6',
  )
  // OpenRouter and GitHub Copilot write the version with a dot, which contains
  // 'claude-opus-5' but not 'claude-opus-5-6'.
  expect(firstPartyNameToCanonical('anthropic/claude-opus-5.6')).toBe(
    'claude-opus-5-6',
  )
  expect(firstPartyNameToCanonical('claude-opus-5.6')).toBe('claude-opus-5-6')
  // And neither older model is dragged forward by the new branch.
  expect(firstPartyNameToCanonical('claude-opus-5-5')).toBe('claude-opus-5-5')
  expect(firstPartyNameToCanonical('claude-opus-5')).toBe('claude-opus-5')
})

test('config uses the dateless pinned-snapshot IDs', () => {
  expect(CLAUDE_OPUS_5_6_CONFIG.firstParty).toBe('claude-opus-5-6')
  // Bedrock uses the Messages-API id, not a legacy us.…-v1:0 ARN.
  expect(CLAUDE_OPUS_5_6_CONFIG.bedrock).toBe('anthropic.claude-opus-5-6')
  expect(CLAUDE_OPUS_5_6_CONFIG.vertex).toBe('claude-opus-5-6')
  expect(CLAUDE_OPUS_5_6_CONFIG.foundry).toBe('claude-opus-5-6')
})

test('keeps the Opus 5 request shape: 1M native, adaptive only, no sampling params', () => {
  expect(modelSupports1M('claude-opus-5-6')).toBe(true)
  expect(isNative1mModel('claude-opus-5-6')).toBe(true)
  expect(modelRequiresAdaptiveThinking('claude-opus-5-6')).toBe(true)
  expect(modelSupportsAdaptiveThinking('claude-opus-5-6')).toBe(true)
  expect(modelSupportsThinking('claude-opus-5-6')).toBe(true)
  expect(modelRejectsSamplingParams('claude-opus-5-6')).toBe(true)
})

test('supports the full low→max effort ladder', () => {
  expect(modelSupportsEffort('claude-opus-5-6')).toBe(true)
  expect(modelSupportsXhighEffort('claude-opus-5-6')).toBe(true)
  expect(modelSupportsMaxEffort('claude-opus-5-6')).toBe(true)
  expect(getAvailableEffortLevels('claude-opus-5-6')).toEqual([
    'low',
    'medium',
    'high',
    'xhigh',
    'max',
  ])
})

// Anthropic documents `medium` as Opus 5.6's own default. 'claude-opus-5-6'
// contains 'opus-5', so dropping the 5.6 branch sends it to the flagship `high`
// with nothing else going red — the same trap 5.5 documented.
test('defaults to medium effort on first party, like Opus 5.5', () => {
  expect(getDefaultEffortForModel('claude-opus-5-6')).toBe('medium')
  expect(getDefaultEffortForModel('claude-opus-5-5')).toBe('medium')
  // The flagship branch below it still hands Opus 5 `high`.
  expect(getDefaultEffortForModel('claude-opus-5')).toBe('high')
})

// $4/$20 with the irregular 0.05x cache read ($0.20). Inheriting Opus 5's entry
// would bill $5/$25 and overcharge cache reads 2.5x.
test('bills at the $4/$20 tier with the irregular 0.05x cache read', () => {
  const canonical = firstPartyNameToCanonical(CLAUDE_OPUS_5_6_CONFIG.firstParty)
  expect(MODEL_COSTS[canonical]).toBe(COST_TIER_4_20)
  expect(MODEL_COSTS[canonical]?.promptCacheReadTokens).toBe(0.2)
  expect(MODEL_COSTS['claude-opus-5']?.inputTokens).toBe(5)
})

test('names itself Opus 5.6 on every display path', () => {
  expect(getMarketingNameForModel('claude-opus-5-6')).toBe('Opus 5.6')
  expect(getPublicModelDisplayName('claude-opus-5-6')).toBe('Opus 5.6')
  expect(getMarketingNameForModel('claude-opus-5-5')).toBe('Opus 5.5')
  expect(getKnowledgeCutoff('claude-opus-5-6')).toBe('October 2026')
  expect(getKnowledgeCutoff('claude-opus-5-5')).toBe('June 2026')
})

// The docs give 128K max output. The opus-5 branch it matches by substring
// would cap the DEFAULT at 64k — half the output budget, silently.
test('gets the full 128k max-output default, not Opus 5’s 64k', () => {
  expect(getModelMaxOutputTokens('claude-opus-5-6')).toEqual({
    default: 128_000,
    upperLimit: 128_000,
  })
})

// Native-1M, so a [1m] tag on the alias must be dropped rather than producing a
// phantom 'claude-opus-5-6[1m]' — which would push a context-1m beta header the
// model never needs and has no display-name case (renders raw).
test('resolves the opus alias and strips the meaningless [1m] tag', () => {
  expect(parseUserSpecifiedModel('opus')).toBe('claude-opus-5-6')
  const parsed = parseUserSpecifiedModel('opus[1m]')
  expect(parsed).toBe('claude-opus-5-6')
  expect(parsed).not.toContain('[1m]')
  expect(getPublicModelDisplayName(parsed)).toBe('Opus 5.6')
})

test('is eligible for fast mode', () => {
  expect(isFastModeSupportedByModel('claude-opus-5-6')).toBe(true)
})

// Gates the "Opus is not available with the Claude Pro plan" hint (errors.ts)
// and the 529 Opus-fallback path (withRetry.ts). An exact-equality list, so it
// inherits nothing from the substring.
test('counts as a non-custom Opus model', () => {
  expect(isNonCustomOpusModel('claude-opus-5-6')).toBe(true)
})

// MITIGATION_EXEMPT_MODELS is a Set of exact canonical names. Without an entry
// every file read on Opus 5.6 carries a cyber-risk system-reminder that the
// model it replaces does not get.
test('is exempt from the cyber-risk read reminder, like Opus 5.5', () => {
  expect(isMitigationExemptModel('claude-opus-5-6')).toBe(true)
})

test('sanitizes to its own id for commit trailers', () => {
  expect(sanitizeModelName('claude-opus-5-6')).toBe('claude-opus-5-6')
  expect(sanitizeModelName('claude-opus-5-5')).toBe('claude-opus-5-5')
})

// Preserved thinking: Claudin rewrites its own prefix (clip restubs plus
// stripOldThinkingBlocks), so it needs the block-binding escape hatch. 5.6 is
// listed on inheritance from 5.5 rather than a replay — see betas.ts.
test('opts into thinking block-binding, and Opus 5 still does not', () => {
  expect(modelSupportsThinkingBlockBinding('claude-opus-5-6')).toBe(true)
  expect(modelSupportsThinkingBlockBinding('claude-opus-5-5')).toBe(true)
  expect(modelSupportsThinkingBlockBinding('claude-opus-5')).toBe(false)
})

// And the predicate is actually wired into the header list — a true predicate
// nothing reads would ship the block_binding field with no beta to accept it.
// Asserting WITH CLAUDIN_DISABLE_EXPERIMENTAL_BETAS on is the point: cli.tsx
// sets it unless the user opts out, so a header moved behind
// shouldIncludeFirstPartyOnlyBetas() would ship to nobody.
test('emits the block-binding beta header even with experimental betas off', () => {
  const saved = process.env.CLAUDIN_DISABLE_EXPERIMENTAL_BETAS
  process.env.CLAUDIN_DISABLE_EXPERIMENTAL_BETAS = 'true'
  clearBetasCaches()
  try {
    expect(getAllModelBetas('claude-opus-5-6')).toContain(
      THINKING_BINDING_CONTROLS_BETA_HEADER,
    )
    expect(getAllModelBetas('claude-opus-5')).not.toContain(
      THINKING_BINDING_CONTROLS_BETA_HEADER,
    )
  } finally {
    if (saved === undefined) {
      delete process.env.CLAUDIN_DISABLE_EXPERIMENTAL_BETAS
    } else {
      process.env.CLAUDIN_DISABLE_EXPERIMENTAL_BETAS = saved
    }
    clearBetasCaches()
  }
})

// One generation back, not Opus 4.8 — the opus-5 branch below would do that.
test('a 3P Opus 5.6 that is unavailable suggests Opus 5.5 in both places', () => {
  provider = 'vertex'
  pinProvider()
  for (const suggest of [get3PModelFallbackSuggestion, get3PFallbackSuggestion]) {
    expect(suggest('claude-opus-5-6')).toBe('claude-opus-5-5')
    expect(suggest('claude-opus-5-5')).toBe('claude-opus-5')
  }
})

test('first party gets no 3P fallback suggestion', () => {
  expect(get3PModelFallbackSuggestion('claude-opus-5-6')).toBeUndefined()
  expect(get3PFallbackSuggestion('claude-opus-5-6')).toBeUndefined()
})

// 3P availability lags a launch, so the Opus default there stays on 4.6 and
// only first party moves to 5.6.
test('is the first-party Opus default and the teammate fallback; 3P stays on 4.6', () => {
  expect(getHardcodedTeammateModelFallback()).toBe('claude-opus-5-6')
  provider = 'vertex'
  pinProvider()
  expect(parseUserSpecifiedModel('opus')).toBe('claude-opus-4-6')
  expect(getHardcodedTeammateModelFallback()).toBe('claude-opus-4-6')
})

test('each Opus 5.x version reads its own Vertex region override', () => {
  const saved = {
    v56: process.env.VERTEX_REGION_CLAUDE_5_6_OPUS,
    v55: process.env.VERTEX_REGION_CLAUDE_5_5_OPUS,
  }
  process.env.VERTEX_REGION_CLAUDE_5_6_OPUS = 'europe-west4'
  // Neither is the default region, so a missing table row cannot pass.
  process.env.VERTEX_REGION_CLAUDE_5_5_OPUS = 'asia-southeast1'
  try {
    expect(getVertexRegionForModel('claude-opus-5-6')).toBe('europe-west4')
    expect(getVertexRegionForModel('claude-opus-5-5')).toBe('asia-southeast1')
  } finally {
    if (saved.v56 === undefined) delete process.env.VERTEX_REGION_CLAUDE_5_6_OPUS
    else process.env.VERTEX_REGION_CLAUDE_5_6_OPUS = saved.v56
    if (saved.v55 === undefined) delete process.env.VERTEX_REGION_CLAUDE_5_5_OPUS
    else process.env.VERTEX_REGION_CLAUDE_5_5_OPUS = saved.v55
  }
})
