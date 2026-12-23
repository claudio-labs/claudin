import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ZaiDoctorDeps } from 'src/commands/provider/doctor.js'
import type { ResolvedProvider } from 'src/providers/presets/activeProvider.js'
import { storedLogins } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'

// Capture real modules first so the mock spreads carry every export. Following
// CLAUDE.md mock.module rules — never narrow the namespace shape and restore
// at teardown so the mocks don't bleed into later test files. We snapshot the
// genuine exports into plain objects so the restore in afterAll cannot pick
// up our own overrides through live bindings.
const realActiveProviderNS = { ...(await import('src/providers/presets/activeProvider.js')) }
const realGeminiAuthNS = { ...(await import('src/providers/oauth/geminiAuth.js')) }
const realProviderDiscoveryNS = { ...(await import('src/providers/presets/providerDiscovery.js')) }
const realModelNS = { ...(await import('src/providers/model/model.js')) }
const realSideQueryNS = { ...(await import('src/agent/sideQuery.js')) }

const realActiveProvider = { ...realActiveProviderNS }
const realGeminiAuth = { ...realGeminiAuthNS }
const realProviderDiscovery = { ...realProviderDiscoveryNS }
const realModel = { ...realModelNS }
const realSideQuery = { ...realSideQueryNS }

type DoctorMockState = {
  activeProvider: ResolvedProvider | null
  geminiKind: 'api-key' | 'access-token' | 'adc' | 'none'
  ollamaState: 'ready' | 'unreachable' | 'no_models' | 'generation_failed'
  mainLoopModel: string
  probeOk: boolean
}

const state: DoctorMockState = {
  activeProvider: null,
  geminiKind: 'api-key',
  ollamaState: 'ready',
  mainLoopModel: 'gpt-5.4',
  probeOk: true,
}

const fakeProbeMessage = {
  id: 'msg_probe',
  type: 'message',
  role: 'assistant',
  model: 'probe',
  content: state.probeOk
    ? [
        {
          type: 'tool_use',
          id: 'toolu_p',
          name: 'classify_result',
          input: { thinking: 'benign', shouldBlock: false, reason: 'probe' },
        },
      ]
    : [{ type: 'text', text: 'ok' }],
  stop_reason: 'tool_use',
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
}

const sideQueryMock = async () => ({
  ...fakeProbeMessage,
  content: state.probeOk
    ? [
        {
          type: 'tool_use',
          id: 'toolu_p',
          name: 'classify_result',
          input: { thinking: 'benign', shouldBlock: false, reason: 'probe' },
        },
      ]
    : [{ type: 'text', text: 'ok' }],
})

mock.module('src/providers/presets/activeProvider.js', () => ({
  ...realActiveProvider,
  tryGetActiveProvider: () => state.activeProvider,
}))

mock.module('src/providers/model/model.js', () => ({
  ...realModel,
  getMainLoopModel: () => state.mainLoopModel,
}))
mock.module('src/providers/model/model.js', () => ({
  ...realModel,
  getMainLoopModel: () => state.mainLoopModel,
}))

// The doctor check probes via sideQuery; without a mock it would hit the real
// API wrapper and fail on build-time MACROs under bun test. Mock both
// specifier forms so the mock survives cross-file mock pre-application.
mock.module('src/agent/sideQuery.js', () => ({
  ...realSideQuery,
  sideQuery: sideQueryMock,
}))
mock.module('src/agent/sideQuery.js', () => ({
  ...realSideQuery,
  sideQuery: sideQueryMock,
}))

mock.module('src/providers/oauth/geminiAuth.js', () => ({
  ...realGeminiAuth,
  resolveGeminiCredential: async () =>
    state.geminiKind === 'none'
      ? { kind: 'none' as const }
      : state.geminiKind === 'api-key'
        ? { kind: 'api-key' as const, credential: 'k' }
        : { kind: state.geminiKind, credential: 'tok' },
}))

mock.module('src/providers/presets/providerDiscovery.js', () => ({
  ...realProviderDiscovery,
  probeOllamaGenerationReadiness: async () => ({
    state: state.ollamaState,
    models: [],
    probeModel: 'llama3.1:8b',
    detail: state.ollamaState === 'generation_failed' ? 'mock failure' : undefined,
  }),
}))

afterAll(() => {
  mock.module('src/providers/presets/activeProvider.js', () => realActiveProvider)
  mock.module('src/providers/oauth/geminiAuth.js', () => realGeminiAuth)
  mock.module('src/providers/presets/providerDiscovery.js', () => realProviderDiscovery)
  mock.module('src/providers/model/model.js', () => realModel)
  mock.module('src/providers/model/model.js', () => realModel)
  mock.module('src/agent/sideQuery.js', () => realSideQuery)
  mock.module('src/agent/sideQuery.js', () => realSideQuery)
})

// The native Gemini model list sends getClaudinUserAgent(), which reads the
// build-time MACRO that bun test does not define (backend.test.ts has the same
// guard); without it the list throws and every Gemini probe reads as offline.
const macroHost = globalThis as { MACRO?: unknown }
let savedMacro: unknown
beforeAll(() => {
  savedMacro = macroHost.MACRO
  macroHost.MACRO = { VERSION: '0.0.0-test' }
})
afterAll(() => {
  if (savedMacro === undefined) delete macroHost.MACRO
  else macroHost.MACRO = savedMacro
})

const { runProviderDoctor } = await import('src/commands/provider/doctor.js')
const { __setClassifierProbeStoreDirForTests } = await import(
  'src/permissions/classifierProbeStore.js'
)

const ORIGINAL_FETCH = globalThis.fetch
function installFetchMock(impl: () => Promise<Response>): void {
  globalThis.fetch = impl as unknown as typeof globalThis.fetch
}

function makeOkResponse(): Response {
  return new Response('{}', {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

function makeStatusResponse(status: number, body = ''): Response {
  return new Response(body, { status })
}

function profile(overrides: Partial<ResolvedProvider>): ResolvedProvider {
  return {
    name: overrides.name ?? 'test-profile',
    transport: overrides.transport ?? 'openai_compat',
    baseUrl: overrides.baseUrl ?? 'https://api.example.com/v1',
    model: overrides.model ?? 'gpt-5.4',
    apiKey: overrides.apiKey,
    extras: overrides.extras,
  }
}

let probeStoreDir: string

beforeEach(() => {
  state.activeProvider = null
  state.geminiKind = 'api-key'
  state.ollamaState = 'ready'
  state.mainLoopModel = 'gpt-5.4'
  state.probeOk = true
  installFetchMock(async () => makeOkResponse())
  // runProviderDoctor probes non-Claude models and persists the result —
  // point the store at a tmpdir so tests never touch the real ~/.claudin cache.
  probeStoreDir = mkdtempSync(join(tmpdir(), 'doctor-probe-store-'))
  __setClassifierProbeStoreDirForTests(probeStoreDir)
})

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH
  __setClassifierProbeStoreDirForTests(undefined)
  rmSync(probeStoreDir, { recursive: true, force: true })
})

describe('runProviderDoctor — no active profile', () => {
  test('returns the explicit no-profile message', async () => {
    state.activeProvider = null
    const out = await runProviderDoctor()
    expect(out).toContain('No active /provider profile')
    expect(out).toContain('/provider')
  })
})

describe('runProviderDoctor — transport branches', () => {
  test('anthropic transport reports profile + reachability', async () => {
    state.activeProvider = profile({
      transport: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-ant',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('Active profile transport: anthropic')
    expect(out).toContain('Anthropic API key')
    expect(out).toContain('[OK] Reachability')
  })

  test('anthropic transport without api key falls back to OAuth message', async () => {
    state.activeProvider = profile({
      transport: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-4-6',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('relying on OAuth/login')
  })

  test('gemini transport reports auth + models endpoint', async () => {
    state.activeProvider = profile({
      transport: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-3-flash-preview',
    })
    state.geminiKind = 'api-key'
    const out = await runProviderDoctor()
    expect(out).toContain('Active profile transport: gemini')
    expect(out).toContain('Gemini auth')
    expect(out).toContain('kind=api-key')
    expect(out).toContain('Models endpoint')
  })

  test('native gemini: names the wire and lists models with the API key header', async () => {
    state.activeProvider = profile({
      transport: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3-flash-preview',
      apiKey: 'AIza-k',
    })
    state.geminiKind = 'api-key'
    const seen: Array<Record<string, string>> = []
    installFetchMock(async (...args: unknown[]) => {
      seen.push(((args[1] as RequestInit | undefined)?.headers ?? {}) as Record<string, string>)
      return Response.json({
        models: [{ name: 'models/gemini-3-flash-preview', supportedGenerationMethods: ['generateContent'] }],
      })
    })
    const out = await runProviderDoctor()
    expect(out).toContain('Gemini wire')
    expect(out).toContain('native API (generateContent)')
    expect(out).toContain('[OK] Models endpoint')
    expect(seen[0]?.['x-goog-api-key']).toBe('AIza-k')
  })

  test('gemini on Vertex: names the project and region, no model probe', async () => {
    state.activeProvider = profile({
      transport: 'gemini',
      baseUrl: 'https://aiplatform.googleapis.com',
      model: 'gemini-3-flash-preview',
      extras: { gcpProject: 'my-proj', gcpRegion: 'global' },
    })
    state.geminiKind = 'adc'
    const out = await runProviderDoctor()
    expect(out).toContain('native API (generateContent)')
    expect(out).toContain('project my-proj, region global')
    expect(out).not.toContain('Models endpoint')
  })

  test('gemini transport with no credentials surfaces FAIL', async () => {
    state.activeProvider = profile({
      transport: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      model: 'gemini-3-flash-preview',
    })
    state.geminiKind = 'none'
    const out = await runProviderDoctor()
    expect(out).toContain('[FAIL] Gemini auth')
  })

  test('mistral transport reaches the models endpoint', async () => {
    state.activeProvider = profile({
      transport: 'mistral',
      baseUrl: 'https://api.mistral.ai/v1',
      model: 'devstral-latest',
      apiKey: 'sk-m',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('Active profile transport: mistral')
    expect(out).toContain('[OK] Models endpoint')
  })

  test('github_copilot transport detects token and probes endpoint', async () => {
    state.activeProvider = profile({
      transport: 'github_copilot',
      baseUrl: 'https://api.githubcopilot.com',
      model: 'github:copilot',
      extras: { githubToken: 'ghp_xxx' },
    })
    const out = await runProviderDoctor()
    expect(out).toContain('Active profile transport: github_copilot')
    expect(out).toContain('GitHub Copilot token')
    expect(out).toContain('[OK] GitHub Copilot token')
  })

  test('github_copilot transport without token surfaces FAIL', async () => {
    state.activeProvider = profile({
      transport: 'github_copilot',
      baseUrl: 'https://api.githubcopilot.com',
      model: 'github:copilot',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('[FAIL] GitHub Copilot token')
  })

  test('codex_responses transport reports the resolved model', async () => {
    state.activeProvider = profile({
      transport: 'codex_responses',
      baseUrl: 'https://api.openai.com/v1',
      model: 'codexplan',
      apiKey: 'sk-codex',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('Active profile transport: codex_responses')
    expect(out).toContain('Codex transport')
    expect(out).toContain('codexplan')
  })

  test('openai_compat transport hits the models endpoint by default', async () => {
    state.activeProvider = profile({
      transport: 'openai_compat',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.4',
      apiKey: 'sk-x',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('Active profile transport: openai_compat')
    expect(out).toContain('[OK] Models endpoint')
  })

  test('openai_compat transport routed to ollama probe for localhost:11434', async () => {
    state.activeProvider = profile({
      transport: 'openai_compat',
      baseUrl: 'http://localhost:11434/v1',
      model: 'llama3.1:8b',
    })
    state.ollamaState = 'ready'
    const out = await runProviderDoctor()
    expect(out).toContain('[OK] Ollama generation')
  })

  test('openai_compat transport reports unreachable Ollama backend', async () => {
    state.activeProvider = profile({
      transport: 'openai_compat',
      baseUrl: 'http://localhost:11434/v1',
      model: 'llama3.1:8b',
    })
    state.ollamaState = 'unreachable'
    const out = await runProviderDoctor()
    expect(out).toContain('[FAIL] Ollama reachability')
  })

  test('bedrock transport defers to AWS SDK chains without probing', async () => {
    state.activeProvider = profile({
      transport: 'bedrock',
      baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
      model: 'claude-sonnet-4-6',
      extras: { awsRegion: 'us-east-1' },
    })
    const out = await runProviderDoctor()
    expect(out).toContain('Active profile transport: bedrock')
    expect(out).toContain('Cloud transport')
    expect(out).toContain('AWS/GCP/Azure SDK')
  })

  test('vertex transport defers to GCP SDK chains', async () => {
    state.activeProvider = profile({
      transport: 'vertex',
      baseUrl: 'https://us-central1-aiplatform.googleapis.com',
      model: 'claude-sonnet-4-6',
      extras: { gcpProject: 'p', gcpRegion: 'us-central1' },
    })
    const out = await runProviderDoctor()
    expect(out).toContain('Active profile transport: vertex')
    expect(out).toContain('Cloud transport')
  })

  test('foundry transport defers to Azure SDK chains', async () => {
    state.activeProvider = profile({
      transport: 'foundry',
      baseUrl: 'https://my-foundry.services.ai.azure.com',
      model: 'claude-sonnet-4-6',
      extras: { azureResource: 'my-foundry' },
    })
    const out = await runProviderDoctor()
    expect(out).toContain('Active profile transport: foundry')
    expect(out).toContain('Cloud transport')
  })
})

describe('runProviderDoctor — failure surfaces', () => {
  test('open-ai-compat 401 maps to Auth FAIL', async () => {
    state.activeProvider = profile({
      transport: 'openai_compat',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-5.4',
      apiKey: 'wrong',
    })
    installFetchMock(async () => makeStatusResponse(401, 'unauthorized'))
    const out = await runProviderDoctor()
    expect(out).toContain('[FAIL] Auth')
    expect(out).toContain('check(s) failed')
  })

  test('summary tail reflects all-pass when no FAILs are present', async () => {
    state.activeProvider = profile({
      transport: 'openai_compat',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-5.4',
      apiKey: 'sk-x',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('All checks passed.')
  })
})

// feature('TRANSCRIPT_CLASSIFIER') is false under bun test (folded only at
// build time), so modelSupportsAutoMode needs the test hatch to exercise the
// real name-gate logic.
const { __setAutoModeEnabledForTests } = await import('src/providers/transport/betas.js')

describe('runProviderDoctor — auto mode classifier probe', () => {
  beforeEach(() => {
    __setAutoModeEnabledForTests(true)
  })
  afterEach(() => {
    __setAutoModeEnabledForTests(undefined)
  })

  test('non-Claude model gets a forced tool-choice probe check', async () => {
    state.mainLoopModel = 'gpt-5.4'
    state.activeProvider = profile({
      transport: 'openai_compat',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-5.4',
      apiKey: 'sk-x',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('[OK] Auto mode classifier probe')
    expect(out).toContain('forced tool-choice honored')
  })

  test('failed probe surfaces FAIL with the detail', async () => {
    state.probeOk = false
    state.mainLoopModel = 'gpt-5.4'
    state.activeProvider = profile({
      transport: 'openai_compat',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-5.4',
      apiKey: 'sk-x',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('[FAIL] Auto mode classifier probe')
    expect(out).toContain('no tool_use block')
  })

  test('Claude auto-mode model skips the probe (gated by name)', async () => {
    state.mainLoopModel = 'claude-sonnet-4-6'
    state.activeProvider = profile({
      transport: 'openai_compat',
      baseUrl: 'https://api.example.com/v1',
      model: 'claude-sonnet-4-6',
      apiKey: 'sk-x',
    })
    const out = await runProviderDoctor()
    expect(out).toContain('[OK] Auto mode classifier')
    expect(out).toContain('gated by model name')
    expect(out).not.toContain('Auto mode classifier probe')
  })
})

// ---------------------------------------------------------------------------
// Characterization: branches the suite above does not reach. Credentials go
// through the secure-storage test seam (an in-memory store, never the real
// keychain/libsecret); profile resolution through the in-memory test config.
// ---------------------------------------------------------------------------

const { _setSecureStorageForTesting } = await import('src/platform/secureStorage/index.js')
const { invalidateKimiCredentialCache } = await import('src/providers/oauth/kimiCredentials.js')
const { getGlobalConfig, saveGlobalConfig, saveCurrentProjectConfig, resetProjectConfigForTests } =
  await import('src/platform/config/config.js')
type SecureStorageT = import('src/platform/secureStorage/index.js').SecureStorage
type SecureStorageDataT = import('src/platform/secureStorage/index.js').SecureStorageData

function memoryStorage(initial: SecureStorageDataT): SecureStorageT {
  let data: SecureStorageDataT = { ...initial }
  return {
    name: 'doctor-test-memory',
    read: () => data,
    readAsync: async () => data,
    update: next => {
      data = { ...next }
      return { success: true }
    },
    delete: () => {
      data = {}
      return true
    },
  }
}

type FetchCall = { url: string; headers: Record<string, string> }
type Route = (url: string, call: number) => Response | Promise<Response>

function routeFetch(route: Route): FetchCall[] {
  const calls: FetchCall[] = []
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> })
    return route(url, calls.length)
  }) as unknown as typeof globalThis.fetch
  return calls
}

const FAR_FUTURE = Date.now() + 24 * 60 * 60 * 1000
const savedSimple = process.env.CLAUDIN_SIMPLE

describe('runProviderDoctor — characterization: uncovered branches', () => {
  beforeEach(() => {
    delete process.env.CLAUDIN_SIMPLE
    invalidateKimiCredentialCache()
  })
  afterEach(() => {
    _setSecureStorageForTesting(null)
    invalidateKimiCredentialCache()
    if (savedSimple === undefined) delete process.env.CLAUDIN_SIMPLE
    else process.env.CLAUDIN_SIMPLE = savedSimple
  })

  describe('Ollama readiness states', () => {
    const ollama = () =>
      profile({ transport: 'openai_compat', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1:8b' })

    test('no_models fails with the install hint', async () => {
      state.activeProvider = ollama()
      state.ollamaState = 'no_models'
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] Ollama models — Ollama is running but no models are installed.')
    })

    test('generation_failed names the probe model and the detail', async () => {
      state.activeProvider = ollama()
      state.ollamaState = 'generation_failed'
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] Ollama generation probe — Probe for llama3.1:8b failed. mock failure')
    })

    test('the 11435 port is routed to the Ollama probe too', async () => {
      state.activeProvider = profile({
        transport: 'openai_compat',
        baseUrl: 'http://LOCALHOST:11435/v1',
        model: 'llama3.1:8b',
      })
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] Ollama generation — llama3.1:8b responded.')
    })
  })

  describe('checkOpenAICompat failure shapes', () => {
    test('a non-auth status reports Reachability with the status', async () => {
      state.activeProvider = profile({ transport: 'mistral', baseUrl: 'https://api.mistral.ai/v1/', apiKey: 'k' })
      installFetchMock(async () => makeStatusResponse(502, 'bad gateway'))
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] Reachability — Unexpected status 502 from https://api.mistral.ai/v1.')
    })

    test('403 maps to Auth like 401', async () => {
      state.activeProvider = profile({ transport: 'openai_compat', apiKey: 'k' })
      installFetchMock(async () => makeStatusResponse(403))
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] Auth — https://api.example.com/v1 returned 403. Check API key.')
    })

    test('a thrown fetch reports the error message', async () => {
      state.activeProvider = profile({ transport: 'openai_compat', apiKey: 'k' })
      installFetchMock(async () => {
        throw new Error('ECONNREFUSED')
      })
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] Reachability — Could not reach https://api.example.com/v1: ECONNREFUSED')
    })

    test('a non-Error throw is stringified', async () => {
      state.activeProvider = profile({ transport: 'openai_compat', apiKey: 'k' })
      installFetchMock(async () => {
        throw 'plain string'
      })
      const out = await runProviderDoctor()
      expect(out).toContain('Could not reach https://api.example.com/v1: plain string')
    })

    test('without an api key no Authorization header is sent', async () => {
      state.activeProvider = profile({ transport: 'openai_compat' })
      const calls = routeFetch(() => makeOkResponse())
      await runProviderDoctor()
      expect(calls[0]?.url).toBe('https://api.example.com/v1/models')
      expect(calls[0]?.headers).toEqual({ Accept: 'application/json' })
    })
  })

  describe('anthropic reachability failures', () => {
    const anthropic = () =>
      profile({ transport: 'anthropic', baseUrl: 'https://api.anthropic.com/', model: 'claude-sonnet-4-6', apiKey: 'sk' })

    test('a non-OK status is reported with the status', async () => {
      state.activeProvider = anthropic()
      const calls = routeFetch(() => makeStatusResponse(529, 'overloaded'))
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] Reachability — Unexpected status 529 from Anthropic API.')
      expect(calls[0]?.url).toBe('https://api.anthropic.com/v1/models')
      expect(calls[0]?.headers).toEqual({ 'x-api-key': 'sk', 'anthropic-version': '2023-06-01' })
    })

    test('a network error is reported with its message', async () => {
      state.activeProvider = anthropic()
      installFetchMock(async () => {
        throw new Error('getaddrinfo ENOTFOUND')
      })
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] Reachability — Could not reach Anthropic API: getaddrinfo ENOTFOUND')
    })

    test('a blank api key sends no headers', async () => {
      state.activeProvider = { ...anthropic(), apiKey: '   ' }
      const calls = routeFetch(() => makeOkResponse())
      const out = await runProviderDoctor()
      expect(out).toContain('not set — relying on OAuth/login')
      expect(calls[0]?.headers).toEqual({})
    })
  })

  describe('gemini variants', () => {
    test('native models list failure surfaces the discovery reason', async () => {
      state.activeProvider = profile({
        transport: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-3-flash-preview',
        apiKey: 'AIza-bad',
      })
      installFetchMock(async () => makeStatusResponse(401, 'nope'))
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] Models endpoint — The provider rejected the API key (HTTP 401).')
    })

    test('native models list reports the listed count', async () => {
      state.activeProvider = profile({
        transport: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'gemini-3-flash-preview',
        apiKey: 'AIza-k',
      })
      installFetchMock(async () =>
        Response.json({
          models: [
            { name: 'models/a', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/b', supportedGenerationMethods: ['generateContent'] },
          ],
        }),
      )
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] Models endpoint — 2 models listed.')
    })

    test('the OpenAI-compatible Gemini endpoint names the chat/completions wire', async () => {
      state.activeProvider = profile({
        transport: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        model: 'gemini-3-flash-preview',
      })
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] Gemini wire — OpenAI-compatible endpoint (chat/completions)')
    })

    test('Vertex without extras falls back to ADC project and global region', async () => {
      state.activeProvider = profile({
        transport: 'gemini',
        baseUrl: 'https://aiplatform.googleapis.com',
        model: 'gemini-3-flash-preview',
      })
      state.geminiKind = 'adc'
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] Vertex AI — project (from ADC), region global')
    })
  })

  test('github_copilot falls back to the profile apiKey as the token', async () => {
    state.activeProvider = profile({
      transport: 'github_copilot',
      baseUrl: 'https://api.githubcopilot.com',
      model: 'github:copilot',
      apiKey: 'gho_fromkey',
    })
    const calls = routeFetch(() => makeOkResponse())
    const out = await runProviderDoctor()
    expect(out).toContain('[OK] GitHub Copilot token — present in profile')
    expect(calls[0]?.headers.Authorization).toBe('Bearer gho_fromkey')
  })

  test('an unknown transport reports FAIL', async () => {
    state.activeProvider = profile({
      transport: 'carrier_pigeon' as unknown as ResolvedProvider['transport'],
    })
    const out = await runProviderDoctor()
    expect(out).toContain('[FAIL] Transport — Unknown transport "carrier_pigeon".')
    expect(out).toContain('1 check(s) failed.')
  })

  describe('xAI OAuth profile', () => {
    const xai = () =>
      profile({ transport: 'openai_compat', baseUrl: 'https://api.x.ai/v1/', model: 'grok-4' })

    test('no stored credentials fails with the re-login hint and probes nothing', async () => {
      state.activeProvider = xai()
      _setSecureStorageForTesting(memoryStorage({}))
      const calls = routeFetch(() => makeOkResponse())
      const out = await runProviderDoctor()
      expect(out).toContain(
        '[FAIL] xAI OAuth credentials — No access token stored. Re-run /provider and pick xAI / Grok (OAuth).',
      )
      expect(calls.some(c => c.url.includes('api.x.ai'))).toBe(false)
    })

    test('a fresh token lists models with a Bearer and the xAI user agent', async () => {
      state.activeProvider = xai()
      _setSecureStorageForTesting(memoryStorage(storedLogins({ xai: { accessToken: 'xai-tok', expiresAt: FAR_FUTURE } })))
      const calls = routeFetch(() => Response.json({ data: [{ id: 'a' }, { id: 'b' }] }))
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] xAI /v1/models — OK (2 models)')
      const modelCalls = calls.filter(c => c.url === 'https://api.x.ai/v1/models')
      expect(modelCalls).toHaveLength(2)
      expect(modelCalls[0]?.headers.Authorization).toBe('Bearer xai-tok')
      expect(modelCalls[0]?.headers.Accept).toBe('application/json')
      expect(modelCalls[0]?.headers['User-Agent']).toBeTruthy()
    })

    test('one model is singular', async () => {
      state.activeProvider = xai()
      _setSecureStorageForTesting(memoryStorage(storedLogins({ xai: { accessToken: 'xai-tok', expiresAt: FAR_FUTURE } })))
      routeFetch(() => Response.json({ data: [{ id: 'a' }] }))
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] xAI /v1/models — OK (1 model)\n')
    })

    test('a body without a data array passes with a bare OK', async () => {
      state.activeProvider = xai()
      _setSecureStorageForTesting(memoryStorage(storedLogins({ xai: { accessToken: 'xai-tok', expiresAt: FAR_FUTURE } })))
      routeFetch(() => Response.json({ models: [] }))
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] xAI /v1/models — OK\n')
    })

    test('a failing count fetch still passes with a bare OK', async () => {
      state.activeProvider = xai()
      _setSecureStorageForTesting(memoryStorage(storedLogins({ xai: { accessToken: 'xai-tok', expiresAt: FAR_FUTURE } })))
      routeFetch((url, n) => {
        if (n === 2) throw new Error('second call down')
        return makeOkResponse()
      })
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] xAI /v1/models — OK\n')
    })

    test('401 and 403 say the token may be revoked', async () => {
      for (const status of [401, 403]) {
        state.activeProvider = xai()
        _setSecureStorageForTesting(memoryStorage(storedLogins({ xai: { accessToken: 'xai-tok', expiresAt: FAR_FUTURE } })))
        routeFetch(() => makeStatusResponse(status))
        const out = await runProviderDoctor()
        expect(out).toContain(`[FAIL] xAI /v1/models — Got ${status} — token may be revoked. Re-run /provider.`)
      }
    })

    test('another status is reported as unexpected', async () => {
      state.activeProvider = xai()
      _setSecureStorageForTesting(memoryStorage(storedLogins({ xai: { accessToken: 'xai-tok', expiresAt: FAR_FUTURE } })))
      routeFetch(() => makeStatusResponse(500))
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] xAI /v1/models — Unexpected status 500.')
    })

    test('a network error names api.x.ai', async () => {
      state.activeProvider = xai()
      _setSecureStorageForTesting(memoryStorage(storedLogins({ xai: { accessToken: 'xai-tok', expiresAt: FAR_FUTURE } })))
      routeFetch(() => {
        throw new Error('socket hang up')
      })
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] xAI /v1/models — Could not reach api.x.ai: socket hang up')
    })

    test('a failed refresh is a FAIL but the stored token still probes', async () => {
      state.activeProvider = xai()
      _setSecureStorageForTesting(
        memoryStorage({ ...storedLogins({ xai: { accessToken: 'stale-tok', refreshToken: 'r', expiresAt: Date.now() - 1000 } }) }),
      )
      const calls = routeFetch(url =>
        url.startsWith('https://auth.x.ai/') ? makeStatusResponse(400, '') : Response.json({ data: [] }),
      )
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] xAI OAuth refresh — Refresh failed: xAI token refresh failed with status 400.')
      expect(out).toContain('[OK] xAI /v1/models — OK (0 models)')
      const modelCall = calls.find(c => c.url === 'https://api.x.ai/v1/models')
      expect(modelCall?.headers.Authorization).toBe('Bearer stale-tok')
    })
  })

  describe('Kimi Code OAuth profile', () => {
    const kimi = () =>
      profile({ transport: 'openai_compat', baseUrl: 'https://api.kimi.com/coding/v1', model: 'kimi-for-coding' })

    test('no stored credentials fails with the re-login hint', async () => {
      state.activeProvider = kimi()
      _setSecureStorageForTesting(memoryStorage({}))
      const out = await runProviderDoctor()
      expect(out).toContain(
        '[FAIL] Kimi Code OAuth credentials — No access token stored. Re-run /provider and pick Moonshot AI (OAuth).',
      )
    })

    test('a fresh token lists models with Bearer, UA and the X-Msh device headers', async () => {
      state.activeProvider = kimi()
      _setSecureStorageForTesting(memoryStorage(storedLogins({ kimiCode: { accessToken: 'kimi-tok', expiresAt: FAR_FUTURE } })))
      const calls = routeFetch(() => Response.json({ data: [{ id: 'k1' }, { id: 'k2' }, { id: 'k3' }] }))
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] Kimi Code /v1/models — OK (3 models)')
      const modelCall = calls.find(c => c.url === 'https://api.kimi.com/coding/v1/models')
      expect(modelCall?.headers.Authorization).toBe('Bearer kimi-tok')
      expect(modelCall?.headers['User-Agent']).toBeTruthy()
      expect(modelCall?.headers['X-Msh-Device-Id']).toBeTruthy()
    })

    test('one model is singular, a missing data array is a bare OK', async () => {
      state.activeProvider = kimi()
      _setSecureStorageForTesting(memoryStorage(storedLogins({ kimiCode: { accessToken: 'kimi-tok', expiresAt: FAR_FUTURE } })))
      routeFetch(() => Response.json({ data: [{ id: 'k1' }] }))
      expect(await runProviderDoctor()).toContain('[OK] Kimi Code /v1/models — OK (1 model)\n')

      routeFetch(() => Response.json({}))
      expect(await runProviderDoctor()).toContain('[OK] Kimi Code /v1/models — OK\n')
    })

    test('a failing count fetch still passes with a bare OK', async () => {
      state.activeProvider = kimi()
      _setSecureStorageForTesting(memoryStorage(storedLogins({ kimiCode: { accessToken: 'kimi-tok', expiresAt: FAR_FUTURE } })))
      routeFetch((_url, n) => {
        if (n === 2) throw new Error('down')
        return makeOkResponse()
      })
      expect(await runProviderDoctor()).toContain('[OK] Kimi Code /v1/models — OK\n')
    })

    test('401/403, other status and network errors', async () => {
      _setSecureStorageForTesting(memoryStorage(storedLogins({ kimiCode: { accessToken: 'kimi-tok', expiresAt: FAR_FUTURE } })))
      state.activeProvider = kimi()

      routeFetch(() => makeStatusResponse(403))
      expect(await runProviderDoctor()).toContain(
        '[FAIL] Kimi Code /v1/models — Got 403 — token may be revoked. Re-run /provider.',
      )

      routeFetch(() => makeStatusResponse(418))
      expect(await runProviderDoctor()).toContain('[FAIL] Kimi Code /v1/models — Unexpected status 418.')

      routeFetch(() => {
        throw new Error('ETIMEDOUT')
      })
      expect(await runProviderDoctor()).toContain(
        '[FAIL] Kimi Code /v1/models — Could not reach api.kimi.com: ETIMEDOUT',
      )
    })

    test('a failed refresh is a FAIL but the stored token still probes', async () => {
      state.activeProvider = kimi()
      _setSecureStorageForTesting(
        memoryStorage({ ...storedLogins({ kimiCode: { accessToken: 'stale-kimi', refreshToken: 'r', expiresAt: Date.now() - 1000 } }) }),
      )
      const calls = routeFetch(url =>
        url.startsWith('https://auth.kimi.com/') ? makeStatusResponse(500, '') : makeOkResponse(),
      )
      const out = await runProviderDoctor()
      expect(out).toContain('[FAIL] Kimi Code OAuth refresh — Refresh failed:')
      expect(out).toContain('[OK] Kimi Code /v1/models — OK\n')
      expect(calls.find(c => c.url.endsWith('/coding/v1/models'))?.headers.Authorization).toBe('Bearer stale-kimi')
    })

    test('a /coding path is required: a bare api.kimi.com goes to the generic probe', async () => {
      state.activeProvider = profile({ transport: 'openai_compat', baseUrl: 'https://api.kimi.com/v1', apiKey: 'k' })
      const out = await runProviderDoctor()
      expect(out).toContain('[OK] Models endpoint — https://api.kimi.com/v1/models reachable.')
      expect(out).not.toContain('Kimi Code')
    })
  })

  describe('profile resolution and project model override', () => {
    let savedProfiles: unknown
    let savedActive: string | undefined

    const stored = (id: string, model = 'gpt-5.4') => ({
      id,
      name: `profile ${id}`,
      provider: 'openai' as const,
      baseUrl: 'https://api.example.com/v1',
      model,
    })

    function seed(opts: {
      profiles: Array<ReturnType<typeof stored>>
      globalId?: string
      projectId?: string
      projectModel?: string
    }): void {
      saveGlobalConfig(c => ({
        ...c,
        providerProfiles: opts.profiles as never,
        activeProviderProfileId: opts.globalId,
      }))
      saveCurrentProjectConfig(c => ({
        ...c,
        activeProviderProfileId: opts.projectId,
        activeModelForProject: opts.projectModel,
      }))
    }

    beforeEach(() => {
      const cfg = getGlobalConfig()
      savedProfiles = cfg.providerProfiles
      savedActive = cfg.activeProviderProfileId
      state.activeProvider = profile({ transport: 'openai_compat', apiKey: 'k' })
    })
    afterEach(() => {
      saveGlobalConfig(c => ({
        ...c,
        providerProfiles: savedProfiles as never,
        activeProviderProfileId: savedActive,
      }))
      resetProjectConfigForTests()
    })

    test('project override equal to the global default', async () => {
      seed({ profiles: [stored('p1')], globalId: 'p1', projectId: 'p1' })
      const out = await runProviderDoctor()
      expect(out).toContain('Resolved from: project override (same as global default)\n')
    })

    test('project override distinct from the global default', async () => {
      seed({ profiles: [stored('p1'), stored('p2')], globalId: 'p2', projectId: 'p1' })
      const out = await runProviderDoctor()
      expect(out).toContain('Resolved from: project override\n')
    })

    test('global default with no project override', async () => {
      seed({ profiles: [stored('p1'), stored('p2')], globalId: 'p2' })
      const out = await runProviderDoctor()
      expect(out).toContain('Resolved from: global default\n')
    })

    test('no ids at all is the first available profile', async () => {
      seed({ profiles: [stored('p1')] })
      const out = await runProviderDoctor()
      expect(out).toContain('Resolved from: first available profile\n')
    })

    test('dangling project and global ids are both listed', async () => {
      seed({ profiles: [stored('p1')], globalId: 'gone-global', projectId: 'gone-project' })
      const out = await runProviderDoctor()
      expect(out).toContain(
        'Resolved from: first available profile (project override "gone-project" missing, falling back; global default "gone-global" missing, falling back)',
      )
    })

    test('a healthy global shadowed by a project override is not dangling', async () => {
      seed({ profiles: [stored('p1'), stored('p2')], globalId: 'p2', projectId: 'p1' })
      const out = await runProviderDoctor()
      expect(out).not.toContain('missing, falling back')
    })

    test('a project model that differs from the profile is labelled as an override', async () => {
      seed({ profiles: [stored('p1')], globalId: 'p1', projectId: 'p1', projectModel: 'gpt-other' })
      const out = await runProviderDoctor()
      expect(out).toContain('Model: gpt-other (project override; profile default gpt-5.4)\n')
    })

    test('a project model in the CSV list (whitespace-trimmed) is shown untouched, no override label', async () => {
      state.activeProvider = profile({ transport: 'openai_compat', apiKey: 'k', model: 'glm-4.7, glm-4.7-flash' })
      seed({ profiles: [stored('p1')], globalId: 'p1', projectId: 'p1', projectModel: ' glm-4.7-flash ' })
      const out = await runProviderDoctor()
      // Pinned as-is: the trimmed value is used for the match, but the line
      // prints the raw stored value, whitespace included.
      expect(out).toContain('Model:  glm-4.7-flash \n')
      expect(out).not.toContain('project override; profile default')
    })

    test('a project model is ignored when no project override is set', async () => {
      seed({ profiles: [stored('p1')], globalId: 'p1', projectModel: 'gpt-other' })
      const out = await runProviderDoctor()
      expect(out).toContain('Model: gpt-5.4\n')
    })
  })
})

// The Antigravity branch of `case 'gemini'`, driven through the check's own
// deps: the stored login, then loadCodeAssist / the catalog / the quota. An env
// OAuth client pair is set before each case, so the client row passes unless a
// case is about it.
const { AntigravityAuthError } = await import('src/providers/shims/gemini/antigravity/codeAssist.js')
const { ANTIGRAVITY_BASE_URL } = await import('src/providers/shims/gemini/antigravity/identity.js')

describe('runProviderDoctor — Antigravity profile', () => {
  type Deps = NonNullable<Parameters<typeof runProviderDoctor>[0]>['antigravity'] & {}
  type Catalog = Awaited<ReturnType<Deps['fetchCatalog']>>
  const CLIENT_KEYS = ['ANTIGRAVITY_OAUTH_CLIENT_ID', 'ANTIGRAVITY_OAUTH_CLIENT_SECRET'] as const
  const savedClientEnv = CLIENT_KEYS.map(key => [key, process.env[key]] as const)

  let stored: Awaited<ReturnType<Deps['readCredentials']>>
  let loadSpy: ReturnType<typeof mock<Deps['loadCodeAssist']>>
  let catalogSpy: ReturnType<typeof mock<Deps['fetchCatalog']>>
  let quotaSpy: ReturnType<typeof mock<Deps['retrieveQuota']>>
  const doctor = () =>
    runProviderDoctor({
      antigravity: {
        readCredentials: async () => stored,
        loadCodeAssist: () => loadSpy(),
        fetchCatalog: project => catalogSpy(project),
        retrieveQuota: project => quotaSpy(project),
      },
    })

  const antigravity = () =>
    profile({ transport: 'gemini', baseUrl: ANTIGRAVITY_BASE_URL, model: 'gemini-4-hydrogen' })
  const signedIn = (extra: Record<string, string> = {}) => {
    stored = { profileId: 'p1', accessToken: 'ya29.a', expiresAt: FAR_FUTURE, ...extra }
  }

  beforeEach(() => {
    stored = undefined
    process.env.ANTIGRAVITY_OAUTH_CLIENT_ID = 'env-id.apps.googleusercontent.com'
    process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET = 'env-secret'
    loadSpy = mock(async () => ({
      project: 'aicode-consumers',
      tierId: 'free-tier',
      tierName: 'Antigravity Free',
    }))
    catalogSpy = mock(async () => ({ entries: [{}, {}, {}] }) as unknown as Catalog)
    quotaSpy = mock(async () => [
      { group: 'Gemini Models', window: 'weekly', remainingFraction: 0.756 },
      { group: 'Gemini Models', window: '5h', remainingFraction: 1 },
    ])
  })

  afterEach(() => {
    for (const [key, value] of savedClientEnv) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  test('not signed in fails with the /provider hint and calls nothing', async () => {
    state.activeProvider = antigravity()
    const out = await doctor()
    expect(out).toContain('[OK] Gemini wire — Antigravity (Code Assist streamGenerateContent)')
    expect(out).toContain(
      '[FAIL] Antigravity sign-in — Not signed in: run /provider → Google → Sign in with Google (Antigravity).',
    )
    expect(out).not.toContain('Gemini auth')
    expect(out).not.toContain('Antigravity account')
    expect(loadSpy).not.toHaveBeenCalled()
    expect(catalogSpy).not.toHaveBeenCalled()
  })

  test('a signed-in account reports the e-mail, project and tier, the model count and every quota bucket', async () => {
    state.activeProvider = antigravity()
    signedIn({ email: 'dev@example.test' })
    const out = await doctor()
    expect(out).toContain('[OK] Antigravity sign-in — dev@example.test\n')
    expect(out).toContain('[OK] Antigravity account — project aicode-consumers, Antigravity Free\n')
    expect(out).toContain('[OK] Models — 3 available\n')
    expect(out).toContain('[OK] Quota — Gemini Models weekly: 76% left; Gemini Models 5h: 100% left\n')
    expect(out).not.toContain('[FAIL] Antigravity')
    // The catalog and the quota are asked for the project loadCodeAssist named.
    expect(catalogSpy).toHaveBeenCalledWith('aicode-consumers')
    expect(quotaSpy).toHaveBeenCalledWith('aicode-consumers')
  })

  test('without an e-mail, a tier name or any bucket the lines fall back', async () => {
    state.activeProvider = antigravity()
    signedIn()
    loadSpy.mockImplementation(async () => ({ project: 'proj-1' }))
    quotaSpy.mockImplementation(async () => [])
    const out = await doctor()
    expect(out).toContain('[OK] Antigravity sign-in — signed in\n')
    expect(out).toContain('[OK] Antigravity account — project proj-1\n')
    expect(out).toContain('[OK] Quota — no limits reported\n')
  })

  test('a bucket with no window or fraction reads as 0% left', async () => {
    state.activeProvider = antigravity()
    signedIn()
    quotaSpy.mockImplementation(async () => [{ group: 'Claude and GPT models' }])
    const out = await doctor()
    expect(out).toContain('[OK] Quota — Claude and GPT models : 0% left\n')
  })

  test('an account error is one FAIL after the sign-in, and nothing past it is asked', async () => {
    state.activeProvider = antigravity()
    signedIn({ email: 'dev@example.test' })
    loadSpy.mockImplementation(async () => {
      throw new AntigravityAuthError('This Google account has no Antigravity project yet.')
    })
    const out = await doctor()
    expect(out).toContain('[OK] Antigravity sign-in — dev@example.test\n')
    expect(out).toContain('[FAIL] Antigravity account — This Google account has no Antigravity project yet.\n')
    expect(out).not.toContain('[OK] Models')
    expect(out).not.toContain('Quota')
    expect(catalogSpy).not.toHaveBeenCalled()
    expect(out).toContain('1 check(s) failed.')
  })

  test('a later failure keeps the lines before it, and a non-Error is stringified', async () => {
    state.activeProvider = antigravity()
    signedIn()
    quotaSpy.mockImplementation(() => Promise.reject('quota down'))
    const out = await doctor()
    expect(out).toContain('[OK] Models — 3 available\n')
    expect(out).toContain('[FAIL] Antigravity account — quota down\n')
  })

  describe('the OAuth client row', () => {
    const PROFILE_EXTRAS = { oauthClientId: 'p-id.apps.googleusercontent.com', oauthClientSecret: 'p-secret' }

    test("the profile's pair is named as the source, never printed", async () => {
      state.activeProvider = profile({
        transport: 'gemini',
        baseUrl: ANTIGRAVITY_BASE_URL,
        model: 'gemini-4-hydrogen',
        extras: PROFILE_EXTRAS,
      })
      signedIn()
      const out = await doctor()
      expect(out).toContain('[OK] Antigravity OAuth client — from this profile\n')
      expect(out).not.toContain('p-secret')
      expect(out).not.toContain('p-id')
      expect(out).not.toContain('env-secret')
    })

    test('a profile without a pair names the env pair', async () => {
      state.activeProvider = antigravity()
      signedIn()
      const out = await doctor()
      expect(out).toContain('[OK] Antigravity OAuth client — from ANTIGRAVITY_OAUTH_CLIENT_ID / _SECRET\n')
      expect(out).not.toContain('env-secret')
    })

    test('neither is a FAIL naming both fixes, and the account checks still run', async () => {
      for (const key of CLIENT_KEYS) delete process.env[key]
      state.activeProvider = antigravity()
      signedIn()
      const out = await doctor()
      expect(out).toContain(
        '[FAIL] Antigravity OAuth client — none, so the next token refresh fails: sign in again from /provider → Google → Sign in with Google (Antigravity), or set ANTIGRAVITY_OAUTH_CLIENT_ID and ANTIGRAVITY_OAUTH_CLIENT_SECRET.\n',
      )
      expect(out).toContain('[OK] Antigravity account — project aicode-consumers, Antigravity Free\n')
    })

    test('not signed in: no client row, the sign-in hint is the fix', async () => {
      for (const key of CLIENT_KEYS) delete process.env[key]
      state.activeProvider = antigravity()
      const out = await doctor()
      expect(out).not.toContain('Antigravity OAuth client')
    })
  })
})

describe('runProviderDoctor — Z.ai login', () => {
  const SESSION = {
    profileId: 'p1',
    businessToken: 'b',
    businessExpiresAt: Date.now() + 100.5 * 86_400_000,
    organizationId: 'org',
    projectId: 'proj',
    apiKeyId: 'key-1',
    accessToken: 'access',
    expiresAt: Date.now() + 3_600_000,
    email: 'dev@z.test',
  }
  const zaiLogin = (apiKey?: string) =>
    profile({ transport: 'openai_compat', baseUrl: 'https://api.z.ai/api/coding/paas/v4', model: 'glm-5.4', apiKey })
  const quota = { level: 'pro', limits: [{ type: 'CREDIT_LIMIT', unit: 3, number: 5, percentage: 12 }] }

  function deps(overrides: Partial<ZaiDoctorDeps> = {}): ZaiDoctorDeps {
    return {
      refresh: async () => ({ refreshed: false, credentials: SESSION }),
      readCredentials: async () => SESSION,
      fetchQuota: async () => quota,
      ...overrides,
    }
  }

  test('a live login reports the account, the key, the days left and the quota', async () => {
    state.activeProvider = zaiLogin()
    const out = await runProviderDoctor({ zai: deps() })
    expect(out).toContain('[OK] Z.ai login — dev@z.test · key key-1 · renews for 100 more days\n')
    expect(out).toContain('[OK] Coding Plan quota — 5h 12% used (pro)\n')
    expect(out).not.toContain('Models endpoint')
  })

  test('no session is one FAIL that says how to log in', async () => {
    state.activeProvider = zaiLogin()
    const out = await runProviderDoctor({
      zai: deps({ refresh: async () => ({ refreshed: false }), fetchQuota: async () => { throw new Error('unreachable') } }),
    })
    expect(out).toContain('[FAIL] Z.ai login — Not logged in: run /provider → Z.AI → Log in with Z.ai (browser).\n')
    expect(out).not.toContain('Coding Plan quota')
  })

  test('a failed refresh is reported, and the stored session is still checked', async () => {
    state.activeProvider = zaiLogin()
    const out = await runProviderDoctor({
      zai: deps({ refresh: async () => { throw new Error('The Z.ai login has expired.') } }),
    })
    expect(out).toContain('[FAIL] Z.ai login refresh — The Z.ai login has expired.\n')
    expect(out).toContain('[OK] Z.ai login — dev@z.test')
  })

  test('a login past its 180 days is a FAIL, and the quota is not asked', async () => {
    state.activeProvider = zaiLogin()
    let asked = false
    const expired = { ...SESSION, businessExpiresAt: Date.now() - 1 }
    const out = await runProviderDoctor({
      zai: deps({
        refresh: async () => {
          throw new Error('The Z.ai login has expired. Run /provider and log in with Z.ai again.')
        },
        readCredentials: async () => expired,
        fetchQuota: async () => {
          asked = true
          return quota
        },
      }),
    })
    expect(out).toContain('[FAIL] Z.ai login — expired: run /provider → Z.AI → Log in with Z.ai (browser) again.\n')
    expect(out).not.toContain('[OK] Z.ai login')
    expect(asked).toBe(false)
  })

  test('a quota call that fails is its own FAIL', async () => {
    state.activeProvider = zaiLogin()
    const out = await runProviderDoctor({
      zai: deps({ fetchQuota: async () => { throw new Error('Z.ai quota failed (401)') } }),
    })
    expect(out).toContain('[FAIL] Coding Plan quota — Z.ai quota failed (401)\n')
  })

  test('a quota with no windows and no level says so', async () => {
    state.activeProvider = zaiLogin()
    const out = await runProviderDoctor({ zai: deps({ fetchQuota: async () => ({ limits: [] }) }) })
    expect(out).toContain('[OK] Coding Plan quota — no limits reported\n')
  })

  test('a key profile on the same URL keeps the generic models check', async () => {
    state.activeProvider = zaiLogin('zai-static')
    const out = await runProviderDoctor({ zai: deps({ refresh: async () => { throw new Error('not expected') } }) })
    expect(out).not.toContain('Z.ai login')
    expect(out).toContain('[OK] Models endpoint')
  })
})
