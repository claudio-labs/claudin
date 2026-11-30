import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'

import {
  getGlobalConfig,
  saveGlobalConfig,
  type ProviderProfile,
} from 'src/platform/config/config.js'
import * as codexCredentials from 'src/providers/oauth/codexCredentials.js'
import {
  invalidateActiveProviderCache,
  tryGetActiveProvider,
} from 'src/providers/presets/activeProvider.js'
import {
  DEFAULT_GITHUB_MODELS_API_MODEL,
  DEFAULT_OPENAI_BASE_URL,
  getAdditionalModelOptionsCacheScope,
  getGithubEndpointType,
  getLocalProviderRetryBaseUrls,
  isCodexBaseUrl,
  isKimiCodeBaseUrl,
  isLocalProviderUrl,
  isXaiOAuthBaseUrl,
  isZaiCodingPlanBaseUrl,
  normalizeGithubCopilotModel,
  normalizeGithubModelsApiModel,
  resolveCodexApiCredentials,
  resolveCodexAuthPath,
  resolveProviderRequest,
  shouldAttemptLocalToollessRetry,
  supportsCodexReasoningEffort,
  transportSendsStrictToolSchemas,
} from 'src/providers/presets/providerConfig.js'

describe('supportsCodexReasoningEffort', () => {
  test.each(['gpt-5', 'gpt-5.4', 'gpt-5-mini', 'gpt-5.6-sol', 'gpt-6', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-10.1'])(
    'GPT-5 and later takes an effort: %s',
    model => {
      expect(supportsCodexReasoningEffort(model)).toBe(true)
    },
  )

  test.each(['gpt-4o', 'gpt-4.1', 'gpt-3.5-turbo', 'gpt-5o', 'claude-opus-5-5', 'o3'])(
    'an earlier or unrelated id does not: %s',
    model => {
      expect(supportsCodexReasoningEffort(model)).toBe(false)
    },
  )

  test('the Codex aliases with a default take one, Spark does not', () => {
    expect(supportsCodexReasoningEffort('codexplan')).toBe(true)
    expect(supportsCodexReasoningEffort('gpt-5.3-codex-spark')).toBe(false)
    expect(supportsCodexReasoningEffort('codexspark')).toBe(false)
  })

  test('reads the id under case and a ?reasoning= suffix', () => {
    expect(supportsCodexReasoningEffort(' GPT-6.2-Sol?reasoning=high ')).toBe(true)
  })
})

describe('isXaiOAuthBaseUrl', () => {
  test('exact api.x.ai host matches', () => {
    expect(isXaiOAuthBaseUrl('https://api.x.ai/v1')).toBe(true)
    expect(isXaiOAuthBaseUrl('https://api.x.ai')).toBe(true)
  })

  test('subdomain does NOT match (security: prevent DNS spoof)', () => {
    expect(isXaiOAuthBaseUrl('https://evil.api.x.ai/v1')).toBe(false)
    expect(isXaiOAuthBaseUrl('https://attacker.api.x.ai')).toBe(false)
  })

  test('wrong host does NOT match', () => {
    expect(isXaiOAuthBaseUrl('https://api.openai.com/v1')).toBe(false)
    expect(isXaiOAuthBaseUrl('https://x.ai/v1')).toBe(false)
    expect(isXaiOAuthBaseUrl('https://api.x.ai.evil.com/v1')).toBe(false)
  })

  test('malformed URL returns false', () => {
    expect(isXaiOAuthBaseUrl('not-a-url')).toBe(false)
    expect(isXaiOAuthBaseUrl('')).toBe(false)
    expect(isXaiOAuthBaseUrl(undefined)).toBe(false)
  })
})

describe('isKimiCodeBaseUrl', () => {
  test('exact api.kimi.com host on the /coding path matches', () => {
    expect(isKimiCodeBaseUrl('https://api.kimi.com/coding/v1')).toBe(true)
    expect(isKimiCodeBaseUrl('https://api.kimi.com/coding')).toBe(true)
  })

  test('bare host or non-coding path does NOT match', () => {
    // Aligns with isMoonshotCompatibleBaseUrl (/coding required), so the
    // token-swap + device headers never fire for a non-coding api.kimi.com URL.
    expect(isKimiCodeBaseUrl('https://api.kimi.com')).toBe(false)
    expect(isKimiCodeBaseUrl('https://api.kimi.com/v1')).toBe(false)
  })

  test('subdomain / wrong host does NOT match', () => {
    expect(isKimiCodeBaseUrl('https://evil.api.kimi.com/coding/v1')).toBe(false)
    expect(isKimiCodeBaseUrl('https://api.kimi.com.evil.com/coding/v1')).toBe(false)
    expect(isKimiCodeBaseUrl('https://api.moonshot.ai/v1')).toBe(false)
  })

  test('malformed URL returns false', () => {
    expect(isKimiCodeBaseUrl('not-a-url')).toBe(false)
    expect(isKimiCodeBaseUrl('')).toBe(false)
    expect(isKimiCodeBaseUrl(undefined)).toBe(false)
  })
})

describe('isZaiCodingPlanBaseUrl', () => {
  test('exact api.z.ai host on the /api/coding path matches', () => {
    expect(isZaiCodingPlanBaseUrl('https://api.z.ai/api/coding/paas/v4')).toBe(true)
  })

  test('the pay-as-you-go path, a look-alike host or a bad URL does NOT match', () => {
    expect(isZaiCodingPlanBaseUrl('https://api.z.ai/api/paas/v4')).toBe(false)
    expect(isZaiCodingPlanBaseUrl('https://evil.api.z.ai/api/coding/paas/v4')).toBe(false)
    expect(isZaiCodingPlanBaseUrl('https://open.bigmodel.cn/api/coding/paas/v4')).toBe(false)
    expect(isZaiCodingPlanBaseUrl('not-a-url')).toBe(false)
    expect(isZaiCodingPlanBaseUrl(undefined)).toBe(false)
  })
})

describe('isLocalProviderUrl', () => {
  test.each([
    'http://localhost:11434',
    'http://127.0.0.1:1234/v1',
    'http://127.5.6.7',
    'http://0.0.0.0:8080',
    'http://[::1]:11434',
    'http://my-box.local:8000',
    'http://10.1.2.3',
    'http://172.16.0.1',
    'http://172.31.255.255',
    'http://192.168.1.10',
    'http://[fd12::1]',
    'http://[fe80::1]',
  ])('local: %s', url => {
    expect(isLocalProviderUrl(url)).toBe(true)
  })

  test.each([
    'https://api.openai.com/v1',
    'http://172.15.0.1',
    'http://172.32.0.1',
    'http://8.8.8.8',
    'http://[2001:db8::1]',
    'http://[::2]',
    'not a url',
    '',
    undefined,
  ])('not local: %s', url => {
    expect(isLocalProviderUrl(url)).toBe(false)
  })

  test('PINNED: an RFC 6874 zone id never reaches the %25 strip, because the URL parser rejects it', () => {
    expect(isLocalProviderUrl('http://[fe80::1%25en0]:11434/v1')).toBe(false)
  })
})

describe('getLocalProviderRetryBaseUrls', () => {
  test('a remote URL has no retry candidates', () => {
    expect(getLocalProviderRetryBaseUrls('https://api.openai.com/v1')).toEqual([])
  })

  test('localhost without /v1 tries /v1, then 127.0.0.1 bare and with /v1', () => {
    expect(getLocalProviderRetryBaseUrls('http://localhost:11434')).toEqual([
      'http://localhost:11434/v1',
      'http://127.0.0.1:11434',
      'http://127.0.0.1:11434/v1',
    ])
  })

  test('[::1] retries on 127.0.0.1 too, keeping a non-root path', () => {
    expect(getLocalProviderRetryBaseUrls('http://[::1]:8080/api/')).toEqual([
      'http://[::1]:8080/api/v1',
      'http://127.0.0.1:8080/api',
      'http://127.0.0.1:8080/api/v1',
    ])
  })

  test('an IP already on /v1 (any case) has nothing new to try', () => {
    expect(getLocalProviderRetryBaseUrls('http://127.0.0.1:1234/v1')).toEqual([])
    expect(getLocalProviderRetryBaseUrls('http://192.168.0.2:1234/V1/')).toEqual([])
  })

  test('query and hash are dropped from candidates', () => {
    expect(getLocalProviderRetryBaseUrls('http://10.0.0.5:9000/x?q=1#h')).toEqual(['http://10.0.0.5:9000/x/v1'])
  })
})

describe('shouldAttemptLocalToollessRetry', () => {
  test('needs tools, a local URL, and an Ollama-looking endpoint', () => {
    expect(shouldAttemptLocalToollessRetry({ baseUrl: 'http://localhost:11434/v1', hasTools: false })).toBe(false)
    expect(shouldAttemptLocalToollessRetry({ baseUrl: 'https://ollama.example.com/v1', hasTools: true })).toBe(false)
    expect(shouldAttemptLocalToollessRetry({ baseUrl: 'http://localhost:11434/v1', hasTools: true })).toBe(true)
    expect(shouldAttemptLocalToollessRetry({ baseUrl: 'http://ollama.local:8080/v1', hasTools: true })).toBe(true)
    expect(shouldAttemptLocalToollessRetry({ baseUrl: 'http://127.0.0.1:8080/ollama/v1', hasTools: true })).toBe(true)
    expect(shouldAttemptLocalToollessRetry({ baseUrl: 'http://localhost:1234/v1', hasTools: true })).toBe(false)
  })
})

describe('isCodexBaseUrl', () => {
  test('exact chatgpt.com host and /backend-api/codex path, trailing slashes ignored', () => {
    expect(isCodexBaseUrl('https://chatgpt.com/backend-api/codex')).toBe(true)
    expect(isCodexBaseUrl('https://chatgpt.com/backend-api/codex//')).toBe(true)
    expect(isCodexBaseUrl('https://chatgpt.com/backend-api')).toBe(false)
    expect(isCodexBaseUrl('https://evil.chatgpt.com/backend-api/codex')).toBe(false)
    expect(isCodexBaseUrl('::nope')).toBe(false)
    expect(isCodexBaseUrl(undefined)).toBe(false)
  })
})

describe('GitHub model and endpoint normalization', () => {
  test('getGithubEndpointType classifies hosts, defaulting to copilot', () => {
    expect(getGithubEndpointType(undefined)).toBe('copilot')
    expect(getGithubEndpointType('https://api.githubcopilot.com')).toBe('copilot')
    expect(getGithubEndpointType('https://api.business.githubcopilot.com')).toBe('copilot')
    expect(getGithubEndpointType('https://copilot-api.ghe.example.com')).toBe('copilot')
    expect(getGithubEndpointType('https://models.github.ai/inference')).toBe('models')
    expect(getGithubEndpointType('https://eu.github.ai')).toBe('models')
    expect(getGithubEndpointType('https://proxy.example.com/v1')).toBe('custom')
    expect(getGithubEndpointType('not a url')).toBe('copilot')
  })

  test('normalizeGithubCopilotModel strips the github: prefix, a vendor prefix and the query', () => {
    expect(normalizeGithubCopilotModel('github:openai/gpt-4.1?reasoning=high')).toBe('gpt-4.1')
    expect(normalizeGithubCopilotModel('github:copilot')).toBe(DEFAULT_GITHUB_MODELS_API_MODEL)
    expect(normalizeGithubCopilotModel('github:')).toBe(DEFAULT_GITHUB_MODELS_API_MODEL)
    expect(normalizeGithubCopilotModel(' COPILOT ')).toBe(DEFAULT_GITHUB_MODELS_API_MODEL)
    expect(normalizeGithubCopilotModel('claude-sonnet-4')).toBe('claude-sonnet-4')
  })

  test('normalizeGithubModelsApiModel keeps the vendor prefix', () => {
    expect(normalizeGithubModelsApiModel('github:openai/gpt-4.1')).toBe('openai/gpt-4.1')
    expect(normalizeGithubModelsApiModel('copilot')).toBe(DEFAULT_GITHUB_MODELS_API_MODEL)
    expect(normalizeGithubModelsApiModel('')).toBe(DEFAULT_GITHUB_MODELS_API_MODEL)
  })
})

describe('when the active-provider lookup throws', () => {
  // A hand-edited config with a non-string profile id makes the real resolver
  // throw a TypeError (providerProfiles trimValue calls .trim() on it), which
  // tryGetActiveProvider rethrows. providerConfig swallows it as "no profile".
  let tempHome: string
  let savedProfiles: ProviderProfile[] | undefined
  let savedActiveId: string | undefined

  beforeEach(() => {
    tempHome = mkdtempSync(join(os.tmpdir(), 'claudin-providerconfig-home-'))
    spyOn(os, 'homedir').mockReturnValue(tempHome)
    const c = getGlobalConfig()
    savedProfiles = c.providerProfiles
    savedActiveId = c.activeProviderProfileId
    saveGlobalConfig(current => ({
      ...current,
      providerProfiles: [
        { id: 42, name: 'Broken', provider: 'openai', baseUrl: 'https://x', model: 'm' } as unknown as ProviderProfile,
      ],
      activeProviderProfileId: undefined,
    }))
    invalidateActiveProviderCache()
  })

  afterEach(() => {
    mock.restore()
    saveGlobalConfig(current => ({
      ...current,
      providerProfiles: savedProfiles ?? [],
      activeProviderProfileId: savedActiveId,
    }))
    invalidateActiveProviderCache()
    rmSync(tempHome, { recursive: true, force: true })
  })

  test('the resolver really throws for this config', () => {
    expect(() => tryGetActiveProvider()).toThrow(TypeError)
  })

  test('resolveProviderRequest treats it as no profile', () => {
    expect(resolveProviderRequest()).toEqual({
      transport: 'chat_completions',
      requestedModel: 'gpt-4o',
      resolvedModel: 'gpt-4o',
      baseUrl: DEFAULT_OPENAI_BASE_URL,
      reasoning: undefined,
    })
    expect(transportSendsStrictToolSchemas('gpt-4o')).toBe(false)
  })

  test('the cache scope reads as first-party', () => {
    expect(getAdditionalModelOptionsCacheScope()).toBe('firstParty')
  })

  test('resolveCodexAuthPath falls through to ~/.codex/auth.json', () => {
    expect(resolveCodexAuthPath({})).toBe(join(tempHome, '.codex', 'auth.json'))
  })
})

describe('resolveCodexApiCredentials with secure-storage credentials', () => {
  let tempHome: string
  const NO_PROFILE = {}

  beforeEach(() => {
    tempHome = mkdtempSync(join(os.tmpdir(), 'claudin-providerconfig-codex-'))
    // The default auth.json lookup must never reach the real home directory.
    spyOn(os, 'homedir').mockReturnValue(tempHome)
  })

  afterEach(() => {
    mock.restore()
    rmSync(tempHome, { recursive: true, force: true })
  })

  function stored(blob: Partial<codexCredentials.CodexCredentialBlob> | undefined): void {
    spyOn(codexCredentials, 'readCodexCredentials').mockReturnValue(
      blob as codexCredentials.CodexCredentialBlob | undefined,
    )
  }

  function writeDefaultAuthJson(content: Record<string, unknown>): string {
    const dir = join(tempHome, '.codex')
    mkdirSync(dir, { recursive: true })
    const path = join(dir, 'auth.json')
    writeFileSync(path, `${JSON.stringify(content)}\n`)
    return path
  }

  test('a stored token with an account id is used as is', () => {
    stored({ accessToken: 'stored-token', accountId: 'acct-stored' })
    expect(resolveCodexApiCredentials({}, NO_PROFILE)).toEqual({
      apiKey: 'stored-token',
      accountId: 'acct-stored',
      source: 'secure-storage',
    })
  })

  test('an env account id overrides the stored one', () => {
    stored({ accessToken: 'stored-token', accountId: 'acct-stored' })
    expect(resolveCodexApiCredentials({ CHATGPT_ACCOUNT_ID: 'acct-env' }, NO_PROFILE).accountId).toBe('acct-env')
  })

  test('a stored token without an account id and no default auth.json stays on secure storage', () => {
    stored({ accessToken: 'stored-token' })
    expect(resolveCodexApiCredentials({}, NO_PROFILE)).toEqual({
      apiKey: 'stored-token',
      accountId: undefined,
      source: 'secure-storage',
    })
  })

  test('a stored token without an account id prefers a usable default auth.json', () => {
    stored({ accessToken: 'stored-token' })
    const path = writeDefaultAuthJson({ tokens: { access_token: 'file-token', account_id: 'acct-file' } })
    expect(resolveCodexApiCredentials({}, NO_PROFILE)).toEqual({
      apiKey: 'file-token',
      accountId: 'acct-file',
      authPath: path,
      source: 'auth.json',
    })
  })

  test('a cooling-down stored token falls back to auth.json, keeping the stored account id', () => {
    stored({ accessToken: 'stored-token', accountId: 'acct-stored', lastRefreshFailureAt: Date.now() })
    const path = writeDefaultAuthJson({ access_token: 'file-token' })
    expect(resolveCodexApiCredentials({}, NO_PROFILE)).toEqual({
      apiKey: 'file-token',
      accountId: 'acct-stored',
      authPath: path,
      source: 'auth.json',
    })
  })

  test('an auth.json without a token leaves the stored credentials in place', () => {
    stored({ accessToken: 'stored-token' })
    writeDefaultAuthJson({ id_token: 'not-a-bearer' })
    expect(resolveCodexApiCredentials({}, NO_PROFILE).source).toBe('secure-storage')
  })

  test('an unreadable auth.json is treated as missing', () => {
    stored({ accessToken: 'stored-token' })
    const dir = join(tempHome, '.codex')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'auth.json'), '{not json\n')
    expect(resolveCodexApiCredentials({}, NO_PROFILE).source).toBe('secure-storage')
  })

  test('no stored token reads the default auth.json, or reports none with its path', () => {
    stored(undefined)
    expect(resolveCodexApiCredentials({}, NO_PROFILE)).toEqual({
      apiKey: '',
      authPath: join(tempHome, '.codex', 'auth.json'),
      source: 'none',
    })
    const path = writeDefaultAuthJson({ openaiApiKey: 'file-key', accountId: 'acct-file' })
    expect(resolveCodexApiCredentials({}, NO_PROFILE)).toEqual({
      apiKey: 'file-key',
      accountId: 'acct-file',
      authPath: path,
      source: 'auth.json',
    })
  })
})
