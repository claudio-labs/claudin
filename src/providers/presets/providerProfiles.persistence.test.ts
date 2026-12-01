/**
 * Characterization of providerProfiles.ts against the real config module.
 *
 * Under `bun test` the global and project configs live in memory
 * (TEST_GLOBAL_CONFIG_FOR_TESTING / TEST_PROJECT_CONFIG_FOR_TESTING), so the
 * functions here read and write them through the same getGlobalConfig /
 * saveGlobalConfig calls production uses. No module is mocked: the sibling
 * providerProfiles.test.ts swaps config.js with mock.module and re-imports the
 * module under a cache-busting query, which Bun's coverage does not credit to
 * this file.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'

import {
  getCurrentProjectConfig,
  getGlobalConfig,
  onGlobalConfigChange,
  resetProjectConfigForTests,
  saveCurrentProjectConfig,
  saveGlobalConfig,
  type GlobalConfig,
  type ProjectConfig,
  type ProviderProfile,
} from 'src/platform/config/config.js'
import type { ModelOption } from 'src/providers/model/modelOptions.js'
import {
  addProviderProfile,
  clearActiveOpenAIModelOptionsCache,
  clearActiveProviderProfileModel,
  deleteProviderProfile,
  getActiveOpenAIModelOptionsCache,
  getActiveProviderProfile,
  getGlobalActiveProviderProfileId,
  getProfileModelOptions,
  getProjectActiveProviderProfileId,
  getProviderPresetDefaults,
  getProviderProfiles,
  getRawProjectActiveProviderProfileId,
  hasProjectProviderProfileOverride,
  hasProviderProfiles,
  persistActiveProviderProfileModel,
  setActiveOpenAIModelOptionsCache,
  setActiveProviderProfile,
  setActiveProviderProfileForProject,
  stripProjectProviderPointers,
  updateProviderProfile,
  type ProviderPreset,
} from 'src/providers/presets/providerProfiles.js'

type Snapshot = Pick<
  GlobalConfig,
  | 'providerProfiles'
  | 'activeProviderProfileId'
  | 'openaiAdditionalModelOptionsCache'
  | 'openaiAdditionalModelOptionsCacheByProfile'
  | 'projects'
>

let saved: Snapshot

function resetState(): void {
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: [],
    activeProviderProfileId: undefined,
    openaiAdditionalModelOptionsCache: [],
    openaiAdditionalModelOptionsCacheByProfile: {},
    projects: undefined,
  }))
  resetProjectConfigForTests()
}

beforeAll(() => {
  const c = getGlobalConfig()
  saved = {
    providerProfiles: c.providerProfiles,
    activeProviderProfileId: c.activeProviderProfileId,
    openaiAdditionalModelOptionsCache: c.openaiAdditionalModelOptionsCache,
    openaiAdditionalModelOptionsCacheByProfile: c.openaiAdditionalModelOptionsCacheByProfile,
    projects: c.projects,
  }
})

beforeEach(resetState)
afterEach(resetState)

afterAll(() => {
  saveGlobalConfig(current => ({ ...current, ...saved }))
  resetProjectConfigForTests()
})

function profile(id: string, overrides: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id,
    name: `Profile ${id}`,
    provider: 'openai',
    baseUrl: `https://${id}.example.com/v1`,
    model: `${id}-model`,
    ...overrides,
  }
}

function seed(
  profiles: ProviderProfile[],
  rest: Partial<GlobalConfig> = {},
): void {
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: profiles,
    ...rest,
  }))
}

function setProjectOverride(fields: Partial<ProjectConfig>): void {
  saveCurrentProjectConfig(current => ({ ...current, ...fields }))
}

function option(value: string): ModelOption {
  return { value, label: value, description: `opt ${value}` }
}

/** Counts global-config writes that actually happened (saveGlobalConfig notifies only then). */
function countWrites(fn: () => void): number {
  let writes = 0
  const off = onGlobalConfigChange(() => {
    writes++
  })
  try {
    fn()
  } finally {
    off()
  }
  return writes
}

describe('getProviderPresetDefaults', () => {
  const GEMINI = 'https://generativelanguage.googleapis.com/v1beta'
  const OLLAMA = 'http://localhost:11434/v1'
  const table: Array<[ProviderPreset, string, string, string, string, boolean]> = [
    ['anthropic', 'anthropic', 'Anthropic', 'https://api.anthropic.com', '', true],
    ['openai', 'openai', 'OpenAI', 'https://api.openai.com/v1', 'gpt-5.4', true],
    ['moonshotai', 'openai', 'Moonshot AI - API', 'https://api.moonshot.ai/v1', 'kimi-k2.5', true],
    ['deepseek', 'openai', 'DeepSeek', 'https://api.deepseek.com/v1', 'deepseek-v4-flash, deepseek-v4-pro, deepseek-chat, deepseek-reasoner', true],
    ['gemini', 'gemini', 'Google Gemini', GEMINI, 'gemini-3-flash-preview', true],
    ['gemini-adc', 'gemini', 'Google Gemini (gcloud)', GEMINI, 'gemini-3-flash-preview', false],
    ['gemini-vertex', 'gemini', 'Google Gemini (Vertex AI)', 'https://aiplatform.googleapis.com', 'gemini-3-flash-preview', false],
    ['mistral', 'mistral', 'Mistral', 'https://api.mistral.ai/v1', 'devstral-latest', true],
    ['together', 'openai', 'Together AI', 'https://api.together.xyz/v1', 'Qwen/Qwen3.5-9B', true],
    ['groq', 'openai', 'Groq', 'https://api.groq.com/openai/v1', 'llama-3.3-70b-versatile', true],
    ['azure-openai', 'openai', 'Azure OpenAI', 'https://YOUR-RESOURCE-NAME.openai.azure.com/openai/v1', 'YOUR-DEPLOYMENT-NAME', true],
    ['openrouter', 'openai', 'OpenRouter', 'https://openrouter.ai/api/v1', 'openai/gpt-5-mini', true],
    ['lmstudio', 'openai', 'LM Studio', 'http://localhost:1234/v1', 'local-model', false],
    ['dashscope-cn', 'openai', 'Alibaba Coding Plan (China)', 'https://coding.dashscope.aliyuncs.com/v1', 'qwen3.6-plus', true],
    ['dashscope-intl', 'openai', 'Alibaba Coding Plan', 'https://coding-intl.dashscope.aliyuncs.com/v1', 'qwen3.6-plus', true],
    ['custom', 'openai', 'Custom OpenAI-compatible', OLLAMA, 'llama3.1:8b', false],
    ['nvidia-nim', 'openai', 'NVIDIA NIM', 'https://integrate.api.nvidia.com/v1', 'nvidia/llama-3.1-nemotron-70b-instruct', true],
    ['minimax', 'openai', 'MiniMax', 'https://api.minimax.io/v1', 'MiniMax-M2.5', true],
    ['atomic-chat', 'openai', 'Atomic Chat', 'http://127.0.0.1:1337/v1', 'local-model', false],
    ['bankr', 'openai', 'Bankr', 'https://llm.bankr.bot/v1', 'claude-opus-4.6', true],
    ['bedrock', 'bedrock', 'AWS Bedrock', 'https://bedrock-runtime.us-east-1.amazonaws.com', 'claude-sonnet-4-6', false],
    ['vertex', 'vertex', 'Google Vertex AI', 'https://us-central1-aiplatform.googleapis.com', 'claude-sonnet-4-6', false],
    ['foundry', 'foundry', 'Azure AI Foundry', 'https://YOUR-RESOURCE-NAME.services.ai.azure.com', 'claude-sonnet-4-6', false],
    ['opencode-zen', 'openai', 'OpenCode Zen', 'https://opencode.ai/zen/v1', 'glm-5.1', true],
    ['opencode-go', 'openai', 'OpenCode GO', 'https://opencode.ai/zen/go/v1', 'glm-5.1', true],
    ['zai', 'openai', 'Z.AI (GLM Coding Plan)', 'https://api.z.ai/api/coding/paas/v4', 'glm-5.2', true],
    ['cloudflare-workers-ai', 'openai', 'Cloudflare Workers AI', 'https://api.cloudflare.com/client/v4/accounts/YOUR-ACCOUNT-ID/ai/v1', '@cf/meta/llama-3.3-70b-instruct-fp8-fast', true],
    ['cloudflare-ai-gateway', 'openai', 'Cloudflare AI Gateway', 'https://gateway.ai.cloudflare.com/v1/YOUR-ACCOUNT-ID/default/compat', 'workers-ai/@cf/meta/llama-3.3-70b-instruct-fp8-fast', true],
    ['ollama', 'openai', 'Ollama', OLLAMA, 'llama3.1:8b', false],
  ]

  test.each(table)('%s', (preset, provider, name, baseUrl, model, requiresApiKey) => {
    expect(getProviderPresetDefaults(preset)).toEqual({
      provider: provider as ProviderProfile['provider'],
      name,
      baseUrl,
      model,
      apiKey: '',
      requiresApiKey,
    })
  })

  test('an unknown preset falls through to the Ollama defaults', () => {
    expect(getProviderPresetDefaults('not-a-preset' as ProviderPreset)).toEqual(
      getProviderPresetDefaults('ollama'),
    )
  })
})

describe('getProviderProfiles sanitization', () => {
  test('keeps the six named providers and maps any other value to openai', () => {
    const providers = ['anthropic', 'mistral', 'gemini', 'bedrock', 'vertex', 'foundry', 'openai', 'xai', undefined]
    const config = {
      providerProfiles: providers.map((p, i) =>
        profile(`p${i}`, { provider: p as ProviderProfile['provider'] }),
      ),
    } as Partial<GlobalConfig> as GlobalConfig
    expect(getProviderProfiles(config).map(p => p.provider)).toEqual([
      'anthropic', 'mistral', 'gemini', 'bedrock', 'vertex', 'foundry', 'openai', 'openai', 'openai',
    ])
  })

  test('trims fields, strips trailing slashes and blanks an empty api key', () => {
    const config = {
      providerProfiles: [
        {
          id: '  a  ',
          name: '  Alpha ',
          provider: 'openai',
          baseUrl: ' https://a.example.com/v1/// ',
          model: ' m1 ',
          apiKey: '   ',
        },
        profile('b', { apiKey: '  sk-b  ' }),
      ],
    } as Partial<GlobalConfig> as GlobalConfig
    expect(getProviderProfiles(config)).toEqual([
      { id: 'a', name: 'Alpha', provider: 'openai', baseUrl: 'https://a.example.com/v1', model: 'm1', apiKey: undefined },
      { ...profile('b'), apiKey: 'sk-b' },
    ])
  })

  test('drops a profile missing an id, a name, a base URL, or (non-anthropic) a model', () => {
    const config = {
      providerProfiles: [
        profile('', {}),
        profile('no-name', { name: ' ' }),
        profile('no-url', { baseUrl: '' }),
        profile('no-model', { model: ' ' }),
        profile('anthropic-empty', { provider: 'anthropic', model: '' }),
      ],
    } as Partial<GlobalConfig> as GlobalConfig
    expect(getProviderProfiles(config).map(p => p.id)).toEqual(['anthropic-empty'])
  })

  test('keeps the first of two profiles sharing an id, compared after trimming', () => {
    const config = {
      providerProfiles: [profile('dup', { name: 'First' }), profile(' dup ', { name: 'Second' })],
    } as Partial<GlobalConfig> as GlobalConfig
    expect(getProviderProfiles(config).map(p => p.name)).toEqual(['First'])
  })

  test('PINNED: a non-string field in a stored profile throws instead of dropping the profile', () => {
    // trimValue calls value?.trim(), so a hand-edited numeric id is a TypeError
    // out of every reader, not a sanitize-rejected row.
    const config = {
      providerProfiles: [{ ...profile('ok'), id: 42 } as unknown as ProviderProfile],
    } as Partial<GlobalConfig> as GlobalConfig
    expect(() => getProviderProfiles(config)).toThrow(TypeError)
  })

  test('an undefined profile list sanitizes to an empty one', () => {
    expect(getProviderProfiles({} as Partial<GlobalConfig> as GlobalConfig)).toEqual([])
    expect(hasProviderProfiles({} as Partial<GlobalConfig> as GlobalConfig)).toBe(false)
  })

  test('trims every extras field and drops blank ones', () => {
    const config = {
      providerProfiles: [
        profile('x', {
          extras: {
            codexAuthPath: ' /auth.json ',
            codexAccountId: ' acct ',
            githubToken: ' gh ',
            awsRegion: ' us-east-1 ',
            gcpProject: ' proj ',
            gcpRegion: ' us-central1 ',
            azureResource: ' res ',
            oauthClientId: ' id.apps.googleusercontent.com ',
            oauthClientSecret: ' secret ',
            customHeaders: { ' X-A ': ' 1 ', 'X-Empty': '  ', ' ': 'v', 'X-Num': 3 as unknown as string },
            reasoningEffort: 'xhigh',
          },
        }),
      ],
    } as Partial<GlobalConfig> as GlobalConfig
    expect(getProviderProfiles(config)[0]?.extras).toEqual({
      codexAuthPath: '/auth.json',
      codexAccountId: 'acct',
      githubToken: 'gh',
      awsRegion: 'us-east-1',
      gcpProject: 'proj',
      gcpRegion: 'us-central1',
      azureResource: 'res',
      oauthClientId: 'id.apps.googleusercontent.com',
      oauthClientSecret: 'secret',
      customHeaders: { 'X-A': '1' },
      reasoningEffort: 'xhigh',
    })
  })

  test.each(['low', 'medium', 'high', 'xhigh'] as const)('keeps reasoningEffort %s', effort => {
    const config = { providerProfiles: [profile('e', { extras: { reasoningEffort: effort } })] } as Partial<GlobalConfig> as GlobalConfig
    expect(getProviderProfiles(config)[0]?.extras).toEqual({ reasoningEffort: effort })
  })

  test('drops reasoningEffort max: the profile store never accepted it', () => {
    const config = {
      providerProfiles: [profile('e', { extras: { reasoningEffort: 'max' as 'high' } })],
    } as Partial<GlobalConfig> as GlobalConfig
    expect(getProviderProfiles(config)[0]).not.toHaveProperty('extras')
  })

  test('an extras object that sanitizes to nothing is left off the profile', () => {
    const config = {
      providerProfiles: [
        profile('empty', { extras: { githubToken: '  ', oauthClientId: ' ', oauthClientSecret: '', customHeaders: { 'X-Empty': '' } } }),
        profile('array-headers', { extras: { customHeaders: ['a'] as unknown as Record<string, string> } }),
        profile('string-extras', { extras: 'nope' as unknown as ProviderProfile['extras'] }),
      ],
    } as Partial<GlobalConfig> as GlobalConfig
    for (const p of getProviderProfiles(config)) expect(p).not.toHaveProperty('extras')
  })
})

describe('active profile resolution', () => {
  test('no profiles: no active profile and no project override id', () => {
    expect(getActiveProviderProfile()).toBeUndefined()
    expect(hasProviderProfiles()).toBe(false)
    setProjectOverride({ activeProviderProfileId: 'ghost' })
    expect(getProjectActiveProviderProfileId()).toBeUndefined()
  })

  test('the global active id wins, else the first profile', () => {
    seed([profile('a'), profile('b')], { activeProviderProfileId: 'b' })
    expect(getActiveProviderProfile()?.id).toBe('b')
    expect(getGlobalActiveProviderProfileId()).toBe('b')
    seed([profile('a'), profile('b')], { activeProviderProfileId: 'gone' })
    expect(getActiveProviderProfile()?.id).toBe('a')
  })

  test('a project override that resolves beats the global id', () => {
    seed([profile('a'), profile('b')], { activeProviderProfileId: 'a' })
    setProjectOverride({ activeProviderProfileId: ' b ' })
    expect(getActiveProviderProfile()?.id).toBe('b')
    expect(getProjectActiveProviderProfileId()).toBe('b')
    expect(getRawProjectActiveProviderProfileId()).toBe('b')
    expect(hasProjectProviderProfileOverride()).toBe(true)
  })

  test('a stale project override falls back to global but still reads as set', () => {
    seed([profile('a')], { activeProviderProfileId: 'a' })
    setProjectOverride({ activeProviderProfileId: 'deleted' })
    expect(getActiveProviderProfile()?.id).toBe('a')
    expect(getProjectActiveProviderProfileId()).toBeUndefined()
    expect(getRawProjectActiveProviderProfileId()).toBe('deleted')
    expect(hasProjectProviderProfileOverride()).toBe(true)
  })

  test('no override: raw id undefined and hasProjectProviderProfileOverride false', () => {
    expect(getRawProjectActiveProviderProfileId()).toBeUndefined()
    expect(hasProjectProviderProfileOverride()).toBe(false)
    expect(getGlobalActiveProviderProfileId()).toBeUndefined()
  })
})

describe('addProviderProfile', () => {
  test('returns null and writes nothing for an input that does not sanitize', () => {
    const writes = countWrites(() => {
      expect(addProviderProfile({ name: 'x', baseUrl: 'https://x', model: '' })).toBeNull()
    })
    expect(writes).toBe(0)
    expect(getGlobalConfig().providerProfiles).toEqual([])
  })

  test('defaults to openai, a provider_<hex> id, and makes the profile active', () => {
    const added = addProviderProfile({ name: 'New', baseUrl: 'https://n.example.com/', model: 'a, b' })
    expect(added?.provider).toBe('openai')
    expect(added?.id).toMatch(/^provider_[0-9a-f]{12}$/)
    expect(added?.baseUrl).toBe('https://n.example.com')
    const c = getGlobalConfig()
    expect(c.activeProviderProfileId).toBe(added!.id)
    // setActiveProviderProfile seeded the caches from the model list…
    expect(c.openaiAdditionalModelOptionsCacheByProfile?.[added!.id]).toBeUndefined()
    // …and clearActiveOpenAIModelOptionsCache then dropped them again.
    expect(c.openaiAdditionalModelOptionsCache).toEqual([])
  })

  test('makeActive false keeps a valid current active profile', () => {
    seed([profile('a')], { activeProviderProfileId: 'a' })
    const added = addProviderProfile(
      { provider: 'gemini', name: 'G', baseUrl: 'https://g', model: 'gm' },
      { makeActive: false },
    )
    expect(added?.provider).toBe('gemini')
    expect(getGlobalConfig().activeProviderProfileId).toBe('a')
    expect(getProviderProfiles().map(p => p.id)).toEqual(['a', added!.id])
  })

  test('makeActive false still activates when there is no valid current active id', () => {
    seed([profile('a')], { activeProviderProfileId: 'stale' })
    const added = addProviderProfile({ name: 'N', baseUrl: 'https://n', model: 'm' }, { makeActive: false })
    expect(getGlobalConfig().activeProviderProfileId).toBe(added!.id)

    resetState()
    const first = addProviderProfile({ name: 'F', baseUrl: 'https://f', model: 'm' }, { makeActive: false })
    expect(getGlobalConfig().activeProviderProfileId).toBe(first!.id)
  })
})

describe('updateProviderProfile', () => {
  test('null for an input that does not sanitize or an id that is not stored', () => {
    seed([profile('a')], { activeProviderProfileId: 'a' })
    expect(updateProviderProfile('a', { name: '', baseUrl: 'https://a', model: 'm' })).toBeNull()
    const writes = countWrites(() => {
      expect(updateProviderProfile('missing', { name: 'M', baseUrl: 'https://m', model: 'm' })).toBeNull()
    })
    expect(writes).toBe(0)
  })

  test('replaces the profile in place, drops its cache, and clears the flat cache when it is active', () => {
    seed([profile('a'), profile('b')], {
      activeProviderProfileId: 'a',
      openaiAdditionalModelOptionsCache: [option('flat')],
      openaiAdditionalModelOptionsCacheByProfile: { a: [option('a1')], b: [option('b1')] },
    })
    const updated = updateProviderProfile('a', { name: 'A2', baseUrl: 'https://a2/', model: 'm2' })
    expect(updated).toEqual({ id: 'a', name: 'A2', provider: 'openai', baseUrl: 'https://a2', model: 'm2', apiKey: undefined })
    const c = getGlobalConfig()
    expect(c.providerProfiles?.map(p => p.id)).toEqual(['a', 'b'])
    expect(c.openaiAdditionalModelOptionsCacheByProfile).toEqual({ b: [option('b1')] })
    expect(c.openaiAdditionalModelOptionsCache).toEqual([])
  })

  test('keeps the flat cache when the updated profile is not the active one', () => {
    seed([profile('a'), profile('b')], {
      activeProviderProfileId: 'a',
      openaiAdditionalModelOptionsCache: [option('flat')],
    })
    updateProviderProfile('b', { name: 'B2', baseUrl: 'https://b2', model: 'm' })
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual([option('flat')])
    expect(getGlobalConfig().activeProviderProfileId).toBe('a')
  })

  test('a stale active id is repaired to the first profile', () => {
    seed([profile('a'), profile('b')], { activeProviderProfileId: 'stale' })
    updateProviderProfile('b', { name: 'B2', baseUrl: 'https://b2', model: 'm' })
    expect(getGlobalConfig().activeProviderProfileId).toBe('a')
  })
})

describe('persistActiveProviderProfileModel', () => {
  test('null for a blank model or when no profile is active', () => {
    expect(persistActiveProviderProfileModel('  ')).toBeNull()
    expect(persistActiveProviderProfileModel('m')).toBeNull()
  })

  test('a model already in the list leaves the profile untouched', () => {
    seed([profile('a', { model: 'glm-4.5, glm-4.7' })], { activeProviderProfileId: 'a' })
    const writes = countWrites(() => {
      expect(persistActiveProviderProfileModel(' glm-4.7 ')?.model).toBe('glm-4.5, glm-4.7')
    })
    expect(writes).toBe(0)
  })

  test('a new model replaces the field and drops the derived caches', () => {
    seed([profile('a'), profile('b')], {
      activeProviderProfileId: 'a',
      openaiAdditionalModelOptionsCache: [option('flat')],
      openaiAdditionalModelOptionsCacheByProfile: { a: [option('a1')], b: [option('b1')] },
    })
    const result = persistActiveProviderProfileModel('new-model')
    expect(result?.id).toBe('a')
    expect(result?.model).toBe('new-model')
    const c = getGlobalConfig()
    expect(c.openaiAdditionalModelOptionsCacheByProfile).toEqual({ b: [option('b1')] })
    expect(c.openaiAdditionalModelOptionsCache).toEqual([])
  })

  test('writes to the project-override profile when one resolves', () => {
    seed([profile('a'), profile('b')], { activeProviderProfileId: 'a' })
    setProjectOverride({ activeProviderProfileId: 'b' })
    expect(persistActiveProviderProfileModel('bm')?.id).toBe('b')
    expect(getProviderProfiles().find(p => p.id === 'a')?.model).toBe('a-model')
  })
})

describe('clearActiveProviderProfileModel', () => {
  test('is a no-op without an active profile', () => {
    expect(countWrites(() => clearActiveProviderProfileModel())).toBe(0)
  })

  test('an anthropic profile keeps its slot with an empty model and loses its caches', () => {
    seed([profile('a', { provider: 'anthropic', model: 'claude-x' })], {
      activeProviderProfileId: 'a',
      openaiAdditionalModelOptionsCache: [option('flat')],
      openaiAdditionalModelOptionsCacheByProfile: { a: [option('a1')] },
    })
    clearActiveProviderProfileModel()
    expect(getProviderProfiles()[0]?.model).toBe('')
    expect(getGlobalConfig().openaiAdditionalModelOptionsCacheByProfile).toEqual({})
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual([])
    // Already empty: the second call writes nothing.
    expect(countWrites(() => clearActiveProviderProfileModel())).toBe(0)
  })

  test('PINNED: on a non-anthropic profile the cleared model makes the profile vanish from the sanitized list', () => {
    // sanitizeProfile drops a non-anthropic profile with no model, so the
    // stored row survives but getProviderProfiles no longer returns it.
    seed([profile('a'), profile('b')], { activeProviderProfileId: 'a' })
    clearActiveProviderProfileModel()
    expect(getGlobalConfig().providerProfiles?.find(p => p.id === 'a')?.model).toBe('')
    expect(getProviderProfiles().map(p => p.id)).toEqual(['b'])
    expect(getActiveProviderProfile()?.id).toBe('b')
  })
})

describe('getProfileModelOptions', () => {
  test('one option per listed model, described by the profile name', () => {
    expect(getProfileModelOptions(profile('a', { name: 'Acme', model: 'x; y ,z' }))).toEqual([
      { value: 'x', label: 'x', description: 'Provider: Acme' },
      { value: 'y', label: 'y', description: 'Provider: Acme' },
      { value: 'z', label: 'z', description: 'Provider: Acme' },
    ])
  })

  test('an empty model field gives no options', () => {
    expect(getProfileModelOptions(profile('a', { model: ' , ' }))).toEqual([])
  })
})

describe('setActiveProviderProfile', () => {
  test('null for an unknown id', () => {
    seed([profile('a')])
    expect(setActiveProviderProfile('nope')).toBeNull()
  })

  test('activates and seeds both caches from the profile model list', () => {
    seed([profile('a', { name: 'A', model: 'm1,m2' })], {
      openaiAdditionalModelOptionsCacheByProfile: { other: [option('o')] },
    })
    expect(setActiveProviderProfile('a')?.id).toBe('a')
    const c = getGlobalConfig()
    const expected = getProfileModelOptions(profile('a', { name: 'A', model: 'm1,m2' }))
    expect(c.activeProviderProfileId).toBe('a')
    expect(c.openaiAdditionalModelOptionsCache).toEqual(expected)
    expect(c.openaiAdditionalModelOptionsCacheByProfile).toEqual({ other: [option('o')], a: expected })
  })

  test('a profile without models reuses its cached options, or none', () => {
    seed([profile('a', { provider: 'anthropic', model: '' }), profile('b', { provider: 'anthropic', model: '' })], {
      openaiAdditionalModelOptionsCacheByProfile: { a: [option('cached')] },
    })
    setActiveProviderProfile('a')
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual([option('cached')])
    setActiveProviderProfile('b')
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual([])
    expect(getGlobalConfig().openaiAdditionalModelOptionsCacheByProfile?.b).toEqual([])
  })
})

describe('setActiveProviderProfileForProject', () => {
  test('null clears the override and its per-project model, then refreshes the cache for the global profile', () => {
    seed([profile('g', { model: 'gm' }), profile('p')], { activeProviderProfileId: 'g' })
    setProjectOverride({
      activeProviderProfileId: 'p',
      activeModelForProject: 'pm',
      activeModelForProjectProfileId: 'p',
    })
    expect(setActiveProviderProfileForProject(null)).toBeNull()
    const pc = getCurrentProjectConfig()
    expect(pc.activeProviderProfileId).toBeUndefined()
    expect(pc.activeModelForProject).toBeUndefined()
    expect(pc.activeModelForProjectProfileId).toBeUndefined()
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual(
      getProfileModelOptions(profile('g', { model: 'gm' })),
    )
  })

  test('null with no profiles at all still clears and returns null', () => {
    setProjectOverride({ activeProviderProfileId: 'x' })
    expect(setActiveProviderProfileForProject(null)).toBeNull()
    expect(getCurrentProjectConfig().activeProviderProfileId).toBeUndefined()
  })

  test('an unknown id returns null and leaves the override alone', () => {
    seed([profile('a')])
    setProjectOverride({ activeProviderProfileId: 'a' })
    expect(setActiveProviderProfileForProject('nope')).toBeNull()
    expect(getCurrentProjectConfig().activeProviderProfileId).toBe('a')
  })

  test('switching to another profile drops the stale per-project model', () => {
    seed([profile('a'), profile('b', { model: 'bm' })], { activeProviderProfileId: 'a' })
    setProjectOverride({
      activeProviderProfileId: 'a',
      activeModelForProject: 'am',
      activeModelForProjectProfileId: 'a',
    })
    expect(setActiveProviderProfileForProject('b')?.id).toBe('b')
    const pc = getCurrentProjectConfig()
    expect(pc.activeProviderProfileId).toBe('b')
    expect(pc.activeModelForProject).toBeUndefined()
    expect(pc.activeModelForProjectProfileId).toBeUndefined()
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual(
      getProfileModelOptions(profile('b', { model: 'bm' })),
    )
  })

  test('re-selecting the same profile keeps the per-project model', () => {
    seed([profile('a')], { activeProviderProfileId: 'a' })
    setProjectOverride({
      activeProviderProfileId: 'a',
      activeModelForProject: 'am',
      activeModelForProjectProfileId: 'a',
    })
    setActiveProviderProfileForProject('a')
    expect(getCurrentProjectConfig().activeModelForProject).toBe('am')
  })

  test('the cache refresh skips the write when both caches are already empty', () => {
    seed([profile('a', { provider: 'anthropic', model: '' })], { activeProviderProfileId: 'a' })
    setActiveProviderProfile('a')
    // Only the project-config write notifies; the unchanged empty cache adds none.
    expect(countWrites(() => setActiveProviderProfileForProject('a'))).toBe(1)
    // Same project id (no project write) and still nothing to refresh.
    expect(countWrites(() => setActiveProviderProfileForProject('a'))).toBe(0)
  })

  test('PINNED: a profile with models rewrites the cache every time, even when unchanged', () => {
    // arraysShallowEqual compares option objects by reference, and
    // getProfileModelOptions builds fresh ones on each call, so the diff check
    // never matches for a non-empty model list.
    seed([profile('a', { model: 'm' })], { activeProviderProfileId: 'a' })
    setActiveProviderProfileForProject('a')
    expect(countWrites(() => setActiveProviderProfileForProject('a'))).toBe(1)
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual(
      getProfileModelOptions(profile('a', { model: 'm' })),
    )
  })
})

describe('stripProjectProviderPointers', () => {
  test('undefined projects pass through', () => {
    expect(stripProjectProviderPointers(undefined, () => true)).toEqual({ projects: undefined, stripped: [] })
  })

  test('no match returns the same reference', () => {
    const projects = { '/p': { activeProviderProfileId: 'keep' } as ProjectConfig, '/q': {} as ProjectConfig }
    const result = stripProjectProviderPointers(projects, id => id === 'drop')
    expect(result.projects).toBe(projects)
    expect(result.stripped).toEqual([])
  })

  test('strips the id and its paired model from every matching project and reports them', () => {
    const projects = {
      '/a': {
        activeProviderProfileId: 'drop',
        activeModelForProject: 'am',
        activeModelForProjectProfileId: 'drop',
        allowedTools: ['x'],
      } as ProjectConfig,
      '/b': { activeProviderProfileId: 'drop' } as ProjectConfig,
      '/c': { activeProviderProfileId: 'keep' } as ProjectConfig,
    }
    const result = stripProjectProviderPointers(projects, id => id === 'drop')
    expect(result.projects).toEqual({
      '/a': { allowedTools: ['x'] } as ProjectConfig,
      '/b': {} as ProjectConfig,
      '/c': { activeProviderProfileId: 'keep' } as ProjectConfig,
    })
    expect(result.stripped).toEqual([
      { path: '/a', activeProviderProfileId: 'drop', activeModelForProject: 'am' },
      { path: '/b', activeProviderProfileId: 'drop', activeModelForProject: undefined },
    ])
  })
})

describe('deleteProviderProfile', () => {
  test('an unknown id removes nothing and writes nothing', () => {
    seed([profile('a')], { activeProviderProfileId: 'a' })
    const writes = countWrites(() => {
      expect(deleteProviderProfile('nope')).toEqual({ removed: false, activeProfileId: undefined })
    })
    expect(writes).toBe(0)
  })

  test('deleting the active profile activates the first remaining one and loads its cache', () => {
    seed([profile('a'), profile('b'), profile('c')], {
      activeProviderProfileId: 'a',
      openaiAdditionalModelOptionsCache: [option('a-flat')],
      openaiAdditionalModelOptionsCacheByProfile: { a: [option('a1')], b: [option('b1')] },
    })
    expect(deleteProviderProfile('a')).toEqual({ removed: true, activeProfileId: 'b' })
    const c = getGlobalConfig()
    expect(c.providerProfiles?.map(p => p.id)).toEqual(['b', 'c'])
    expect(c.activeProviderProfileId).toBe('b')
    expect(c.openaiAdditionalModelOptionsCacheByProfile).toEqual({ b: [option('b1')] })
    expect(c.openaiAdditionalModelOptionsCache).toEqual([option('b1')])
  })

  test('deleting a non-active profile keeps the active one', () => {
    seed([profile('a'), profile('b')], { activeProviderProfileId: 'b' })
    expect(deleteProviderProfile('a')).toEqual({ removed: true, activeProfileId: 'b' })
  })

  test('with no stored active id the first remaining profile becomes active', () => {
    seed([profile('a'), profile('b')])
    expect(deleteProviderProfile('b')).toEqual({ removed: true, activeProfileId: 'a' })
  })

  test('deleting the last profile leaves no active id and an empty flat cache', () => {
    seed([profile('a')], { activeProviderProfileId: 'a', openaiAdditionalModelOptionsCache: [option('x')] })
    expect(deleteProviderProfile('a')).toEqual({ removed: true, activeProfileId: undefined })
    expect(getGlobalConfig().activeProviderProfileId).toBeUndefined()
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual([])
  })

  test('strips the deleted id from every project override in the global config', () => {
    seed([profile('a'), profile('b')], {
      activeProviderProfileId: 'b',
      projects: {
        '/one': { activeProviderProfileId: 'a', activeModelForProject: 'am' } as ProjectConfig,
        '/two': { activeProviderProfileId: 'b' } as ProjectConfig,
      },
    })
    deleteProviderProfile('a')
    expect(getGlobalConfig().projects).toEqual({
      '/one': {} as ProjectConfig,
      '/two': { activeProviderProfileId: 'b' } as ProjectConfig,
    })
  })
})

describe('OpenAI model-options cache accessors', () => {
  test('get: no active profile reads the flat cache', () => {
    expect(getActiveOpenAIModelOptionsCache({ openaiAdditionalModelOptionsCache: [option('f')] } as Partial<GlobalConfig> as GlobalConfig)).toEqual([option('f')])
    expect(getActiveOpenAIModelOptionsCache({} as Partial<GlobalConfig> as GlobalConfig)).toEqual([])
  })

  test('get: the active profile entry wins', () => {
    const config = {
      providerProfiles: [profile('a')],
      activeProviderProfileId: 'a',
      openaiAdditionalModelOptionsCache: [option('f')],
      openaiAdditionalModelOptionsCacheByProfile: { a: [option('a1')] },
    } as Partial<GlobalConfig> as GlobalConfig
    expect(getActiveOpenAIModelOptionsCache(config)).toEqual([option('a1')])
  })

  test('get: a legacy config with only the flat cache still reads it', () => {
    const config = {
      providerProfiles: [profile('a')],
      openaiAdditionalModelOptionsCache: [option('legacy')],
    } as Partial<GlobalConfig> as GlobalConfig
    expect(getActiveOpenAIModelOptionsCache(config)).toEqual([option('legacy')])
    expect(getActiveOpenAIModelOptionsCache({ ...config, openaiAdditionalModelOptionsCache: undefined } as Partial<GlobalConfig> as GlobalConfig)).toEqual([])
  })

  test('get: other profiles cached but not the active one gives nothing', () => {
    const config = {
      providerProfiles: [profile('a')],
      openaiAdditionalModelOptionsCache: [option('flat')],
      openaiAdditionalModelOptionsCacheByProfile: { b: [option('b1')] },
    } as Partial<GlobalConfig> as GlobalConfig
    expect(getActiveOpenAIModelOptionsCache(config)).toEqual([])
  })

  test('get: defaults to the live global config', () => {
    seed([profile('a')], { openaiAdditionalModelOptionsCacheByProfile: { a: [option('live')] } })
    expect(getActiveOpenAIModelOptionsCache()).toEqual([option('live')])
  })

  test('set: without an active profile only the flat cache is written', () => {
    setActiveOpenAIModelOptionsCache([option('s')])
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual([option('s')])
    expect(getGlobalConfig().openaiAdditionalModelOptionsCacheByProfile).toEqual({})
  })

  test('set: with an active profile both caches are written', () => {
    seed([profile('a')], { openaiAdditionalModelOptionsCacheByProfile: { b: [option('b1')] } })
    setActiveOpenAIModelOptionsCache([option('s')])
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual([option('s')])
    expect(getGlobalConfig().openaiAdditionalModelOptionsCacheByProfile).toEqual({ b: [option('b1')], a: [option('s')] })
  })

  test('clear: without an active profile empties only the flat cache', () => {
    saveGlobalConfig(c => ({
      ...c,
      openaiAdditionalModelOptionsCache: [option('f')],
      openaiAdditionalModelOptionsCacheByProfile: { z: [option('z')] },
    }))
    clearActiveOpenAIModelOptionsCache()
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual([])
    expect(getGlobalConfig().openaiAdditionalModelOptionsCacheByProfile).toEqual({ z: [option('z')] })
  })

  test('clear: with an active profile drops its entry and the flat cache', () => {
    seed([profile('a')], {
      openaiAdditionalModelOptionsCache: [option('f')],
      openaiAdditionalModelOptionsCacheByProfile: { a: [option('a1')], b: [option('b1')] },
    })
    clearActiveOpenAIModelOptionsCache()
    expect(getGlobalConfig().openaiAdditionalModelOptionsCache).toEqual([])
    expect(getGlobalConfig().openaiAdditionalModelOptionsCacheByProfile).toEqual({ b: [option('b1')] })
  })
})
