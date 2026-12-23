import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  resetGlobalConfigForTests,
  saveGlobalConfig,
  type ProviderProfile,
} from 'src/platform/config/config.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import {
  createMemorySecureStorage,
  storedLogins,
} from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import { DEFAULT_CODEX_BASE_URL } from 'src/providers/presets/providerConfig.js'
import {
  getProviderValidationError,
  shouldExitForStartupProviderValidationError,
  validateProviderEnvForStartupOrExit,
} from 'src/providers/presets/providerValidation.js'

// The profile goes through the real resolver: the global config, then the
// active-provider cache, both put back after each test.
function useProfile(profile: ProviderProfile): void {
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: [profile],
    activeProviderProfileId: profile.id,
  }))
  invalidateActiveProviderCache()
}

const ENV_KEYS = [
  'CLAUDIN_SIMPLE',
  'CODEX_API_KEY',
  'CODEX_ACCOUNT_ID',
  'CHATGPT_ACCOUNT_ID',
  'CODEX_AUTH_JSON_PATH',
  'CODEX_HOME',
] as const
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}

beforeAll(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
})

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  // Codex and Antigravity credentials are read from secure storage; never the developer's.
  _setSecureStorageForTesting(createMemorySecureStorage())
  resetGlobalConfigForTests()
  invalidateActiveProviderCache()
})

afterEach(() => {
  _setSecureStorageForTesting(null)
  resetGlobalConfigForTests()
  invalidateActiveProviderCache()
})

afterAll(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

const GEMINI_COMPAT: ProviderProfile = {
  id: 'g',
  name: 'Gemini',
  provider: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  model: 'gemini-2.0-flash',
}

test('no active profile → nothing to validate', async () => {
  await expect(getProviderValidationError()).resolves.toBeNull()
})

describe('Gemini', () => {
  test('accepts API-key Gemini profile', async () => {
    useProfile({ ...GEMINI_COMPAT, apiKey: 'gem-key' })
    await expect(getProviderValidationError()).resolves.toBeNull()
  })

  test('accepts ADC credentials for Gemini auth', async () => {
    useProfile(GEMINI_COMPAT)
    await expect(
      getProviderValidationError(process.env, {
        resolveGeminiCredential: async () => ({
          kind: 'adc',
          credential: 'adc-token',
          projectId: 'adc-project',
        }),
      }),
    ).resolves.toBeNull()
  })

  test('errors when Gemini profile has no resolvable credential', async () => {
    useProfile(GEMINI_COMPAT)
    await expect(
      getProviderValidationError(process.env, {
        resolveGeminiCredential: async () => ({ kind: 'none' }),
      }),
    ).resolves.toBe(
      'Configure Gemini auth via /provider — pick API key, access token, or rely on Google ADC.',
    )
  })
})

describe('Antigravity', () => {
  const ANTIGRAVITY: ProviderProfile = {
    id: 'ag',
    name: 'Google Antigravity',
    provider: 'gemini',
    baseUrl: 'https://daily-cloudcode-pa.googleapis.com/v1internal',
    model: 'gemini-4-hydrogen',
    apiKey: '',
  }
  const noGeminiCredential = async (): Promise<never> => {
    throw new Error('an Antigravity profile must not resolve a Gemini API credential')
  }

  test('signed in → valid, without asking for a Gemini key or ADC', async () => {
    useProfile(ANTIGRAVITY)
    await expect(
      getProviderValidationError(process.env, {
        resolveGeminiCredential: noGeminiCredential,
        readAntigravityCredentials: async () => ({ profileId: 'p1', accessToken: 'a', refreshToken: 'r' }),
      }),
    ).resolves.toBeNull()
  })

  test('not signed in → how to sign in', async () => {
    useProfile(ANTIGRAVITY)
    await expect(
      getProviderValidationError(process.env, {
        resolveGeminiCredential: noGeminiCredential,
        readAntigravityCredentials: async () => undefined,
      }),
    ).resolves.toBe('Sign in to Antigravity via /provider: Google → Sign in with Google (Antigravity).')
  })

  test('the default reader is the stored login', async () => {
    useProfile(ANTIGRAVITY)
    await expect(getProviderValidationError()).resolves.toContain('Sign in to Antigravity')
    _setSecureStorageForTesting(createMemorySecureStorage(storedLogins({ antigravity: { accessToken: 'a' } })))
    await expect(getProviderValidationError()).resolves.toBeNull()
  })

  test('a Gemini API profile still takes the Gemini credential path', async () => {
    useProfile(GEMINI_COMPAT)
    let antigravityRead = false
    await expect(
      getProviderValidationError(process.env, {
        resolveGeminiCredential: async () => ({ kind: 'none' }),
        readAntigravityCredentials: async () => {
          antigravityRead = true
          return { profileId: 'p1', accessToken: 'a' }
        },
      }),
    ).resolves.toContain('Configure Gemini auth')
    expect(antigravityRead).toBe(false)
  })
})

describe('GitHub Copilot', () => {
  function copilot(token: string, baseUrl = 'https://api.githubcopilot.com'): ProviderProfile {
    return { id: 'gh', name: 'Copilot', provider: 'openai', baseUrl, model: 'gpt-4o', extras: { githubToken: token } }
  }
  function jwt(payload: string): string {
    const part = (text: string) => Buffer.from(text).toString('base64url')
    return `${part('{"alg":"none"}')}.${part(payload)}.sig`
  }
  const nowSec = () => Math.floor(Date.now() / 1000)
  const EXPIRED = 'GitHub Copilot token has expired.\nRun /provider and choose GitHub Copilot.'

  // Pinned as it is: the profile sanitizer drops a blank githubToken, so the
  // profile resolves as OpenAI-compatible and the Copilot "authentication
  // required" branch cannot be reached from a saved profile.
  test('a blank token is dropped: the profile is OpenAI-compatible and needs a key', async () => {
    useProfile(copilot('   '))
    await expect(getProviderValidationError()).resolves.toBe(
      'API key required for the active /provider profile. Run /provider to set it.',
    )
    useProfile({ ...copilot('  '), apiKey: 'opaque-token' })
    await expect(getProviderValidationError()).resolves.toBeNull()
  })

  test('a PAT is expired for Copilot but valid for GitHub Models', async () => {
    useProfile(copilot('ghp_abc'))
    await expect(getProviderValidationError()).resolves.toBe(EXPIRED)
    useProfile(copilot('github_pat_abc', 'https://models.github.ai/inference'))
    await expect(getProviderValidationError()).resolves.toBeNull()
  })

  test('an exp= field decides by the clock', async () => {
    useProfile(copilot(`tid=1;exp=${nowSec() - 60};sku=x`))
    await expect(getProviderValidationError()).resolves.toBe(EXPIRED)
    useProfile(copilot(`tid=1;exp=${nowSec() + 3600};sku=x`))
    await expect(getProviderValidationError()).resolves.toBeNull()
  })

  test('a JWT decides by its exp claim', async () => {
    useProfile(copilot(jwt(JSON.stringify({ exp: nowSec() - 60 }))))
    await expect(getProviderValidationError()).resolves.toBe(EXPIRED)
    useProfile(copilot(jwt(JSON.stringify({ exp: nowSec() + 3600 }))))
    await expect(getProviderValidationError()).resolves.toBeNull()
    useProfile(copilot(jwt(JSON.stringify({ sub: 'no-exp' }))))
    await expect(getProviderValidationError()).resolves.toBeNull()
  })

  test('a JWT-shaped token whose payload is not JSON is invalid', async () => {
    useProfile(copilot(jwt('not json')))
    await expect(getProviderValidationError()).resolves.toBe(
      'GitHub Copilot token is invalid or corrupted.\nRun /provider and choose GitHub Copilot.',
    )
  })

  test('an opaque token is accepted', async () => {
    useProfile(copilot('gho-like-opaque-token'))
    await expect(getProviderValidationError()).resolves.toBeNull()
  })
})

describe('other transports', () => {
  test('a native transport (Anthropic) is not validated here', async () => {
    useProfile({ id: 'a', name: 'Anthropic', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-6' })
    await expect(getProviderValidationError()).resolves.toBeNull()
  })

  test('reports missing API key for non-local OpenAI-compat profile', async () => {
    useProfile({ id: 'o', name: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' })
    const message = await getProviderValidationError()
    expect(message).toContain('API key required for the active /provider profile')
  })

  test('a local OpenAI-compat server needs no key; a real key passes', async () => {
    useProfile({ id: 'l', name: 'Ollama', provider: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama3' })
    await expect(getProviderValidationError()).resolves.toBeNull()
    useProfile({ id: 'o', name: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'sk-x' })
    await expect(getProviderValidationError()).resolves.toBeNull()
  })

  test('the SUA_CHAVE placeholder is refused', async () => {
    useProfile({ id: 'o', name: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', apiKey: 'SUA_CHAVE' })
    await expect(getProviderValidationError()).resolves.toContain('placeholder value SUA_CHAVE detected')
  })
})

describe('Codex', () => {
  const CODEX: ProviderProfile = { id: 'c', name: 'Codex', provider: 'openai', baseUrl: DEFAULT_CODEX_BASE_URL, model: 'gpt-5-codex' }
  const missingAuthPath = '/nonexistent/claudin-test/codex/auth.json'

  test('an API key with an account id → valid', async () => {
    process.env.CODEX_API_KEY = 'codex-key'
    process.env.CODEX_ACCOUNT_ID = 'acct-1'
    useProfile(CODEX)
    await expect(getProviderValidationError()).resolves.toBeNull()
  })

  test('an API key without an account id → re-login', async () => {
    process.env.CODEX_API_KEY = 'codex-key'
    useProfile(CODEX)
    await expect(getProviderValidationError()).resolves.toBe(
      'Codex auth is missing chatgpt_account_id. Re-login with Codex OAuth via /provider, or import an auth.json with chatgpt_account_id.',
    )
  })

  test('no credentials → where to put them, naming the auth.json path', async () => {
    process.env.CODEX_AUTH_JSON_PATH = missingAuthPath
    useProfile(CODEX)
    const message = await getProviderValidationError()
    expect(message).toStartWith('Codex auth is required for ')
    expect(message).toContain(`, choose Codex OAuth in /provider or put auth.json at ${missingAuthPath}.`)
  })

  test('in bare mode the OAuth hint is left out', async () => {
    process.env.CODEX_AUTH_JSON_PATH = missingAuthPath
    process.env.CLAUDIN_SIMPLE = '1'
    useProfile(CODEX)
    const message = await getProviderValidationError()
    expect(message).not.toContain('Codex OAuth')
    expect(message).toContain(`Configure it via /provider or put auth.json at ${missingAuthPath}.`)
  })
})

describe('startup', () => {
  test('startup provider validation allows interactive recovery', () => {
    expect(shouldExitForStartupProviderValidationError({ args: [], stdoutIsTTY: true })).toBe(false)
  })

  test('startup provider validation stays strict for non-interactive launches', () => {
    expect(shouldExitForStartupProviderValidationError({ args: ['-p', 'hello'], stdoutIsTTY: true })).toBe(true)
    expect(shouldExitForStartupProviderValidationError({ args: ['--print', 'hello'], stdoutIsTTY: true })).toBe(true)
    expect(shouldExitForStartupProviderValidationError({ args: ['--init-only'], stdoutIsTTY: true })).toBe(true)
    expect(shouldExitForStartupProviderValidationError({ args: [], stdoutIsTTY: false })).toBe(true)
    expect(
      shouldExitForStartupProviderValidationError({ args: ['--sdk-url', 'ws://127.0.0.1:3000'], stdoutIsTTY: true }),
    ).toBe(true)
    expect(
      shouldExitForStartupProviderValidationError({ args: ['--sdk-url=ws://127.0.0.1:3000'], stdoutIsTTY: true }),
    ).toBe(true)
  })

  describe('validateProviderEnvForStartupOrExit', () => {
    const spies: Array<{ mockRestore: () => void }> = []
    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore()
    })
    function capture() {
      const errors: string[] = []
      const exits: Array<number | undefined> = []
      spies.push(
        spyOn(console, 'error').mockImplementation((message?: unknown) => {
          errors.push(String(message))
        }),
        spyOn(process, 'exit').mockImplementation(((code?: number) => {
          exits.push(code)
        }) as typeof process.exit),
      )
      return { errors, exits }
    }
    const OPENAI_NO_KEY: ProviderProfile = {
      id: 'o',
      name: 'OpenAI',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
    }

    test('a valid configuration says nothing', async () => {
      const seen = capture()
      await validateProviderEnvForStartupOrExit(process.env, { args: ['-p'], stdoutIsTTY: false })
      expect(seen).toEqual({ errors: [], exits: [] })
    })

    test('a non-interactive launch prints the error and exits 1', async () => {
      useProfile(OPENAI_NO_KEY)
      const seen = capture()
      await validateProviderEnvForStartupOrExit(process.env, { args: ['-p', 'hi'], stdoutIsTTY: true })
      expect(seen.exits).toEqual([1])
      expect(seen.errors[0]).toContain('API key required for the active /provider profile')
    })

    test('an interactive launch warns and keeps starting', async () => {
      useProfile(OPENAI_NO_KEY)
      const seen = capture()
      await validateProviderEnvForStartupOrExit(process.env, { args: [], stdoutIsTTY: true })
      expect(seen.exits).toEqual([])
      expect(seen.errors).toHaveLength(1)
      expect(seen.errors[0]).toStartWith('Warning: provider configuration is incomplete.\nAPI key required')
      expect(seen.errors[0]).toContain('Claudin will continue starting so you can run /provider')
    })
  })
})
