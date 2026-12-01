import { afterEach, describe, expect, test } from 'bun:test'
import { resetGlobalConfigForTests, saveGlobalConfig } from 'src/platform/config/config.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import availableModels from 'src/providers/shims/gemini/antigravity/__fixtures__/available-models.json'
import generationConfigs from 'src/providers/shims/gemini/antigravity/__fixtures__/generation-configs.json'
import type { CatalogEffortValue } from 'src/providers/model/reasoningCatalog.js'
import {
  antigravityEffortValues,
  antigravityModelLimits,
  antigravityModelOrDefault,
  antigravityThinkingConfig,
  getAntigravityCatalog,
  parseAntigravityCatalog,
  resolveAntigravityModel,
  setAntigravityCatalog,
} from 'src/providers/shims/gemini/antigravity/catalog.js'

afterEach(() => {
  setAntigravityCatalog(null)
})

const HYDROGEN = (['low', 'medium', 'high', 'xhigh'] as CatalogEffortValue[]).map(effort => ({ effort, modelId: `gemini-4-hydrogen-${effort}` }))
const FLASH = (['low', 'medium', 'high'] as CatalogEffortValue[]).map(effort => ({ effort, modelId: `gemini-3.8-flash-${effort}` }))

describe('parseAntigravityCatalog against fetchAvailableModels (agy 1.5.20)', () => {
  const catalog = parseAntigravityCatalog(availableModels)

  test("the picker: agentModelSorts' order, families folded, disabled ids left out", () => {
    expect(catalog.entries).toEqual([
      { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', variants: HYDROGEN },
      { value: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', variants: FLASH },
      { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Thinking)' },
      { value: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
      { value: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
    ])
    // The fixture lists three disabled ids in agentModelSorts.
    const sorted = availableModels.agentModelSorts[0]!.groups[0]!.modelIds
    expect(sorted.filter(id => id.endsWith('-disabled'))).toHaveLength(3)
  })

  test("the default is the family of defaultAgentModelId; the small-fast model is flashLite's first", () => {
    expect(availableModels.defaultAgentModelId).toBe('gemini-4-hydrogen-high')
    expect(catalog.defaultModel).toBe('gemini-4-hydrogen')
    expect(catalog.smallFastModel).toBe('gemini-3.5-flash-lite')
  })

  test('every model is kept with its limits, enum, family, thinking setting and quota', () => {
    expect(catalog.models.get('gemini-4-hydrogen-xhigh')).toEqual({
      id: 'gemini-4-hydrogen-xhigh',
      displayName: 'Gemini 4 Hydrogen (XHigh)',
      contextWindow: 1048576,
      maxOutputTokens: 262144,
      modelEnum: 'MODEL_PLACEHOLDER_M528',
      family: 'gemini',
      thinkingLevel: 100,
      quotaRemainingFraction: 0.8939208,
      quotaResetTime: availableModels.models['gemini-4-hydrogen-xhigh']!.quotaInfo!.resetTime,
    })
    // A fraction outside 0..1 or a missing quotaInfo leaves both out, never a NaN.
    const odd = parseAntigravityCatalog({ models: { a: { quotaInfo: { remainingFraction: 1.5 } }, b: {} } })
    expect(odd.models.get('a')).toEqual({ id: 'a', displayName: 'a', family: 'other' })
    expect(odd.models.get('b')).toEqual({ id: 'b', displayName: 'b', family: 'other' })
    expect(catalog.models.get('claude-opus-4-6-thinking')).toMatchObject({ family: 'claude', thinkingBudget: 1024, contextWindow: 250000 })
    expect(catalog.models.get('gpt-oss-120b-medium')).toMatchObject({ family: 'other', thinkingBudget: 8192 })
    // No displayName: the id stands in.
    expect(catalog.models.get('gemini-4-hydrogen-sonar')!.displayName).toBe('gemini-4-hydrogen-sonar')
    // Disabled models are parsed, only not offered.
    expect(catalog.models.has('gemini-4-neon-disabled')).toBe(true)
  })
})

describe('parseAntigravityCatalog on partial answers', () => {
  test('anything that is not an object is an empty catalog', () => {
    for (const data of [null, undefined, 'x', 42, { models: 'nope' }]) {
      const catalog = parseAntigravityCatalog(data)
      expect(catalog.entries).toEqual([])
      expect(catalog.models.size).toBe(0)
      expect(catalog).not.toHaveProperty('defaultModel')
      expect(catalog).not.toHaveProperty('smallFastModel')
    }
  })

  test('unknown ids, non-objects, repeats and ungrouped suffixes', () => {
    const catalog = parseAntigravityCatalog({
      models: {
        'fam-low': { displayName: 'F low', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', thinkingLevel: 1 },
        'fam-high': { displayName: 'F high', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', thinkingLevel: 3, disabled: true },
        'solo-low': { displayName: 'Solo', apiProvider: 'API_PROVIDER_GOOGLE_GEMINI', maxTokens: -1, thinkingBudget: 0 },
        broken: 'not an object',
      },
      groupedModels: {
        // A group with no displayName keeps its key; a disabled variant is not offered.
        fam: { supportedThinkingLevels: [{ thinkingSuffix: 'low' }, { thinkingSuffix: 'high' }, { thinkingSuffix: 'turbo' }] },
      },
      agentModelSorts: [{ groups: [{ modelIds: ['fam-low', 'ghost', 'broken', 'solo-low', 'solo-low', 7, 'fam-high'] }, {}] }],
      defaultAgentModelId: 'nothing-like-it',
      tieredModelIds: { flashLite: ['ghost', 'fam-high', 'solo-low'] },
    })
    expect(catalog.entries).toEqual([
      { value: 'fam', label: 'fam', variants: [{ effort: 'low', modelId: 'fam-low' }] },
      { value: 'solo-low', label: 'Solo' },
    ])
    expect(catalog).not.toHaveProperty('defaultModel')
    expect(catalog.smallFastModel).toBe('solo-low')
    // Non-positive numbers are not limits.
    expect(catalog.models.get('solo-low')).toEqual({ id: 'solo-low', displayName: 'Solo', family: 'gemini' })
  })

  test('a default named by its family id', () => {
    const catalog = parseAntigravityCatalog({
      models: { a: { displayName: 'A' } },
      agentModelSorts: [{ groups: [{ modelIds: ['a'] }] }],
      defaultAgentModelId: 'a',
    })
    expect(catalog.defaultModel).toBe('a')
    expect(catalog.models.get('a')!.family).toBe('other')
  })
})

describe('the loaded catalog', () => {
  test('set and get', () => {
    expect(getAntigravityCatalog()).toBeNull()
    const catalog = parseAntigravityCatalog(availableModels)
    setAntigravityCatalog(catalog)
    expect(getAntigravityCatalog()).toBe(catalog)
  })

  test("antigravityEffortValues: a family's levels low to high; nothing for a single model or no catalog", () => {
    expect(antigravityEffortValues('gemini-4-hydrogen')).toBeUndefined()
    setAntigravityCatalog(parseAntigravityCatalog(availableModels))
    expect(antigravityEffortValues('gemini-4-hydrogen')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(antigravityEffortValues('gemini-3.8-flash')).toEqual(['low', 'medium', 'high'])
    expect(antigravityEffortValues('claude-sonnet-4-6')).toBeUndefined()
    expect(antigravityEffortValues('unknown')).toBeUndefined()
  })

  test('a family with every variant disabled offers no levels', () => {
    setAntigravityCatalog({
      models: new Map(),
      entries: [{ value: 'fam', label: 'Fam', variants: [] }],
    })
    expect(antigravityEffortValues('fam')).toBeUndefined()
    expect(resolveAntigravityModel('fam', 'high')).toBeUndefined()
  })

  describe('resolveAntigravityModel', () => {
    test("a family sends the effort's variant (the backend snaps the effort onto its levels); else its highest", () => {
      setAntigravityCatalog(parseAntigravityCatalog(availableModels))
      const id = (effort: string | undefined, model = 'gemini-4-hydrogen') => resolveAntigravityModel(model, effort)?.id
      expect(id('low')).toBe('gemini-4-hydrogen-low')
      expect(id('medium')).toBe('gemini-4-hydrogen-medium')
      expect(id('high')).toBe('gemini-4-hydrogen-high')
      expect(id('xhigh')).toBe('gemini-4-hydrogen-xhigh')
      expect(id(undefined)).toBe('gemini-4-hydrogen-xhigh')
      expect(id('max', 'gemini-3.8-flash')).toBe('gemini-3.8-flash-high')
    })

    test('an id passed directly is that model, whatever the effort', () => {
      setAntigravityCatalog(parseAntigravityCatalog(availableModels))
      expect(resolveAntigravityModel('gemini-4-hydrogen-low', 'max')?.id).toBe('gemini-4-hydrogen-low')
      expect(resolveAntigravityModel('claude-opus-4-6-thinking', 'low')?.id).toBe('claude-opus-4-6-thinking')
      expect(resolveAntigravityModel('not-in-catalog', 'high')).toBeUndefined()
    })

    test('no catalog: nothing', () => {
      expect(resolveAntigravityModel('gemini-4-hydrogen', 'high')).toBeUndefined()
    })
  })

  test("antigravityModelOrDefault: an id the list has stays; another becomes the list's default", () => {
    expect(antigravityModelOrDefault('gone')).toBe('gone')
    setAntigravityCatalog(parseAntigravityCatalog(availableModels))
    expect(antigravityModelOrDefault('gemini-4-hydrogen')).toBe('gemini-4-hydrogen')
    expect(antigravityModelOrDefault('gemini-4-hydrogen-low')).toBe('gemini-4-hydrogen-low')
    expect(antigravityModelOrDefault('claude-sonnet-4-6')).toBe('claude-sonnet-4-6')
    expect(antigravityModelOrDefault('gone')).toBe('gemini-4-hydrogen')
    setAntigravityCatalog({ models: new Map(), entries: [] })
    expect(antigravityModelOrDefault('gone')).toBe('gone')
  })

  describe('antigravityModelLimits', () => {
    afterEach(() => {
      resetGlobalConfigForTests()
      invalidateActiveProviderCache()
    })

    function activate(baseUrl: string): void {
      saveGlobalConfig(current => ({
        ...current,
        providerProfiles: [{ id: 'p', name: 'p', provider: 'gemini', baseUrl, model: 'gemini-4-hydrogen', apiKey: 'k' }],
        activeProviderProfileId: 'p',
      }))
      invalidateActiveProviderCache()
    }

    test("a model's own limits, a family's from its highest variant, while Antigravity is active", () => {
      setAntigravityCatalog(parseAntigravityCatalog(availableModels))
      activate('https://daily-cloudcode-pa.googleapis.com/v1internal')
      expect(antigravityModelLimits('claude-sonnet-4-6')).toEqual({ contextWindow: 250000, maxOutputTokens: 64000 })
      expect(antigravityModelLimits('gemini-4-hydrogen')).toEqual({ contextWindow: 1048576, maxOutputTokens: 262144 })
      expect(antigravityModelLimits('not-listed')).toBeUndefined()
      // Variants that differ: the family takes the highest one's.
      setAntigravityCatalog(
        parseAntigravityCatalog({
          models: { 'fam-low': { maxTokens: 1000, maxOutputTokens: 100 }, 'fam-high': { maxTokens: 2000, maxOutputTokens: 200 } },
          groupedModels: { fam: { supportedThinkingLevels: [{ thinkingSuffix: 'low' }, { thinkingSuffix: 'high' }] } },
          agentModelSorts: [{ groups: [{ modelIds: ['fam-low', 'fam-high'] }] }],
        }),
      )
      expect(antigravityModelLimits('fam')).toEqual({ contextWindow: 2000, maxOutputTokens: 200 })
    })

    test("they are what the context-window lookups answer on Antigravity, over a table's", async () => {
      const { getOpenAIContextWindow, getOpenAIMaxOutputTokens } = await import('src/providers/model/openaiContextWindows.js')
      setAntigravityCatalog(parseAntigravityCatalog(availableModels))
      activate('https://daily-cloudcode-pa.googleapis.com/v1internal')
      expect(getOpenAIContextWindow('claude-sonnet-4-6')).toBe(250000)
      expect(getOpenAIMaxOutputTokens('claude-sonnet-4-6')).toBe(64000)
    })

    test('another active provider never gets them, though the list is still in memory', () => {
      setAntigravityCatalog(parseAntigravityCatalog(availableModels))
      activate('https://generativelanguage.googleapis.com/v1beta')
      expect(antigravityModelLimits('claude-sonnet-4-6')).toBeUndefined()
    })
  })
})

describe('antigravityThinkingConfig', () => {
  const catalog = parseAntigravityCatalog(availableModels)
  const model = (id: string) => catalog.models.get(id)!

  test.each(Object.entries(generationConfigs))('%s: what agy sent', (id, sent) => {
    expect(antigravityThinkingConfig(model(id), false)).toEqual(sent.thinkingConfig)
  })

  test('levels 1/2/3 are named, any other number stays a number', () => {
    const base = { id: 'x', displayName: 'x', family: 'gemini' as const }
    expect(antigravityThinkingConfig({ ...base, thinkingLevel: 1 }, false)).toEqual({ includeThoughts: true, thinkingLevel: 'LOW' })
    expect(antigravityThinkingConfig({ ...base, thinkingLevel: 2 }, false)).toEqual({ includeThoughts: true, thinkingLevel: 'MEDIUM' })
    expect(antigravityThinkingConfig({ ...base, thinkingLevel: 3 }, false)).toEqual({ includeThoughts: true, thinkingLevel: 'HIGH' })
    expect(antigravityThinkingConfig({ ...base, thinkingLevel: 100 }, false)).toEqual({ includeThoughts: true, thinkingLevel: 100 })
  })

  test('a budget wins over a level; thinking off turns thoughts off but keeps the setting', () => {
    const base = { id: 'x', displayName: 'x', family: 'claude' as const }
    expect(antigravityThinkingConfig({ ...base, thinkingBudget: 1024, thinkingLevel: 3 }, false)).toEqual({
      includeThoughts: true,
      thinkingBudget: 1024,
    })
    expect(antigravityThinkingConfig(model('claude-sonnet-4-6'), true)).toEqual({ includeThoughts: false, thinkingBudget: 1024 })
    expect(antigravityThinkingConfig(model('gemini-4-hydrogen-high'), true)).toEqual({ includeThoughts: false, thinkingLevel: 'HIGH' })
  })

  test('a model with neither: no thinkingConfig', () => {
    expect(antigravityThinkingConfig(model('gemini-3.1-flash-image'), false)).toBeUndefined()
  })
})
