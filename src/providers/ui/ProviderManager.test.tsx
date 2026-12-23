import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import { createMemorySecureStorage, storedLogins } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import React from 'react'
import stripAnsi from 'strip-ansi'

import {
  resetGlobalConfigForTests,
  resetProjectConfigForTests,
} from 'src/platform/config/config.js'
import { createRoot } from 'src/terminal/ink.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { parseCustomHeaders } from 'src/providers/ui/ProviderManager.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import { getDefaultMainLoopModel } from 'src/providers/model/model.js'
import { DEFAULT_CODEX_BASE_URL } from 'src/providers/presets/providerConfig.js'

// Snapshot the real providerDiscovery module so the per-test mock can keep its
// pure helpers (rankOllamaModels / recommendOllamaModel — used by the Ollama
// model-selection flow) while overriding only the network probe. Without them
// the partial mock left those exports undefined and the flow threw mid-render.
const realProviderDiscovery = { ...(await import('src/providers/presets/providerDiscovery.js')) }

const SYNC_START = '\x1B[?2026h'
const SYNC_END = '\x1B[?2026l'

const ORIGINAL_ENV = {
  // Deliberately NOT snapshotted from the live env. A sibling file that leaves
  // bare mode on would be captured here and then re-installed by the afterEach
  // below after every test. Bare mode hides the OAuth and preset flows these
  // tests drive, so the Ollama/Vertex/Moonshot cases sit waiting for a frame
  // that can never render and time out. The one test that wants bare mode sets
  // it itself.
  CLAUDIN_SIMPLE: undefined as string | undefined,
  CLAUDIN_USE_GITHUB: process.env.CLAUDIN_USE_GITHUB,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  GH_TOKEN: process.env.GH_TOKEN,
  CODEX_HOME: process.env.CODEX_HOME,
  // A no-op browser: a flow that reaches openBrowser — a navigation that lands
  // one row off, or a break-probe mutation — must not open a real tab. The
  // developer's own BROWSER comes back in afterAll.
  BROWSER: 'true' as string | undefined,
}
const REAL_BROWSER = process.env.BROWSER

// The afterEach only runs between tests, so clear a leak that is already here
// before the first one mounts.
delete process.env.CLAUDIN_SIMPLE
process.env.BROWSER = 'true'

function extractLastFrame(output: string): string {
  let lastFrame: string | null = null
  let cursor = 0

  while (cursor < output.length) {
    const start = output.indexOf(SYNC_START, cursor)
    if (start === -1) {
      break
    }

    const contentStart = start + SYNC_START.length
    const end = output.indexOf(SYNC_END, contentStart)
    if (end === -1) {
      break
    }

    const frame = output.slice(contentStart, end)
    if (frame.trim().length > 0) {
      lastFrame = frame
    }
    cursor = end + SYNC_END.length
  }

  return lastFrame ?? output
}

function createTestStreams(): {
  stdout: PassThrough
  stdin: PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }
  getOutput: () => string
} {
  let output = ''
  const stdout = new PassThrough()
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    setRawMode: (mode: boolean) => void
    ref: () => void
    unref: () => void
  }

  stdin.isTTY = true
  stdin.setRawMode = () => {}
  stdin.ref = () => {}
  stdin.unref = () => {}
  ;(stdout as unknown as { columns: number }).columns = 120
  stdout.on('data', chunk => {
    output += chunk.toString()
  })

  return {
    stdout,
    stdin,
    getOutput: () => output,
  }
}

async function waitForCondition(
  predicate: () => boolean,
  options?: { timeoutMs?: number; intervalMs?: number },
): Promise<void> {
  const timeoutMs = options?.timeoutMs ?? 2000
  const intervalMs = options?.intervalMs ?? 10
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return
    }
    await Bun.sleep(intervalMs)
  }

  throw new Error('Timed out waiting for ProviderManager test condition')
}

// Provider list is sorted alphabetically by label in the preset picker, so
// reaching a given provider takes more keypresses than it used to. Keep the
// target-by-label indirection here so these tests survive future list edits
// without further churn.
//
// Order matches ProviderManager.renderPresetSelection() when
// canUseCodexOAuth === true (default in mocked tests).
const PRESET_ORDER = [
  'Alibaba Coding Plan',
  'Alibaba Coding Plan (China)',
  'Anthropic',
  'Atomic Chat',
  'Azure OpenAI',
  'Azure AI Foundry',
  'AWS Bedrock',
  'Bankr',
  'Cloudflare Workers AI',
  'Cloudflare AI Gateway',
  'Codex OAuth',
  'xAI / Grok (OAuth)',
  'GitHub Copilot',
  'DeepSeek',
  'Google',
  'Groq',
  'LM Studio',
  'MiniMax',
  'Mistral',
  'Moonshot AI',
  'NVIDIA NIM',
  'OpenCode GO',
  'OpenCode Zen',
  'Ollama',
  'OpenAI',
  'OpenRouter',
  'Together AI',
  'Z.AI (GLM Coding Plan)',
  'Custom',
] as const

async function navigateToPreset(
  stdin: { write: (data: string) => void },
  label: (typeof PRESET_ORDER)[number],
): Promise<void> {
  const index = PRESET_ORDER.indexOf(label)
  if (index < 0) throw new Error(`Unknown preset label: ${label}`)
  for (let i = 0; i < index; i++) {
    stdin.write('j')
    await Bun.sleep(25)
  }
}

// Spread into plain objects so we hold a SNAPSHOT, not a live ESM namespace.
// Bun's `await import` returns live bindings that mutate when the module is
// re-mocked, so `() => realProviderProfilesForPm` would otherwise hand back
// whatever the most recent mock factory installed instead of the real exports.
const realProviderProfilesForPm = { ...(await import('src/providers/presets/providerProfiles.js')) }
const realProviderProfileForPm = { ...(await import('src/providers/presets/providerProfile.js')) }
const realSettingsForPm = { ...(await import('src/platform/settings/settings.js')) }
const realClaudinMigrationForPm = { ...(await import('src/platform/config/claudinMigration.js')) }
const realProviderDiscoveryForPm = { ...(await import('src/providers/presets/providerDiscovery.js')) }
const realGithubModelsCredentialsForPm = { ...(await import('src/providers/oauth/githubModelsCredentials.js')) }
const realCodexCredentialsForPm = { ...(await import('src/providers/oauth/codexCredentials.js')) }
const realUseCodexOAuthFlowForPm = { ...(await import('src/providers/ui/useCodexOAuthFlow.js')) }

function mockProviderProfilesModule(options?: {
  // `never[]` rather than `unknown[]`: callers pass a stand-in that declares
  // its own payload shape, and an `unknown` parameter is not assignable to one
  // under strictFunctionTypes.
  addProviderProfile?: (...args: never[]) => unknown
  getActiveProviderProfile?: () => unknown
  getProviderProfiles?: () => unknown[]
  updateProviderProfile?: (...args: unknown[]) => unknown
  setActiveProviderProfile?: (...args: unknown[]) => unknown
}): void {
  mock.module('src/providers/presets/providerProfiles.js', () => ({
    ...realProviderProfilesForPm,
    addProviderProfile: options?.addProviderProfile ?? (() => null),
    deleteProviderProfile: () => ({ removed: false, activeProfileId: null }),
    getActiveProviderProfile: options?.getActiveProviderProfile ?? (() => null),
    getProviderPresetDefaults: (preset: string) => {
      if (preset === 'ollama') {
        return {
          provider: 'openai',
          name: 'Ollama',
          baseUrl: 'http://localhost:11434/v1',
          model: 'llama3.1:8b',
          apiKey: '',
        }
      }
      if (preset === 'bedrock') {
        return {
          provider: 'bedrock',
          name: 'AWS Bedrock',
          baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
          model: 'claude-sonnet-4-6',
          apiKey: '',
        }
      }
      if (preset === 'vertex') {
        return {
          provider: 'vertex',
          name: 'Google Vertex AI',
          baseUrl: 'https://us-central1-aiplatform.googleapis.com',
          model: 'claude-sonnet-4-6',
          apiKey: '',
        }
      }
      if (preset === 'foundry') {
        return {
          provider: 'foundry',
          name: 'Azure AI Foundry',
          baseUrl: 'https://YOUR-RESOURCE-NAME.services.ai.azure.com',
          model: 'claude-sonnet-4-6',
          apiKey: '',
        }
      }
      if (preset === 'anthropic') {
        return {
          provider: 'anthropic',
          name: 'Anthropic',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-6',
          apiKey: '',
        }
      }
      if (preset === 'gemini' || preset === 'gemini-adc' || preset === 'gemini-vertex') {
        return realProviderProfilesForPm.getProviderPresetDefaults(preset)
      }
      return {
        provider: 'openai',
        name: 'Mock provider',
        baseUrl: 'http://localhost:11434/v1',
        model: 'mock-model',
        apiKey: '',
      }
    },
    getProviderProfiles: options?.getProviderProfiles ?? (() => []),
    setActiveProviderProfile: options?.setActiveProviderProfile ?? (() => null),
    updateProviderProfile: options?.updateProviderProfile ?? (() => null),
  }))
}

function mockProviderManagerDependencies(
  options?: {
    // `never[]` rather than `unknown[]`: callers pass a stand-in that declares
    // its own payload shape, and an `unknown` parameter is not assignable to
    // one under strictFunctionTypes.
    addProviderProfile?: (...args: never[]) => unknown
    applySavedProfileToCurrentSession?: (...args: unknown[]) => Promise<string | null>
    clearCodexCredentials?: () => { success: boolean; warning?: string }
    getActiveProviderProfile?: () => unknown
    getProviderProfiles?: () => unknown[]
    listOpenAICompatibleModelsDetailed?: (options?: {
      baseUrl?: string
      apiKey?: string
    }) => Promise<
      { ok: true; ids: string[] } | { ok: false; reason: string; status?: number }
    >
    probeOllamaGenerationReadiness?: () => Promise<{
      state: 'ready' | 'unreachable' | 'no_models' | 'generation_failed'
      models: Array<
        {
          name: string
          sizeBytes?: number | null
          family?: string | null
          families?: string[]
          parameterSize?: string | null
          quantizationLevel?: string | null
        }
      >
      probeModel?: string
      detail?: string
    }>
    updateProviderProfile?: (...args: unknown[]) => unknown
    setActiveProviderProfile?: (...args: unknown[]) => unknown
    useCodexOAuthFlow?: (options: {
      onAuthenticated: (tokens: {
        accessToken: string
        refreshToken: string
        accountId?: string
        idToken?: string
        apiKey?: string
      }, persistCredentials: (login: { profileId: string }) => void) =>
        void | Promise<void>
    }) => {
      state: 'starting' | 'waiting' | 'error'
      authUrl?: string
      browserOpened?: boolean | null
      message?: string
    }
  },
): void {
  // The stored accounts are read from the storage itself, never the developer's.
  _setSecureStorageForTesting(createMemorySecureStorage())
  mockProviderProfilesModule({
    addProviderProfile: options?.addProviderProfile,
    getActiveProviderProfile: options?.getActiveProviderProfile,
    getProviderProfiles: options?.getProviderProfiles,
    updateProviderProfile: options?.updateProviderProfile,
    setActiveProviderProfile: options?.setActiveProviderProfile,
  })

  mock.module('src/providers/presets/providerDiscovery.js', () => ({
    ...realProviderDiscovery,
    probeOllamaGenerationReadiness:
      options?.probeOllamaGenerationReadiness ??
      (async () => ({
        state: 'unreachable' as const,
        models: [],
      })),
    // Keep the OpenAI-compatible model-discovery screen off the network by
    // default: a not_found failure renders the "unavailable" state instantly.
    // Tests that exercise the discovered-model list can override this.
    listOpenAICompatibleModelsDetailed:
      options?.listOpenAICompatibleModelsDetailed ??
      (async () => ({ ok: false as const, reason: 'not_found' as const })),
  }))

  mock.module('src/providers/oauth/githubModelsCredentials.js', () => ({
    clearGithubModelsToken: () => ({ success: true }),
  }))

  mock.module('src/providers/oauth/codexCredentials.js', () => ({
    clearCodexCredentials:
      options?.clearCodexCredentials ?? (() => ({ success: true })),
    readCodexCredentials: () => undefined,
    readCodexCredentialsAsync: async () => undefined,
  }))

  mock.module('src/providers/presets/providerProfile.js', () => ({
    ...realProviderProfileForPm,
  }))

  mock.module('src/platform/settings/settings.js', () => ({
    ...realSettingsForPm,
    updateSettingsForSource: () => ({ error: null }),
  }))

  mock.module('./useCodexOAuthFlow.js', () => ({
    useCodexOAuthFlow:
      options?.useCodexOAuthFlow ??
      (() => ({
        state: 'waiting' as const,
        authUrl: 'https://chatgpt.com/codex',
        browserOpened: true,
      })),
  }))

  // Suppress the migration banner inside ProviderManager so its Select doesn't
  // compete with the preset / menu Select for stdin in tests. Individual tests
  // that exercise the migration option override this mock after calling
  // mockProviderManagerDependencies().
  mock.module('src/platform/config/claudinMigration.js', () => ({
    ...realClaudinMigrationForPm,
    shouldShowMigrationBanner: () => false,
    legacyClaudeDirExists: () => false,
  }))
}

async function waitForFrameOutput(
  getOutput: () => string,
  predicate: (output: string) => boolean,
  timeoutMs = 2500,
): Promise<string> {
  let output = ''

  await waitForCondition(() => {
    output = stripAnsi(extractLastFrame(getOutput()))
    return predicate(output)
  }, { timeoutMs })

  return output
}

// A Select renders its focused row as "❯ <n>. <label>" (figures.pointer, which
// degrades to ">" where unicode is unavailable). Reading the pointer is what
// makes a keyboard-driven pick deterministic: confirming with Enter after a
// fixed sleep can otherwise select the previously focused row on a loaded CI
// runner, and that picks a valid-looking wrong value instead of failing loudly.
function isRowFocused(getOutput: () => string, label: string): boolean {
  return stripAnsi(extractLastFrame(getOutput()))
    .split('\n')
    .some(line => {
      const trimmed = line.trimStart()
      return (
        line.includes(label) &&
        (trimmed.startsWith('❯') || trimmed.startsWith('>'))
      )
    })
}

// Ink registers a Select's key listener in a PASSIVE effect (`useInput`'s
// `useEffect` in src/terminal/ink/hooks/use-input.ts), which React flushes only after
// the frame that first paints that Select has already been written to stdout.
// A navigation key written the instant the test sees that frame is therefore
// dispatched to no listener at all — the app drains stdin, nothing buffers it —
// and the focus never moves, which is how a single blind `write('j')` timed out
// on a loaded CI runner. Press one key at a time and re-press while the pointer
// has not reached the target: a key that WAS delivered re-renders far inside
// the retry window, so this steps row by row and cannot overshoot.
async function pressUntilFocused(
  stdin: { write: (data: string) => void },
  getOutput: () => string,
  key: string,
  label: string,
  options?: { presses?: number; perPressMs?: number },
): Promise<void> {
  const presses = options?.presses ?? 8
  const perPressMs = options?.perPressMs ?? 500

  for (let press = 0; press < presses; press++) {
    if (isRowFocused(getOutput, label)) {
      return
    }

    stdin.write(key)
    const deadline = Date.now() + perPressMs
    while (Date.now() < deadline) {
      await Bun.sleep(10)
      if (isRowFocused(getOutput, label)) {
        return
      }
    }
  }

  throw new Error(`Timed out waiting for the "${label}" row to take focus`)
}

// The same race on confirm. When the row a test wants is already focused,
// pressUntilFocused presses nothing, so nothing proves the Select's listener
// exists yet, and an Enter written straight after its first frame is dropped
// ("Enter manually" is row 1 of a Select that mounts when discovery fails).
// Re-press only while that row is still the focused one on screen: a delivered
// Enter replaces the Select well inside the window, so a re-press cannot reach
// the next screen.
async function confirmFocusedRow(
  stdin: { write: (data: string) => void },
  getOutput: () => string,
  label: string,
  options?: { presses?: number; perPressMs?: number },
): Promise<void> {
  const presses = options?.presses ?? 8
  const perPressMs = options?.perPressMs ?? 500

  for (let press = 0; press < presses; press++) {
    stdin.write('\r')
    const deadline = Date.now() + perPressMs
    while (Date.now() < deadline) {
      await Bun.sleep(10)
      if (!isRowFocused(getOutput, label)) {
        return
      }
    }
  }

  throw new Error(`Timed out waiting for Enter on the "${label}" row`)
}

async function mountProviderManager(
  ProviderManager: React.ComponentType<{
    mode: 'first-run' | 'manage'
    onDone: (result?: unknown) => void
  }>,
  options?: {
    mode?: 'first-run' | 'manage'
    onDone?: (result?: unknown) => void
    onChangeAppState?: (args: {
      newState: unknown
      oldState: unknown
    }) => void
  },
): Promise<{
  stdin: PassThrough
  getOutput: () => string
  dispose: () => Promise<void>
}> {
  const { stdout, stdin, getOutput } = createTestStreams()
  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })

  root.render(
    <AppStateProvider onChangeAppState={options?.onChangeAppState}>
      <KeybindingSetup>
        <ProviderManager
          mode={options?.mode ?? 'manage'}
          onDone={options?.onDone ?? (() => {})}
        />
      </KeybindingSetup>
    </AppStateProvider>,
  )

  return {
    stdin,
    getOutput,
    dispose: async () => {
      root.unmount()
      stdin.end()
      stdout.end()
      await Bun.sleep(0)
    },
  }
}

async function renderProviderManagerFrame(
  ProviderManager: React.ComponentType<{
    mode: 'first-run' | 'manage'
    onDone: (result?: unknown) => void
  }>,
  options?: {
    mode?: 'first-run' | 'manage'
    waitForOutput?: (output: string) => boolean
    timeoutMs?: number
  },
): Promise<string> {
  const mounted = await mountProviderManager(ProviderManager, {
    mode: options?.mode,
  })
  const output = await waitForFrameOutput(
    mounted.getOutput,
    frame => {
      if (!options?.waitForOutput) {
        return frame.includes('Provider manager')
      }
      return options.waitForOutput(frame)
    },
    options?.timeoutMs ?? 2500,
  )

  await mounted.dispose()
  return output
}

afterEach(() => {
  mock.restore()
  // ProviderManager tests share Bun's worker-level singletons
  // (TEST_GLOBAL_CONFIG_FOR_TESTING, TEST_PROJECT_CONFIG_FOR_TESTING).
  // Without this reset, a prior test that sets activeProviderProfileId would
  // leak a "Clear project override" menu entry into sibling tests and shift
  // every j-key index in those tests.
  resetGlobalConfigForTests()
  resetProjectConfigForTests()

  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) {
      delete process.env[key as keyof typeof ORIGINAL_ENV]
    } else {
      process.env[key as keyof typeof ORIGINAL_ENV] = value
    }
  }
})

afterAll(() => {
  if (REAL_BROWSER === undefined) delete process.env.BROWSER
  else process.env.BROWSER = REAL_BROWSER
  // Restore module mocks so they don't bleed into other test files.
  _setSecureStorageForTesting(null)
  // mock.restore() does not reset mock.module() calls.
  mock.module('src/platform/config/claudinMigration.js', () => realClaudinMigrationForPm)
  mock.module('src/providers/presets/providerProfiles.js', () => realProviderProfilesForPm)
  mock.module('src/providers/presets/providerProfile.js', () => realProviderProfileForPm)
  mock.module('src/platform/settings/settings.js', () => realSettingsForPm)
  mock.module('src/providers/presets/providerDiscovery.js', () => realProviderDiscoveryForPm)
  mock.module('src/providers/oauth/githubModelsCredentials.js', () => realGithubModelsCredentialsForPm)
  mock.module('src/providers/oauth/codexCredentials.js', () => realCodexCredentialsForPm)
  mock.module('./useCodexOAuthFlow.js', () => realUseCodexOAuthFlowForPm)
})

test('ProviderManager renders the GitHub Copilot profile exactly once when a real Copilot profile exists', async () => {
  // Regression: previously a synthetic "__github_models__" virtual entry was
  // injected whenever the secure-storage Copilot token existed, which double-
  // listed Copilot once GithubDeviceFlowStep started creating real profiles.
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const copilotProfile = {
    id: 'profile_copilot',
    name: 'GitHub Copilot',
    provider: 'openai' as const,
    baseUrl: 'https://api.githubcopilot.com',
    model: 'github:copilot',
    apiKey: 'gh-token',
    extras: { githubToken: 'gh-token' },
  }

  mockProviderManagerDependencies({
    getProviderProfiles: () => [copilotProfile],
    getActiveProviderProfile: () => copilotProfile,
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const output = await renderProviderManagerFrame(ProviderManager, {
    waitForOutput: frame =>
      frame.includes('Provider manager') && frame.includes('GitHub Copilot'),
  })

  const copilotMatches = output.match(/GitHub Copilot/g) ?? []
  expect(copilotMatches.length).toBe(1)
  expect(output).not.toContain('github-models · https://models.github.ai/inference')
  expect(output).not.toContain('Checking GitHub Copilot credentials...')
})

test('ProviderManager preset list includes GitHub Copilot entry positioned after Codex OAuth', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  mockProviderManagerDependencies()

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const output = await renderProviderManagerFrame(ProviderManager, {
    mode: 'first-run',
    waitForOutput: frame =>
      frame.includes('Set up provider') &&
      frame.includes('Codex OAuth') &&
      frame.includes('GitHub Copilot'),
  })

  expect(output).toContain('Codex OAuth')
  expect(output).toContain('GitHub Copilot')
  expect(output.indexOf('GitHub Copilot')).toBeGreaterThan(
    output.indexOf('Codex OAuth'),
  )
})

test('ProviderManager first-run Ollama preset auto-detects installed models', async () => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const onDone = mock(() => {})
  const addProviderProfile = mock((payload: {
    provider: string
    name: string
    baseUrl: string
    model: string
    apiKey?: string
  }) => ({
    id: 'provider_ollama',
    provider: payload.provider,
    name: payload.name,
    baseUrl: payload.baseUrl,
    model: payload.model,
    apiKey: payload.apiKey,
  }))

  mockProviderManagerDependencies({
      addProviderProfile,
      probeOllamaGenerationReadiness: async () => ({
        state: 'ready',
        models: [
          {
            name: 'gemma4:31b-cloud',
            family: 'gemma',
            parameterSize: '31b',
          },
          {
            name: 'kimi-k2.5:cloud',
            family: 'kimi',
            parameterSize: '2.5b',
          },
        ],
        probeModel: 'gemma4:31b-cloud',
      }),
    },
  )

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    mode: 'first-run',
    onDone,
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Set up provider'),
  )

  await navigateToPreset(mounted.stdin, 'Ollama')
  mounted.stdin.write('\r')

  const modelFrame = await waitForFrameOutput(
    mounted.getOutput,
    frame =>
      frame.includes('Choose an Ollama model') &&
      frame.includes('gemma4:31b-cloud') &&
      frame.includes('kimi-k2.5:cloud'),
  )

  expect(modelFrame).toContain('Choose an Ollama model')
  expect(modelFrame).toContain('gemma4:31b-cloud')

  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForCondition(() => onDone.mock.calls.length > 0)

  expect(addProviderProfile).toHaveBeenCalled()
  expect(addProviderProfile.mock.calls[0]?.[0]).toMatchObject({
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    model: 'gemma4:31b-cloud',
  })
  expect(onDone).toHaveBeenCalledWith(
    expect.objectContaining({
      action: 'saved',
      message: 'Provider configured: Ollama',
    }),
  )

  await mounted.dispose()
})

test('ProviderManager manage-mode add keeps the active provider unchanged', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const activeProfile = {
    id: 'provider_active',
    provider: 'openai',
    name: 'Already Active',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5.4',
    apiKey: 'sk-test',
  }

  const addProviderProfile = mock(
    (
      payload: {
        provider: string
        name: string
        baseUrl: string
        model: string
        apiKey?: string
      },
      options?: { makeActive?: boolean },
    ) => ({
      id: 'provider_ollama_new',
      provider: payload.provider,
      name: payload.name,
      baseUrl: payload.baseUrl,
      model: payload.model,
      apiKey: payload.apiKey,
      options,
    }),
  )
  const setActiveProviderProfile = mock(() => activeProfile)

  mockProviderManagerDependencies({
    addProviderProfile: addProviderProfile as unknown as (
      ...args: unknown[]
    ) => unknown,
    setActiveProviderProfile,
    getActiveProviderProfile: () => activeProfile,
    getProviderProfiles: () => [activeProfile],
    probeOllamaGenerationReadiness: async () => ({
      state: 'ready',
      models: [{ name: 'gemma4:31b-cloud', family: 'gemma', parameterSize: '31b' }],
      probeModel: 'gemma4:31b-cloud',
    }),
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  // Default mode is 'manage'.
  const mounted = await mountProviderManager(ProviderManager, {})

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Provider manager') && frame.includes('Add provider'),
  )

  // Menu starts focused on "Add provider"; confirm to open the preset picker.
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Choose provider preset'),
  )

  await navigateToPreset(mounted.stdin, 'Ollama')
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Choose an Ollama model') && frame.includes('gemma4:31b-cloud'),
  )
  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForCondition(() => addProviderProfile.mock.calls.length > 0)
  // Adding from the menu must NOT repoint the global active provider.
  expect(addProviderProfile.mock.calls[0]?.[1]).toEqual({ makeActive: false })
  expect(setActiveProviderProfile).not.toHaveBeenCalled()

  // And the menu reports that the active provider is unchanged.
  const menuFrame = await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('active provider unchanged'),
  )
  expect(menuFrame).toContain('Added provider: Ollama')

  await mounted.dispose()
})

test('ProviderManager activating a multi-model provider sets the session model to the primary model', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const multiModelProfile = {
    id: 'provider_multi_model',
    provider: 'openai',
    name: 'Multi Model Provider',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5.4; gpt-5.4-mini',
    apiKey: 'sk-test',
  }

  const setActiveProviderProfile = mock(() => multiModelProfile)
  const appStateChanges: Array<{ newState: any; oldState: any }> = []

  mockProviderManagerDependencies({
      getProviderProfiles: () => [multiModelProfile],
      setActiveProviderProfile,
    },
  )

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    onChangeAppState: args => {
      appStateChanges.push(args as { newState: any; oldState: any })
    },
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame =>
      frame.includes('Provider manager') &&
      frame.includes('Set active provider'),
  )

  mounted.stdin.write('j')
  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame =>
      frame.includes('Set active provider') &&
      frame.includes('Multi Model Provider'),
  )

  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForCondition(() => setActiveProviderProfile.mock.calls.length > 0)
  await waitForCondition(() =>
    appStateChanges.some(
      ({ newState, oldState }) =>
        newState.mainLoopModel === 'gpt-5.4' &&
        oldState.mainLoopModel !== newState.mainLoopModel,
    ),
  )

  expect(setActiveProviderProfile).toHaveBeenCalledWith('provider_multi_model')
  expect(
    appStateChanges.some(
      ({ newState }) =>
        newState.mainLoopModel === 'gpt-5.4' &&
        newState.mainLoopModelForSession === null,
    ),
  ).toBe(true)
  expect(
    appStateChanges.some(
      ({ newState }) => newState.mainLoopModel === 'gpt-5.4; gpt-5.4-mini',
    ),
  ).toBe(false)

  await mounted.dispose()
})

test('ProviderManager activating a blank-model provider falls back to the provider default, not the stale model', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  // The Anthropic preset intentionally leaves `model` empty (it resolves the
  // default dynamically). Activating it must NOT set mainLoopModel to '' — an
  // empty value inherits the previous provider's stale model (the "Anthropic ·
  // gpt-4o → model does not exist" bug). It must fall back to the provider
  // default from getDefaultMainLoopModel().
  const anthropicProfile = {
    id: 'provider_anthropic_blank',
    provider: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: '',
    apiKey: 'sk-ant-test',
  }

  const setActiveProviderProfile = mock(() => anthropicProfile)
  const appStateChanges: Array<{ newState: any; oldState: any }> = []

  mockProviderManagerDependencies({
    getProviderProfiles: () => [anthropicProfile],
    setActiveProviderProfile,
  })

  const expectedDefault = getDefaultMainLoopModel()

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    onChangeAppState: args => {
      appStateChanges.push(args as { newState: any; oldState: any })
    },
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame =>
      frame.includes('Provider manager') &&
      frame.includes('Set active provider'),
  )

  mounted.stdin.write('j')
  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Set active provider') && frame.includes('Anthropic'),
  )

  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForCondition(() => setActiveProviderProfile.mock.calls.length > 0)
  await waitForCondition(() =>
    appStateChanges.some(
      ({ newState }) => newState.mainLoopModelForSession === null,
    ),
  )

  expect(setActiveProviderProfile).toHaveBeenCalledWith('provider_anthropic_blank')
  // Sanity-check the fixture: the fallback source is a real, non-empty model.
  expect(expectedDefault.length).toBeGreaterThan(0)
  // The switch must have set mainLoopModel to that default, never '' (the bug).
  expect(
    appStateChanges.some(
      ({ newState }) =>
        newState.mainLoopModel === expectedDefault &&
        newState.mainLoopModelForSession === null,
    ),
  ).toBe(true)
  expect(
    appStateChanges.some(({ newState }) => newState.mainLoopModel === ''),
  ).toBe(false)

  await mounted.dispose()
})

test('ProviderManager editing an active multi-model provider keeps app state on the primary model', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const multiModelProfile = {
    id: 'provider_multi_model',
    provider: 'openai',
    name: 'Multi Model Provider',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5.4; gpt-5.4-mini',
    apiKey: 'sk-test',
  }

  const updateProviderProfile = mock(() => multiModelProfile)
  const appStateChanges: Array<{ newState: any; oldState: any }> = []

  mockProviderManagerDependencies({
      getActiveProviderProfile: () => multiModelProfile,
      getProviderProfiles: () => [multiModelProfile],
      updateProviderProfile,
    },
  )

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    onChangeAppState: args => {
      appStateChanges.push(args as { newState: any; oldState: any })
    },
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame =>
      frame.includes('Provider manager') &&
      frame.includes('Edit provider'),
  )

  // Menu: Add(0), Set active Global(1), Set active Project(2), Edit(3),
  // Delete(4), Done(5). Step down one confirmed press at a time: blind
  // j-writes can land before Ink attaches the menu Select's key listener and
  // leave the cursor short of Edit.
  await pressUntilFocused(
    mounted.stdin,
    mounted.getOutput,
    'j',
    'Edit provider',
  )
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame =>
      frame.includes('Edit provider') &&
      frame.includes('Multi Model Provider'),
  )

  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame =>
      frame.includes('Edit provider profile') &&
      frame.includes('Step 1 of 4'),
  )

  mounted.stdin.write('\r')
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Step 2 of 4'),
  )

  mounted.stdin.write('\r')
  await waitForFrameOutput(
    mounted.getOutput,
    // Step 3 is now the API key (the form asks for it before the model).
    frame => frame.includes('Step 3 of 4') && frame.includes('API key'),
  )

  // Submitting the API key routes OpenAI-compatible providers to the model
  // discovery screen. With discovery mocked to return null, it lands on the
  // "unavailable" state with "Enter manually" focused.
  mounted.stdin.write('\r')
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Choose a model') && frame.includes('Enter manually'),
  )

  // "Enter manually" drops back to the model text step with the current
  // multi-model value preserved. "Enter manually" already starts focused, so
  // there is no navigation key to confirm this Select is listening — step down
  // to "Back" and back up, which both waits for the listener and restores the
  // focus. A blind Enter on the frame that first paints this Select reaches no
  // listener at all and the screen never advances, which is how this timed out
  // on CI.
  await pressUntilFocused(mounted.stdin, mounted.getOutput, 'j', 'Back')
  await pressUntilFocused(
    mounted.stdin,
    mounted.getOutput,
    'k',
    'Enter manually',
  )
  mounted.stdin.write('\r')
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Step 4 of 4') && frame.includes('Default model'),
  )

  mounted.stdin.write('\r')

  await waitForCondition(() => updateProviderProfile.mock.calls.length > 0)
  await waitForCondition(() =>
    appStateChanges.some(
      ({ newState, oldState }) =>
        newState.mainLoopModel === 'gpt-5.4' &&
        oldState.mainLoopModel !== newState.mainLoopModel,
    ),
  )

  expect(updateProviderProfile).toHaveBeenCalledWith(
    'provider_multi_model',
    expect.objectContaining({
      model: 'gpt-5.4; gpt-5.4-mini',
    }),
  )
  expect(
    appStateChanges.some(
      ({ newState }) =>
        newState.mainLoopModel === 'gpt-5.4' &&
        newState.mainLoopModelForSession === null,
    ),
  ).toBe(true)
  expect(
    appStateChanges.some(
      ({ newState }) => newState.mainLoopModel === 'gpt-5.4; gpt-5.4-mini',
    ),
  ).toBe(false)

  await mounted.dispose()
})

test('ProviderManager discovers OpenAI-compatible models and saves the picked one', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const profile = {
    id: 'provider_openai_discovery',
    provider: 'openai',
    name: 'Discovery Provider',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5.4',
    apiKey: 'sk-test',
  }

  const updateProviderProfile = mock(() => profile)

  mockProviderManagerDependencies({
    getActiveProviderProfile: () => profile,
    getProviderProfiles: () => [profile],
    updateProviderProfile,
    // Return the list out of order to also prove alphabetical sorting; the
    // current model (gpt-5.4) is an exact match so it starts focused.
    listOpenAICompatibleModelsDetailed: async () => ({
      ok: true,
      ids: ['gpt-5.4-mini', 'gpt-5.4'],
    }),
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {})

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Provider manager') && frame.includes('Edit provider'),
  )

  // Menu: Add(0), Set active Global(1), Set active Project(2), Edit(3), ...
  await pressUntilFocused(
    mounted.stdin,
    mounted.getOutput,
    'j',
    'Edit provider',
  )
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Edit provider') && frame.includes('Discovery Provider'),
  )
  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Edit provider profile') && frame.includes('Step 1 of 4'),
  )

  mounted.stdin.write('\r') // name
  await waitForFrameOutput(mounted.getOutput, frame => frame.includes('Step 2 of 4'))
  mounted.stdin.write('\r') // baseUrl
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Step 3 of 4') && frame.includes('API key'),
  )

  // Submitting the API key opens the discovery screen. The list is sorted, so
  // the current model (gpt-5.4) is at index 0 and starts focused; gpt-5.4-mini
  // sorts right after it.
  mounted.stdin.write('\r')
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Choose a model') && frame.includes('gpt-5.4-mini'),
  )

  // Move focus down one row and pick a DIFFERENT model than the current one.
  // Landing on gpt-5.4-mini after a single step proves the list actually
  // rendered, that it is ordered (gpt-5.4 before gpt-5.4-mini), and that the
  // current model was the initial focus — none of which a "just accept the
  // pre-focused value" test would catch.
  await pressUntilFocused(
    mounted.stdin,
    mounted.getOutput,
    'j',
    'gpt-5.4-mini',
  )
  mounted.stdin.write('\r')
  await waitForCondition(() => updateProviderProfile.mock.calls.length > 0)

  expect(updateProviderProfile).toHaveBeenCalledWith(
    'provider_openai_discovery',
    expect.objectContaining({ model: 'gpt-5.4-mini' }),
  )

  await mounted.dispose()
})

test('ProviderManager shows the API-key reason when discovery is unauthorized', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const profile = {
    id: 'provider_openai_401',
    provider: 'openai',
    name: 'Unauthorized Provider',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-5.4',
    apiKey: 'sk-bad',
  }

  mockProviderManagerDependencies({
    getActiveProviderProfile: () => profile,
    getProviderProfiles: () => [profile],
    updateProviderProfile: () => profile,
    listOpenAICompatibleModelsDetailed: async () => ({
      ok: false,
      reason: 'unauthorized',
      status: 401,
    }),
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {})

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Provider manager') && frame.includes('Edit provider'),
  )

  await pressUntilFocused(mounted.stdin, mounted.getOutput, 'j', 'Edit provider')
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Edit provider') && frame.includes('Unauthorized Provider'),
  )
  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Edit provider profile') && frame.includes('Step 1 of 4'),
  )

  mounted.stdin.write('\r') // name
  await waitForFrameOutput(mounted.getOutput, frame => frame.includes('Step 2 of 4'))
  mounted.stdin.write('\r') // baseUrl
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Step 3 of 4') && frame.includes('API key'),
  )

  // Submitting the API key opens the discovery screen, which must NAME the
  // rejected key (HTTP 401) instead of the old generic failure line.
  mounted.stdin.write('\r')
  const failureFrame = await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Choose a model') && frame.includes('HTTP 401'),
  )
  expect(failureFrame).toContain('rejected the API key')

  await mounted.dispose()
})

test('ProviderManager manual model step starts empty from a preset, keeps the value when editing', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const activeProfile = {
    id: 'provider_edit_keep',
    provider: 'openai',
    name: 'Edit Keep Provider',
    baseUrl: 'https://api.openai.com/v1',
    model: 'saved-model-id',
    apiKey: 'sk-test',
  }

  mockProviderManagerDependencies({
    getActiveProviderProfile: () => activeProfile,
    getProviderProfiles: () => [activeProfile],
    updateProviderProfile: () => activeProfile,
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {})

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Provider manager') && frame.includes('Add provider'),
  )

  // EDIT path first: editing an existing profile keeps its saved model when
  // falling back to the manual model step.
  await pressUntilFocused(mounted.stdin, mounted.getOutput, 'j', 'Edit provider')
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Edit provider') && frame.includes('Edit Keep Provider'),
  )
  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Edit provider profile') && frame.includes('Step 1 of 4'),
  )

  mounted.stdin.write('\r') // name
  await waitForFrameOutput(mounted.getOutput, frame => frame.includes('Step 2 of 4'))
  mounted.stdin.write('\r') // baseUrl
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Step 3 of 4') && frame.includes('API key'),
  )
  mounted.stdin.write('\r') // apiKey -> discovery fails (default not_found mock)
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Choose a model') && frame.includes('Enter manually'),
  )

  // Pick "Enter manually": the edit keeps the saved value.
  await pressUntilFocused(mounted.stdin, mounted.getOutput, 'j', 'Enter manually')
  await confirmFocusedRow(mounted.stdin, mounted.getOutput, 'Enter manually')
  const editManualFrame = await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Step 4 of 4'),
  )
  expect(editManualFrame).toContain('saved-model-id')

  // CREATE path: add from a preset whose default was NOT confirmed by the
  // provider — the manual step must start EMPTY, not with the preset default.
  // Walk back out of the form: model → apiKey → baseUrl → name → menu (4 Escs;
  // a 5th would hit the menu's own Esc handler).
  mounted.stdin.write('\x1b')
  await Bun.sleep(50)
  mounted.stdin.write('\x1b')
  await Bun.sleep(50)
  mounted.stdin.write('\x1b')
  await Bun.sleep(50)
  mounted.stdin.write('\x1b')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Provider manager') && frame.includes('Add provider'),
  )
  // Focus may be preserved on 'Edit provider' after returning to the menu;
  // walk up to 'Add provider' (a no-op when it is already focused) before
  // confirming.
  await pressUntilFocused(mounted.stdin, mounted.getOutput, 'k', 'Add provider')
  await confirmFocusedRow(mounted.stdin, mounted.getOutput, 'Add provider')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Choose provider preset'),
  )
  await navigateToPreset(mounted.stdin, 'Z.AI (GLM Coding Plan)')
  mounted.stdin.write('\r')
  // Z.AI asks how to sign in first; the API key takes the preset form.
  await waitForFrameOutput(mounted.getOutput, frame => frame.includes('Z.AI — choose authentication'))
  await pressUntilFocused(mounted.stdin, mounted.getOutput, 'j', 'Use API key')
  await confirmFocusedRow(mounted.stdin, mounted.getOutput, 'Use API key')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Create provider profile') && frame.includes('Step 1 of 4'),
  )

  mounted.stdin.write('\r') // name
  await waitForFrameOutput(mounted.getOutput, frame => frame.includes('Step 2 of 4'))
  mounted.stdin.write('\r') // baseUrl
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Step 3 of 4') && frame.includes('API key'),
  )
  mounted.stdin.write('\r') // apiKey -> discovery fails
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Choose a model') && frame.includes('Enter manually'),
  )

  await pressUntilFocused(mounted.stdin, mounted.getOutput, 'j', 'Enter manually')
  await confirmFocusedRow(mounted.stdin, mounted.getOutput, 'Enter manually')
  const createManualFrame = await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Step 4 of 4'),
  )
  // The Z.AI preset default (glm-5.2) must NOT be pre-filled here.
  expect(createManualFrame).not.toContain('glm-5.2')

  await mounted.dispose()
}, 30_000)

test('ProviderManager resolves Codex OAuth state from async storage without sync reads in render flow', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  mockProviderManagerDependencies()
  const storage = createMemorySecureStorage(
    storedLogins({ codex: { accessToken: 'codex-access-token', refreshToken: 'codex-refresh-token' } }),
  )
  const syncRead = mock(() => {
    throw new Error('sync credential read should not run in ProviderManager render flow')
  })
  const asyncRead = mock(storage.readAsync)
  _setSecureStorageForTesting({ ...storage, read: syncRead, readAsync: asyncRead })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const output = await renderProviderManagerFrame(ProviderManager, {
    waitForOutput: frame =>
      frame.includes('Provider manager') &&
      frame.includes('Log out Codex OAuth'),
  })

  expect(output).toContain('Provider manager')
  expect(output).toContain('Log out Codex OAuth')
  expect(syncRead).not.toHaveBeenCalled()
  expect(asyncRead).toHaveBeenCalled()
})

// Points CODEX_HOME at a temp dir holding a Codex CLI ChatGPT login (or none),
// so the setup screen reads a real file instead of the developer's own.
function useCodexHome(options: { withLogin: boolean }): {
  authPath: string
  cleanup: () => void
} {
  const dir = mkdtempSync(join(tmpdir(), 'claudin-pm-codex-home-'))
  const authPath = join(dir, 'auth.json')
  if (options.withLogin) {
    writeFileSync(
      authPath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          id_token: 'id-cli',
          access_token: 'access-cli',
          refresh_token: 'refresh-cli',
          account_id: 'acct_cli',
        },
      }),
      'utf8',
    )
  }
  process.env.CODEX_HOME = dir
  return { authPath, cleanup: () => rmSync(dir, { force: true, recursive: true }) }
}

async function openCodexOAuthSetup(mounted: {
  stdin: PassThrough
  getOutput: () => string
}): Promise<void> {
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Provider manager') && frame.includes('Add provider'),
  )
  mounted.stdin.write('\r')
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Choose provider preset'),
  )
  await navigateToPreset(mounted.stdin, 'Codex OAuth')
  await pressUntilFocused(mounted.stdin, mounted.getOutput, 'j', 'Codex OAuth')
  mounted.stdin.write('\r')
}

function noBrowserFlow() {
  return mock(() => ({
    state: 'waiting' as const,
    authUrl: 'https://auth.openai.com/oauth/authorize',
    browserOpened: true,
  }))
}

test('ProviderManager links an existing Codex CLI login without opening the browser', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN
  const codexHome = useCodexHome({ withLogin: true })

  const addProviderProfile = mock(
    (payload: Record<string, unknown>, options?: { makeActive?: boolean }) => ({
      id: 'provider_codex_cli',
      ...payload,
      options,
    }),
  )
  const useCodexOAuthFlow = noBrowserFlow()
  mockProviderManagerDependencies({
    addProviderProfile: addProviderProfile as unknown as (...args: never[]) => unknown,
    useCodexOAuthFlow,
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {})

  try {
    await openCodexOAuthSetup(mounted)
    await waitForFrameOutput(
      mounted.getOutput,
      frame => frame.includes('Found a Codex CLI login'),
    )
    await pressUntilFocused(mounted.stdin, mounted.getOutput, 'k', 'Use Codex CLI login')
    mounted.stdin.write('\r')

    await waitForCondition(() => addProviderProfile.mock.calls.length > 0)
    expect(addProviderProfile.mock.calls[0]?.[0]).toMatchObject({
      baseUrl: DEFAULT_CODEX_BASE_URL,
      apiKey: '',
      extras: { codexAuthPath: codexHome.authPath },
    })
    expect(addProviderProfile.mock.calls[0]?.[1]).toEqual({ makeActive: false })
    expect(useCodexOAuthFlow).not.toHaveBeenCalled()

    await waitForFrameOutput(
      mounted.getOutput,
      frame => frame.includes('Codex CLI login linked'),
    )
  } finally {
    await mounted.dispose()
    codexHome.cleanup()
  }
})

test('ProviderManager re-linking a Codex CLI login updates the linked profile instead of adding one', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN
  const codexHome = useCodexHome({ withLogin: true })

  const linkedProfile = {
    id: 'provider_codex_linked',
    provider: 'openai',
    name: 'Codex OAuth',
    baseUrl: DEFAULT_CODEX_BASE_URL,
    model: 'codexplan',
    extras: { codexAuthPath: codexHome.authPath },
  }
  const addProviderProfile = mock(() => null)
  const updateProviderProfile = mock(
    (id: unknown, payload: unknown) => ({ id, ...(payload as object) }),
  )
  mockProviderManagerDependencies({
    addProviderProfile: addProviderProfile as unknown as (...args: never[]) => unknown,
    updateProviderProfile,
    getProviderProfiles: () => [linkedProfile],
    useCodexOAuthFlow: noBrowserFlow(),
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {})

  try {
    await openCodexOAuthSetup(mounted)
    await waitForFrameOutput(mounted.getOutput, frame => frame.includes('which account?'))
    await pressUntilFocused(mounted.stdin, mounted.getOutput, 'j', 'Sign in again to Codex OAuth')
    mounted.stdin.write('\r')
    await waitForFrameOutput(
      mounted.getOutput,
      frame => frame.includes('Found a Codex CLI login'),
    )
    await pressUntilFocused(mounted.stdin, mounted.getOutput, 'k', 'Use Codex CLI login')
    mounted.stdin.write('\r')

    await waitForCondition(() => updateProviderProfile.mock.calls.length > 0)
    expect(updateProviderProfile.mock.calls[0]?.[0]).toBe('provider_codex_linked')
    expect(addProviderProfile).not.toHaveBeenCalled()
  } finally {
    await mounted.dispose()
    codexHome.cleanup()
  }
})

test('ProviderManager Codex OAuth still offers the browser next to a Codex CLI login', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN
  const codexHome = useCodexHome({ withLogin: true })

  const useCodexOAuthFlow = noBrowserFlow()
  mockProviderManagerDependencies({ useCodexOAuthFlow })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {})

  try {
    await openCodexOAuthSetup(mounted)
    await waitForFrameOutput(
      mounted.getOutput,
      frame => frame.includes('Found a Codex CLI login'),
    )
    expect(useCodexOAuthFlow).not.toHaveBeenCalled()
    await pressUntilFocused(mounted.stdin, mounted.getOutput, 'j', 'Sign in with browser')
    mounted.stdin.write('\r')

    await waitForFrameOutput(
      mounted.getOutput,
      frame => frame.includes('Browser opened'),
    )
    expect(useCodexOAuthFlow).toHaveBeenCalled()
  } finally {
    await mounted.dispose()
    codexHome.cleanup()
  }
})

test('ProviderManager Codex OAuth goes straight to the browser without a Codex CLI login', async () => {
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN
  const codexHome = useCodexHome({ withLogin: false })

  const useCodexOAuthFlow = noBrowserFlow()
  mockProviderManagerDependencies({ useCodexOAuthFlow })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {})

  try {
    await openCodexOAuthSetup(mounted)
    const frame = await waitForFrameOutput(
      mounted.getOutput,
      output => output.includes('Browser opened'),
    )
    expect(frame).not.toContain('Found a Codex CLI login')
    expect(useCodexOAuthFlow).toHaveBeenCalled()
  } finally {
    await mounted.dispose()
    codexHome.cleanup()
  }
})

test('ProviderManager hides Codex OAuth setup in bare mode', async () => {
  process.env.CLAUDIN_SIMPLE = '1'
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  mockProviderManagerDependencies()

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const output = await renderProviderManagerFrame(ProviderManager, {
    mode: 'first-run',
    waitForOutput: frame =>
      frame.includes('Set up provider') && frame.includes('OpenAI'),
  })

  expect(output).toContain('Set up provider')
  expect(output).not.toContain('Codex OAuth')
})

test('ProviderManager Bedrock preset collects awsRegion before form', async () => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const onDone = mock(() => {})
  const addProviderProfile = mock((payload: {
    provider: string
    name: string
    baseUrl: string
    model: string
    apiKey?: string
    extras?: Record<string, unknown>
  }) => ({
    id: 'provider_bedrock',
    provider: payload.provider,
    name: payload.name,
    baseUrl: payload.baseUrl,
    model: payload.model,
    apiKey: payload.apiKey,
    extras: payload.extras,
  }))

  mockProviderManagerDependencies({
    addProviderProfile: addProviderProfile as unknown as (...args: unknown[]) => unknown,
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    mode: 'first-run',
    onDone,
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Set up provider'),
  )

  await navigateToPreset(mounted.stdin, 'AWS Bedrock')
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('AWS Bedrock setup') && frame.includes('AWS region'),
  )

  // Region step is required — submitting empty must surface an error.
  mounted.stdin.write('\r')
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('AWS region is required.'),
  )

  // Type the region and submit.
  mounted.stdin.write('us-west-2\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Create provider profile'),
  )

  // Walk through name → baseUrl → model → apiKey by accepting prefilled values.
  mounted.stdin.write('\r') // name
  await Bun.sleep(20)
  mounted.stdin.write('\r') // baseUrl
  await Bun.sleep(20)
  mounted.stdin.write('\r') // model
  await Bun.sleep(20)
  mounted.stdin.write('\r') // apiKey (optional, blank ok)

  await waitForCondition(() => onDone.mock.calls.length > 0)

  expect(addProviderProfile).toHaveBeenCalled()
  const payload = addProviderProfile.mock.calls[0]?.[0] as {
    provider: string
    extras?: { awsRegion?: string }
  }
  expect(payload.provider).toBe('bedrock')
  expect(payload.extras?.awsRegion).toBe('us-west-2')

  await mounted.dispose()
})

test('ProviderManager Vertex preset collects gcpProject and gcpRegion', async () => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const onDone = mock(() => {})
  const addProviderProfile = mock((payload: {
    provider: string
    extras?: Record<string, unknown>
  }) => ({ id: 'provider_vertex', ...payload }))

  mockProviderManagerDependencies({
    addProviderProfile: addProviderProfile as unknown as (...args: unknown[]) => unknown,
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    mode: 'first-run',
    onDone,
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Set up provider'),
  )

  // Claude on Vertex lives under the one Google row: its fifth way in.
  await navigateToPreset(mounted.stdin, 'Google')
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Google — choose authentication'),
  )
  for (let i = 0; i < 4; i++) {
    mounted.stdin.write('j')
    await Bun.sleep(20)
  }
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Claude on Vertex AI setup'),
  )
  mounted.stdin.write('my-proj\r')
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('GCP region'),
  )
  mounted.stdin.write('us-central1\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Create provider profile'),
  )
  // Accept all prefilled values.
  mounted.stdin.write('\r')
  await Bun.sleep(20)
  mounted.stdin.write('\r')
  await Bun.sleep(20)
  mounted.stdin.write('\r')
  await Bun.sleep(20)
  mounted.stdin.write('\r')

  await waitForCondition(() => onDone.mock.calls.length > 0)

  const payload = addProviderProfile.mock.calls[0]?.[0] as {
    provider: string
    extras?: { gcpProject?: string; gcpRegion?: string }
  }
  expect(payload.provider).toBe('vertex')
  expect(payload.extras?.gcpProject).toBe('my-proj')
  expect(payload.extras?.gcpRegion).toBe('us-central1')

  await mounted.dispose()
})

test('ProviderManager Google → Vertex AI · Gemini collects the project and region, and asks for the model by hand', async () => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const onDone = mock(() => {})
  const addProviderProfile = mock((payload: {
    provider: string
    extras?: Record<string, unknown>
  }) => ({ id: 'provider_gemini_vertex', ...payload }))

  mockProviderManagerDependencies({
    addProviderProfile: addProviderProfile as unknown as (...args: unknown[]) => unknown,
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    mode: 'first-run',
    onDone,
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Set up provider'),
  )

  await navigateToPreset(mounted.stdin, 'Google')
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Google — choose authentication'),
  )
  // Vertex AI · Gemini is the fourth row.
  for (let i = 0; i < 3; i++) {
    mounted.stdin.write('j')
    await Bun.sleep(20)
  }
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Gemini on Vertex AI setup'),
  )
  mounted.stdin.write('my-proj\r')
  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('GCP region'),
  )
  mounted.stdin.write('global\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Create provider profile'),
  )
  // Accept all prefilled values; Vertex skips the model list and keeps the
  // preset's model in the plain text step.
  mounted.stdin.write('\r')
  await Bun.sleep(20)
  mounted.stdin.write('\r')
  await Bun.sleep(20)
  mounted.stdin.write('\r')
  await Bun.sleep(20)
  mounted.stdin.write('\r')

  await waitForCondition(() => onDone.mock.calls.length > 0)
  expect(mounted.getOutput()).not.toContain('Fetching models')

  const payload = addProviderProfile.mock.calls[0]?.[0] as {
    provider: string
    baseUrl: string
    model: string
    extras?: { gcpProject?: string; gcpRegion?: string }
  }
  expect(payload.provider).toBe('gemini')
  expect(payload.baseUrl).toBe('https://aiplatform.googleapis.com')
  expect(payload.model).toBe('gemini-3-flash-preview')
  expect(payload.extras?.gcpProject).toBe('my-proj')
  expect(payload.extras?.gcpRegion).toBe('global')

  await mounted.dispose()
})

test('ProviderManager Foundry preset collects azureResource', async () => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const onDone = mock(() => {})
  const addProviderProfile = mock((payload: {
    provider: string
    extras?: Record<string, unknown>
  }) => ({ id: 'provider_foundry', ...payload }))

  mockProviderManagerDependencies({
    addProviderProfile: addProviderProfile as unknown as (...args: unknown[]) => unknown,
  })

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    mode: 'first-run',
    onDone,
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Set up provider'),
  )

  await navigateToPreset(mounted.stdin, 'Azure AI Foundry')
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Azure AI Foundry setup'),
  )
  mounted.stdin.write('my-foundry-rg\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Create provider profile'),
  )
  mounted.stdin.write('\r')
  await Bun.sleep(20)
  mounted.stdin.write('\r')
  await Bun.sleep(20)
  mounted.stdin.write('\r')
  await Bun.sleep(20)
  mounted.stdin.write('\r')

  await waitForCondition(() => onDone.mock.calls.length > 0)

  const payload = addProviderProfile.mock.calls[0]?.[0] as {
    provider: string
    extras?: { azureResource?: string }
  }
  expect(payload.provider).toBe('foundry')
  expect(payload.extras?.azureResource).toBe('my-foundry-rg')

  await mounted.dispose()
})

test('ProviderManager Anthropic preset shows OAuth vs API-key choice', async () => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const onDone = mock(() => {})
  mockProviderManagerDependencies()

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    mode: 'first-run',
    onDone,
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Set up provider'),
  )

  await navigateToPreset(mounted.stdin, 'Anthropic')
  mounted.stdin.write('\r')

  const choiceFrame = await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Anthropic') && frame.includes('Sign in with web'),
  )

  expect(choiceFrame).toContain('Sign in with web')
  expect(choiceFrame).toContain('Use API key')

  await mounted.dispose()
})

test('ProviderManager Moonshot AI preset shows OAuth vs API-key choice', async () => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const onDone = mock(() => {})
  mockProviderManagerDependencies()

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    mode: 'first-run',
    onDone,
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Set up provider'),
  )

  await navigateToPreset(mounted.stdin, 'Moonshot AI')
  mounted.stdin.write('\r')

  const choiceFrame = await waitForFrameOutput(
    mounted.getOutput,
    frame =>
      frame.includes('Moonshot AI') && frame.includes('Sign in with web'),
  )

  expect(choiceFrame).toContain('Sign in with web')
  expect(choiceFrame).toContain('Use API key')

  await mounted.dispose()
})

test('ProviderManager Anthropic API-key path leads to form', async () => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  const onDone = mock(() => {})
  mockProviderManagerDependencies()

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  const mounted = await mountProviderManager(ProviderManager, {
    mode: 'first-run',
    onDone,
  })

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Set up provider'),
  )

  await navigateToPreset(mounted.stdin, 'Anthropic')
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Sign in with web'),
  )
  // Move down to "Use API key" and press enter.
  mounted.stdin.write('j')
  await Bun.sleep(25)
  mounted.stdin.write('\r')

  await waitForFrameOutput(
    mounted.getOutput,
    frame => frame.includes('Create provider profile'),
  )

  await mounted.dispose()
})

test('the provider manager menu leaves importing to /import', async () => {
  delete process.env.CLAUDIN_USE_GITHUB
  delete process.env.GITHUB_TOKEN
  delete process.env.GH_TOKEN

  mockProviderManagerDependencies()

  // An unmigrated ~/.claude/ used to add an "Import from Claude Code" row here.
  // Override only legacyClaudeDirExists; do NOT replace migrateLegacyClaudeDir
  // (binding leaks to commands/provider/migrate.test.tsx) and do NOT mock
  // config.js (that mock leaks into the other config-reading suites).
  mock.module('src/platform/config/claudinMigration.js', () => ({
    ...realClaudinMigrationForPm,
    legacyClaudeDirExists: () => true,
    shouldShowMigrationBanner: () => false,
  }))

  const nonce = `${Date.now()}-${Math.random()}`
  const { ProviderManager } = await import(`./ProviderManager.js?ts=${nonce}`)
  // Anchored on a row that IS expected, so the absence below cannot pass
  // merely because the menu had not rendered yet.
  const output = await renderProviderManagerFrame(ProviderManager, {
    waitForOutput: frame => frame.includes('Set active provider (Global)'),
  })

  expect(output).toContain('Provider manager')
  expect(output).not.toContain('Import from Claude Code')
})

describe('parseCustomHeaders', () => {
  test('parses a single valid line', () => {
    expect(parseCustomHeaders('X-Custom: foo')).toEqual({ 'X-Custom': 'foo' })
  })

  test('splits on the first colon only — preserves URL-shaped values', () => {
    expect(parseCustomHeaders('Forward: https://api.example.com/v1')).toEqual({
      Forward: 'https://api.example.com/v1',
    })
  })

  test('drops invalid lines (no colon, empty key, empty value, blank)', () => {
    const text = 'no-colon-line\n: empty-key\nKey: \n  \n'
    expect(parseCustomHeaders(text)).toEqual({})
  })

  test('trims whitespace from keys and values', () => {
    expect(parseCustomHeaders('  X-Foo  :   bar  ')).toEqual({ 'X-Foo': 'bar' })
  })

  test('handles mixed valid + invalid lines across CRLF and LF separators', () => {
    const text = 'X-A: 1\r\nbroken\nX-B: two\r\n: nope\nX-C:three'
    expect(parseCustomHeaders(text)).toEqual({
      'X-A': '1',
      'X-B': 'two',
      'X-C': 'three',
    })
  })
})
