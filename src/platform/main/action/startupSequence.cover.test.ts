// Cover for startupSequence.ts — the three helpers main.tsx runs after the
// trust dialog — written ahead of the remote-mode deletion, which drops
// `remoteSessionUrl`, `remoteConnectionStatus` and `remoteBackgroundTaskCount`
// from the initial AppState. Nothing here reads those three fields: the
// AppState assertions pick the surviving ones by name, so every test passes
// unchanged once the lines are gone.
//
// runPostHeadlessGuards: a shutdown already under way (process.exitCode set)
// stops startup before anything runs; LSP starts unless settings switch it
// off; an invalid settings file opens the dialog — MCP errors excluded, never
// for OpenAI-compatible, Codex or Copilot profiles, never in print mode — and
// startup waits for it; every model list is asked for; quota, bootstrap and
// fast-mode warm-ups run outside --bare and fast mode resolves from the cache
// under it; the interactive path pre-fetches the example commands; --mcp-config
// servers override the file ones and SDK servers are split from the rest.
//
// runMcpHooksAndTelemetry: print mode connects nothing up front; interactive
// mode prefetches the local and claude.ai servers and merges them by name;
// SessionStart hooks start with the agent type and model, except for
// init/maintenance/--continue/--resume; the thinking config from --thinking,
// MAX_THINKING_TOKENS, maxThinkingTokens and the settings default; the
// start/exit diagnostics; the PID file, the session name and the count.
//
// runInteractiveStartupBlock: the initial AppState (verbose, the subagent and
// expanded views, the remote-control bridge fields, the teammate plan mode,
// the initial notifications, the initial message, effort), the CLI prompt's
// history entry, the MCP tools handed back, and the numStartups bump.
//
// Each helper is driven through its own input/deps objects. What it starts
// (prefetches, LSP, dialogs, hooks, the session registry, history) is a
// `spyOn` on the owning module, restored after each test, so nothing reaches
// the network, ~/.claudin or the developer's history. The settings it reads
// are pinned with setFlagSettingsInline, the config dir is a temp dir, the
// active provider is pinned, and the global-config keys a test sets are put
// back. The exitCode guard runs in a child `bun test` (see
// __testutils__/postHeadlessExitDriver.ts for why).
//
// Not reachable under `bun test`: the ignored-autoMode-settings notification
// (startupSequence.ts:451-460) sits behind feature('TRANSCRIPT_CLASSIFIER'),
// which reads false here.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import * as exampleCommandsModule from 'src/commands/exampleCommands.js'
import * as historyModule from 'src/agent/history.js'
import * as mcpClientModule from 'src/mcp/client.js'
import { getFlagSettingsInline, setFlagSettingsInline } from 'src/platform/bootstrap/state.js'
import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import type { GlobalConfig } from 'src/platform/config/config.js'
import * as lspManagerModule from 'src/platform/lsp/manager.js'
import {
  type RunInteractiveStartupBlockInput,
  type RunMcpHooksAndTelemetryInput,
  type RunPostHeadlessGuardsInput,
  runInteractiveStartupBlock,
  runMcpHooksAndTelemetry,
  runPostHeadlessGuards,
} from 'src/platform/main/action/startupSequence.js'
import * as settingsModule from 'src/platform/settings/settings.js'
import { getInitialSettings } from 'src/platform/settings/settings.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import * as limitsModule from 'src/providers/claudeAiLimits.js'
import { getInitialEffortSetting } from 'src/providers/effort/effort.js'
import * as fastModeModule from 'src/providers/fastMode.js'
import * as codexRefreshModule from 'src/providers/model/codexModelRefresh.js'
import * as copilotCatalogModule from 'src/providers/model/copilotModelCatalog.js'
import * as ollamaModule from 'src/providers/model/ollamaModels.js'
import * as openaiDiscoveryModule from 'src/providers/model/openaiModelDiscovery.js'
import * as activeProviderModule from 'src/providers/presets/activeProvider.js'
import type { ResolvedProvider, Transport } from 'src/providers/presets/activeProvider.js'
import * as geminiModelsModule from 'src/providers/shims/gemini/models.js'
import * as bootstrapModule from 'src/providers/transport/bootstrap.js'
import * as concurrentSessionsModule from 'src/sessions/concurrentSessions.js'
import * as instanceSessionsModule from 'src/sessions/instanceSessions.js'
import * as sessionStartModule from 'src/sessions/sessionStart.js'
import * as cleanupRegistryModule from 'src/shared/cleanupRegistry.js'
import * as diagLogsModule from 'src/shared/diagLogs.js'
import * as logModule from 'src/shared/log.js'
import * as dialogLaunchersModule from 'src/terminal/dialogLaunchers.js'
import { IDLE_SPECULATION_STATE } from 'src/terminal/state/AppStateStore.js'

const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..')
const EXIT_DRIVER = join(import.meta.dir, '..', '__testutils__', 'postHeadlessExitDriver.ts')

// MACRO is inlined by the build; under `bun test` it exists only if some
// earlier file defined it. runMcpHooksAndTelemetry reads MACRO.VERSION.
const macroHolder = globalThis as { MACRO?: { VERSION: string } }
const definedMacro = macroHolder.MACRO === undefined
if (definedMacro) macroHolder.MACRO = { VERSION: '0.0.0-startup-cover' }

const ENV_KEYS = [
  'CLAUDIN_CONFIG_DIR',
  'CLAUDIN_SIMPLE',
  'CLAUDIN_DISABLE_NONESSENTIAL_TRAFFIC',
  'ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC',
  'MAX_THINKING_TOKENS',
  'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS',
] as const
const savedEnv = new Map<string, string | undefined>(ENV_KEYS.map(key => [key, process.env[key]]))

const CONFIG_KEYS = [
  'numStartups',
  'verbose',
  'collapseSubagentProgress',
  'showSpinnerTree',
  'showExpandedTodos',
  'remoteControlAtStartup',
] as const satisfies ReadonlyArray<keyof GlobalConfig>
let savedConfig: Partial<GlobalConfig> = {}
let savedFlagSettings: Record<string, unknown> | null = null
let configDir = ''

// The resolver every provider-gated branch reads; `null` is no profile, which
// the tree treats as the Anthropic API.
let activeProvider: ResolvedProvider | null = null

type Restorable = { mockRestore: () => void }
const spies: Restorable[] = []

/** spyOn + mockImplementation, restored after the test. */
function stub<T extends object>(owner: T, key: keyof T & string, impl: (...args: never[]) => unknown) {
  const spy = spyOn(owner, key as never) as unknown as {
    mockImplementation: (fn: (...args: never[]) => unknown) => unknown
    mock: { calls: unknown[][] }
  } & Restorable
  spy.mockImplementation(impl)
  spies.push(spy)
  return spy
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

function setFlagSettings(settings: Record<string, unknown> | null): void {
  setFlagSettingsInline(settings)
  resetSettingsCache()
}

function setConfig(patch: Partial<GlobalConfig>): void {
  saveGlobalConfig(current => ({ ...current, ...patch }))
}

beforeAll(() => {
  configDir = realpathSync(mkdtempSync(join(tmpdir(), 'startup-sequence-cfg-')))
  savedFlagSettings = getFlagSettingsInline()
  const config = getGlobalConfig()
  savedConfig = Object.fromEntries(CONFIG_KEYS.map(key => [key, config[key]]))
})

beforeEach(() => {
  process.env.CLAUDIN_CONFIG_DIR = configDir
  // essential-traffic: whatever the developer's shell exports, no warm-up may
  // decide to reach a server even if a stub below were lifted.
  process.env.CLAUDIN_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  delete process.env.ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC
  delete process.env.CLAUDIN_SIMPLE
  delete process.env.MAX_THINKING_TOKENS
  delete process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS
  setFlagSettings(null)
  activeProvider = null
  stub(activeProviderModule, 'tryGetActiveProvider', () => activeProvider)
  stub(globalThis, 'fetch', async () => {
    throw new Error('startupSequence.cover: no network')
  })
})

afterEach(() => {
  // Last in, first out: a property spied twice must unwind to the original.
  for (const spy of spies.splice(0).reverse()) spy.mockRestore()
  setConfig(savedConfig)
  setFlagSettings(savedFlagSettings)
  for (const key of ENV_KEYS) restoreEnv(key, key === 'CLAUDIN_CONFIG_DIR' ? configDir : savedEnv.get(key))
})

afterAll(() => {
  restoreEnv('CLAUDIN_CONFIG_DIR', savedEnv.get('CLAUDIN_CONFIG_DIR'))
  if (definedMacro) delete macroHolder.MACRO
  rmSync(configDir, { recursive: true, force: true })
})

function provider(transport: Transport): ResolvedProvider {
  return { transport, baseUrl: 'http://127.0.0.1:9', model: 'stub-model', name: `stub ${transport}` }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

// ---------------------------------------------------------------------------
// runPostHeadlessGuards
// ---------------------------------------------------------------------------

/** Everything runPostHeadlessGuards starts, recorded in call order. */
function stubGuardEffects(events: string[]) {
  const record = (name: string, value?: unknown) => () => {
    events.push(name)
    return value
  }
  return {
    lsp: stub(lspManagerModule, 'initializeLspServerManager', record('lsp')),
    ollama: stub(ollamaModule, 'prefetchOllamaModels', record('ollama')),
    openai: stub(openaiDiscoveryModule, 'prefetchOpenAICompatibleModels', record('openai', Promise.resolve())),
    gemini: stub(geminiModelsModule, 'refreshGeminiModelOptions', record('gemini', Promise.resolve())),
    copilot: stub(copilotCatalogModule, 'prefetchCopilotModelCatalog', record('copilot')),
    codex: stub(codexRefreshModule, 'prefetchCodexAccountModels', record('codex', Promise.resolve())),
    quota: stub(limitsModule, 'checkQuotaStatus', record('quota', Promise.resolve())),
    bootstrap: stub(bootstrapModule, 'fetchBootstrapData', record('bootstrap', Promise.resolve())),
    fastMode: stub(fastModeModule, 'prefetchFastModeStatus', record('fastMode', Promise.resolve())),
    fastModeCache: stub(fastModeModule, 'resolveFastModeStatusFromCache', record('fastModeCache')),
    examples: stub(exampleCommandsModule, 'refreshExampleCommands', record('examples', Promise.resolve())),
  }
}

type SettingsError = { path: string; message: string; file?: string; mcpErrorMetadata?: Record<string, unknown> }

const BAD_MODE: SettingsError = {
  file: '.claudin/settings.json',
  path: 'permissions.defaultMode',
  message: 'Invalid enum value',
}
const BAD_MCP: SettingsError = {
  file: '.mcp.json',
  path: 'mcpServers.broken',
  message: 'Missing command',
  mcpErrorMetadata: { scope: 'project', serverName: 'broken', severity: 'error' },
}

function stubSettingsErrors(errors: SettingsError[]) {
  return stub(settingsModule, 'getSettingsWithErrors', () => ({ settings: {}, errors }))
}

type DialogCall = { root: unknown; settingsErrors: SettingsError[]; onExit: unknown }

function stubDialog(events: string[], until: Promise<void> = Promise.resolve()) {
  const calls: DialogCall[] = []
  stub(dialogLaunchersModule, 'launchInvalidSettingsDialog', ((root: unknown, props: Omit<DialogCall, 'root'>) => {
    events.push('dialog')
    calls.push({ root, ...props })
    return until
  }) as never)
  return calls
}

function guardsInput(over: Partial<RunPostHeadlessGuardsInput> = {}): RunPostHeadlessGuardsInput {
  return {
    options: {},
    ctx: {},
    root: { marker: 'ink-root' },
    isNonInteractiveSession: true,
    dynamicMcpConfig: {},
    mcpConfigPromise: Promise.resolve({ servers: {} }),
    ...over,
  } as RunPostHeadlessGuardsInput
}

const MODEL_LISTS = ['ollama', 'openai', 'gemini', 'copilot', 'codex']

describe('runPostHeadlessGuards', () => {
  test('a shutdown already under way stops startup before anything runs', () => {
    // A child process, because the parent cannot put process.exitCode back.
    const env: Record<string, string | undefined> = {
      ...process.env,
      CLAUDIN_CONFIG_DIR: configDir,
      CLAUDIN_SIMPLE: '1',
      CLAUDIN_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDIN_CODEX_MODELS_FETCH: '0',
    }
    delete env.ANTHROPIC_DISABLE_NONESSENTIAL_TRAFFIC
    const child = Bun.spawnSync([process.execPath, 'test', EXIT_DRIVER], {
      cwd: REPO_ROOT,
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const stdout = child.stdout.toString()
    const line = stdout.split('\n').find(text => text.startsWith('{"result"'))
    expect(child.exitCode, `child stderr:\n${child.stderr.toString()}`).toBe(0)
    expect(line, `no result line in:\n${stdout}`).toBeDefined()
    expect(JSON.parse(line!)).toEqual({ result: { exited: true }, awaited: false })
  }, 60_000)

  test('--mcp-config servers override the file ones, and SDK servers are split from the rest', async () => {
    stubGuardEffects([])
    const fromFile = {
      repo: { type: 'stdio', command: 'repo-server', scope: 'project' },
      shared: { type: 'stdio', command: 'file-version', scope: 'user' },
    }
    const fromFlag = {
      shared: { type: 'stdio', command: 'flag-version', scope: 'dynamic' },
      inProcess: { type: 'sdk', name: 'inProcess' },
    }
    const result = await runPostHeadlessGuards(
      guardsInput({ dynamicMcpConfig: fromFlag, mcpConfigPromise: Promise.resolve({ servers: fromFile }) }),
    )
    expect(result).toEqual({
      exited: false,
      allMcpConfigs: { repo: fromFile.repo, shared: fromFlag.shared, inProcess: fromFlag.inProcess },
      sdkMcpConfigs: { inProcess: fromFlag.inProcess },
      regularMcpConfigs: { repo: fromFile.repo, shared: fromFlag.shared },
    } as never)
  })

  test('every model list is asked for at startup, in print mode too', async () => {
    const events: string[] = []
    stubGuardEffects(events)
    await runPostHeadlessGuards(guardsInput())
    for (const name of MODEL_LISTS) expect(events.filter(event => event === name)).toEqual([name])
  })

  test('outside --bare it warms quota, bootstrap data and fast mode', async () => {
    const events: string[] = []
    const effects = stubGuardEffects(events)
    await runPostHeadlessGuards(guardsInput())
    expect(effects.quota.mock.calls).toHaveLength(1)
    expect(effects.bootstrap.mock.calls).toHaveLength(1)
    expect(effects.fastMode.mock.calls).toHaveLength(1)
    expect(effects.fastModeCache.mock.calls).toHaveLength(0)
  })

  test('--bare skips the warm-ups and resolves fast mode from the cache', async () => {
    process.env.CLAUDIN_SIMPLE = '1'
    const events: string[] = []
    const effects = stubGuardEffects(events)
    await runPostHeadlessGuards(guardsInput())
    expect(effects.quota.mock.calls).toHaveLength(0)
    expect(effects.bootstrap.mock.calls).toHaveLength(0)
    expect(effects.fastMode.mock.calls).toHaveLength(0)
    expect(effects.fastModeCache.mock.calls).toHaveLength(1)
    // The model lists are not warm-ups: --bare asks for them all the same.
    for (const name of MODEL_LISTS) expect(events).toContain(name)
  })

  test('a failed quota check is logged, not thrown', async () => {
    stubGuardEffects([])
    const failure = new Error('quota endpoint down')
    stub(limitsModule, 'checkQuotaStatus', () => Promise.reject(failure))
    const logged: unknown[] = []
    stub(logModule, 'logError', ((error: unknown) => {
      logged.push(error)
    }) as never)
    const result = await runPostHeadlessGuards(guardsInput())
    expect(result.exited).toBe(false)
    await Promise.resolve()
    expect(logged).toContain(failure)
  })

  test('LSP starts when the settings leave it on', async () => {
    const effects = stubGuardEffects([])
    await runPostHeadlessGuards(guardsInput())
    expect(effects.lsp.mock.calls).toHaveLength(1)
  })

  test('LSP does not start when the settings switch it off', async () => {
    setFlagSettings({ lsp: { enabled: false } })
    const effects = stubGuardEffects([])
    await runPostHeadlessGuards(guardsInput())
    expect(effects.lsp.mock.calls).toHaveLength(0)
  })

  test('the interactive path pre-fetches the example commands', async () => {
    stubSettingsErrors([])
    stubDialog([])
    const effects = stubGuardEffects([])
    await runPostHeadlessGuards(guardsInput({ isNonInteractiveSession: false }))
    expect(effects.examples.mock.calls).toHaveLength(1)
  })

  test('print mode does not', async () => {
    const effects = stubGuardEffects([])
    await runPostHeadlessGuards(guardsInput({ isNonInteractiveSession: true }))
    expect(effects.examples.mock.calls).toHaveLength(0)
  })

  test('an invalid settings file opens the dialog with the non-MCP errors, and startup waits for it', async () => {
    const events: string[] = []
    stubGuardEffects(events)
    stubSettingsErrors([BAD_MODE, BAD_MCP])
    const dialogClosed = deferred()
    const calls = stubDialog(events, dialogClosed.promise)
    const input = guardsInput({ isNonInteractiveSession: false })

    let settled = false
    const running = runPostHeadlessGuards(input).then(result => {
      settled = true
      return result
    })
    // Let everything that is not waiting on the dialog run.
    for (let i = 0; i < 20; i++) await Promise.resolve()

    expect(calls).toHaveLength(1)
    expect(calls[0]!.root).toBe(input.root)
    expect(calls[0]!.settingsErrors).toEqual([BAD_MODE])
    expect(typeof calls[0]!.onExit).toBe('function')
    expect(settled).toBe(false)
    expect(events).toEqual(['lsp', 'dialog'])

    dialogClosed.resolve()
    const result = await running
    expect(result.exited).toBe(false)
    expect(events.indexOf('dialog')).toBeLessThan(events.indexOf('ollama'))
  })

  test('errors that are all MCP errors do not open the dialog', async () => {
    const events: string[] = []
    stubGuardEffects(events)
    stubSettingsErrors([BAD_MCP])
    const calls = stubDialog(events)
    await runPostHeadlessGuards(guardsInput({ isNonInteractiveSession: false }))
    expect(calls).toHaveLength(0)
  })

  test.each(['openai_compat', 'codex_responses', 'github_copilot'] as const)(
    'a %s profile never sees the settings dialog',
    async transport => {
      activeProvider = provider(transport)
      stubGuardEffects([])
      stubSettingsErrors([BAD_MODE])
      const calls = stubDialog([])
      await runPostHeadlessGuards(guardsInput({ isNonInteractiveSession: false }))
      expect(calls).toHaveLength(0)
    },
  )

  test.each(['anthropic', 'gemini'] as const)('a %s profile does see it', async transport => {
    activeProvider = provider(transport)
    stubGuardEffects([])
    stubSettingsErrors([BAD_MODE])
    const calls = stubDialog([])
    await runPostHeadlessGuards(guardsInput({ isNonInteractiveSession: false }))
    expect(calls).toHaveLength(1)
  })

  test('print mode never opens it', async () => {
    stubGuardEffects([])
    stubSettingsErrors([BAD_MODE])
    const calls = stubDialog([])
    await runPostHeadlessGuards(guardsInput({ isNonInteractiveSession: true }))
    expect(calls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// runMcpHooksAndTelemetry
// ---------------------------------------------------------------------------

type McpResult = { clients: unknown[]; tools: Array<{ name: string }>; commands: Array<{ name: string }> }
const EMPTY_MCP: McpResult = { clients: [], tools: [], commands: [] }

function stubTelemetryEffects(opts: { registered?: Promise<boolean> } = {}) {
  const diag: unknown[][] = []
  const cleanups: Array<() => Promise<void>> = []
  return {
    diag,
    cleanups,
    hooks: stub(sessionStartModule, 'processSessionStartHooks', () => Promise.resolve([])),
    track: stub(instanceSessionsModule, 'trackInstanceSessions', () => undefined),
    register: stub(concurrentSessionsModule, 'registerSession', () => opts.registered ?? Promise.resolve(false)),
    name: stub(concurrentSessionsModule, 'updateSessionName', () => Promise.resolve()),
    count: stub(concurrentSessionsModule, 'countConcurrentSessions', () => Promise.resolve(1)),
    diagLog: stub(diagLogsModule, 'logForDiagnosticsNoPII', ((...args: unknown[]) => {
      diag.push(args)
    }) as never),
    cleanup: stub(cleanupRegistryModule, 'registerCleanup', ((fn: () => Promise<void>) => {
      cleanups.push(fn)
      return () => {}
    }) as never),
  }
}

function stubMcpPrefetch(results: Map<object, McpResult | Error>) {
  return stub(mcpClientModule, 'prefetchAllMcpResources', ((configs: object) => {
    const result = results.get(configs)
    if (result instanceof Error) return Promise.reject(result)
    return Promise.resolve(result ?? EMPTY_MCP)
  }) as never)
}

function hooksInput(over: Partial<RunMcpHooksAndTelemetryInput> = {}): RunMcpHooksAndTelemetryInput {
  return {
    options: {},
    ctx: {},
    isNonInteractiveSession: false,
    regularMcpConfigs: {},
    claudeaiConfigPromise: Promise.resolve({}),
    mainThreadAgentDefinition: undefined,
    resolvedInitialModel: 'claude-startup-cover',
    initOnly: undefined,
    init: undefined,
    maintenance: undefined,
    prompt: undefined,
    inputPrompt: '',
    verbose: undefined,
    debug: undefined,
    debugToStderr: undefined,
    print: undefined,
    outputFormat: undefined,
    inputFormat: undefined,
    allowedTools: [],
    disallowedTools: [],
    allMcpConfigs: {},
    dangerouslySkipPermissions: undefined,
    permissionMode: 'default',
    allowDangerouslySkipPermissions: false,
    systemPrompt: undefined,
    appendSystemPrompt: undefined,
    toolPermissionContext: {},
    sessionNameArg: undefined,
    ...over,
  } as RunMcpHooksAndTelemetryInput
}

const NO_COORDINATOR = { coordinatorModeModule: null }

describe('runMcpHooksAndTelemetry — MCP prefetch', () => {
  test('print mode connects nothing up front', async () => {
    stubTelemetryEffects()
    const prefetch = stubMcpPrefetch(new Map())
    const result = runMcpHooksAndTelemetry(
      hooksInput({ isNonInteractiveSession: true, claudeaiConfigPromise: Promise.resolve({ cloud: {} as never }) }),
      NO_COORDINATOR,
    )
    expect(await result.mcpPromise).toEqual(EMPTY_MCP as never)
    expect(prefetch.mock.calls).toHaveLength(0)
  })

  test('interactive mode prefetches the local and claude.ai servers and merges them by name', async () => {
    stubTelemetryEffects()
    const regular = { repo: { type: 'stdio', command: 'repo', scope: 'project' } }
    const cloud = { 'claude.ai Drive': { type: 'http', url: 'https://example.invalid', scope: 'claudeai' } }
    const listResources = { name: 'ListMcpResourcesTool' }
    const local: McpResult = {
      clients: [{ name: 'repo' }],
      tools: [{ name: 'mcp__repo__search' }, listResources],
      commands: [{ name: 'repo:review' }],
    }
    const remote: McpResult = {
      clients: [{ name: 'claude.ai Drive' }],
      tools: [{ name: 'mcp__drive__read' }, { name: 'ListMcpResourcesTool' }],
      commands: [{ name: 'repo:review' }, { name: 'drive:summarize' }],
    }
    const prefetch = stubMcpPrefetch(
      new Map<object, McpResult>([
        [regular, local],
        [cloud, remote],
      ]),
    )
    const result = runMcpHooksAndTelemetry(
      hooksInput({ regularMcpConfigs: regular as never, claudeaiConfigPromise: Promise.resolve(cloud as never) }),
      NO_COORDINATOR,
    )
    expect(await result.mcpPromise).toEqual({
      clients: [{ name: 'repo' }, { name: 'claude.ai Drive' }],
      tools: [{ name: 'mcp__repo__search' }, listResources, { name: 'mcp__drive__read' }],
      commands: [{ name: 'repo:review' }, { name: 'drive:summarize' }],
    } as never)
    expect(prefetch.mock.calls.map(call => call[0])).toEqual([regular, cloud])
    // Nothing waits on the prefetch: the returned lists start empty.
    expect(result.mcpClients).toEqual([])
    expect(result.mcpTools).toEqual([])
    expect(result.mcpCommands).toEqual([])
    expect(result.hookMessages).toEqual([])
  })

  test('an empty claude.ai server list is not prefetched', async () => {
    stubTelemetryEffects()
    const regular = {}
    const prefetch = stubMcpPrefetch(new Map())
    const result = runMcpHooksAndTelemetry(
      hooksInput({ regularMcpConfigs: regular, claudeaiConfigPromise: Promise.resolve({}) }),
      NO_COORDINATOR,
    )
    expect(await result.mcpPromise).toEqual(EMPTY_MCP as never)
    expect(prefetch.mock.calls.map(call => call[0])).toEqual([regular])
  })

  test('a failed prefetch rejects the promise it hands back', async () => {
    stubTelemetryEffects()
    const regular = {}
    stubMcpPrefetch(new Map<object, Error>([[regular, new Error('server crashed')]]))
    const result = runMcpHooksAndTelemetry(hooksInput({ regularMcpConfigs: regular }), NO_COORDINATOR)
    await expect(result.mcpPromise).rejects.toThrow('server crashed')
  })
})

describe('runMcpHooksAndTelemetry — SessionStart hooks', () => {
  test('a fresh interactive start runs them with the agent type and the model', () => {
    const effects = stubTelemetryEffects()
    stubMcpPrefetch(new Map())
    const result = runMcpHooksAndTelemetry(
      hooksInput({ mainThreadAgentDefinition: { agentType: 'reviewer' }, resolvedInitialModel: 'claude-hooks-model' }),
      NO_COORDINATOR,
    )
    expect(effects.hooks.mock.calls).toEqual([['startup', { agentType: 'reviewer', model: 'claude-hooks-model' }]])
    expect(result.hooksPromise).toBeInstanceOf(Promise)
  })

  test.each([
    ['--init-only', { initOnly: true }],
    ['--init', { init: true }],
    ['--maintenance', { maintenance: true }],
    ['print mode', { isNonInteractiveSession: true }],
    ['--continue', { options: { continue: true } }],
    ['--resume', { options: { resume: 'session-id' } }],
  ] as Array<[string, Partial<RunMcpHooksAndTelemetryInput>]>)('%s does not run them here', (_label, over) => {
    const effects = stubTelemetryEffects()
    stubMcpPrefetch(new Map())
    const result = runMcpHooksAndTelemetry(hooksInput(over), NO_COORDINATOR)
    expect(result.hooksPromise).toBeNull()
    expect(effects.hooks.mock.calls).toHaveLength(0)
  })
})

describe('runMcpHooksAndTelemetry — thinking', () => {
  beforeEach(() => {
    stubTelemetryEffects()
    stubMcpPrefetch(new Map())
  })

  function thinkingFor(
    options: Record<string, unknown>,
    env: { maxThinkingTokens?: string } = {},
  ): { thinkingEnabled: boolean; thinkingConfig: unknown } {
    if (env.maxThinkingTokens === undefined) delete process.env.MAX_THINKING_TOKENS
    else process.env.MAX_THINKING_TOKENS = env.maxThinkingTokens
    const { thinkingEnabled, thinkingConfig } = runMcpHooksAndTelemetry(hooksInput({ options }), NO_COORDINATOR)
    return { thinkingEnabled, thinkingConfig }
  }

  test('with nothing set it follows the settings default: adaptive unless alwaysThinkingEnabled is false', () => {
    setFlagSettings({ alwaysThinkingEnabled: true })
    expect(thinkingFor({})).toEqual({ thinkingEnabled: true, thinkingConfig: { type: 'adaptive' } })
    setFlagSettings({ alwaysThinkingEnabled: false })
    expect(thinkingFor({})).toEqual({ thinkingEnabled: false, thinkingConfig: { type: 'disabled' } })
  })

  test('--thinking adaptive and enabled both mean adaptive; disabled turns it off', () => {
    setFlagSettings({ alwaysThinkingEnabled: false })
    expect(thinkingFor({ thinking: 'adaptive' })).toEqual({ thinkingEnabled: true, thinkingConfig: { type: 'adaptive' } })
    expect(thinkingFor({ thinking: 'enabled' })).toEqual({ thinkingEnabled: true, thinkingConfig: { type: 'adaptive' } })
    setFlagSettings({ alwaysThinkingEnabled: true })
    expect(thinkingFor({ thinking: 'disabled' })).toEqual({ thinkingEnabled: false, thinkingConfig: { type: 'disabled' } })
  })

  test('MAX_THINKING_TOKENS sets a budget, and 0 turns thinking off', () => {
    expect(thinkingFor({}, { maxThinkingTokens: '4096' })).toEqual({
      thinkingEnabled: true,
      thinkingConfig: { type: 'enabled', budgetTokens: 4096 },
    })
    expect(thinkingFor({}, { maxThinkingTokens: '0' })).toEqual({
      thinkingEnabled: false,
      thinkingConfig: { type: 'disabled' },
    })
  })

  test('maxThinkingTokens from the options sets the budget when the env does not', () => {
    setFlagSettings({ alwaysThinkingEnabled: false })
    expect(thinkingFor({ maxThinkingTokens: 2048 })).toEqual({
      thinkingEnabled: true,
      thinkingConfig: { type: 'enabled', budgetTokens: 2048 },
    })
    expect(thinkingFor({ maxThinkingTokens: 2048 }, { maxThinkingTokens: '1024' })).toEqual({
      thinkingEnabled: true,
      thinkingConfig: { type: 'enabled', budgetTokens: 1024 },
    })
  })

  test('maxThinkingTokens 0 from the options turns thinking off over the settings default', () => {
    setFlagSettings({ alwaysThinkingEnabled: true })
    expect(thinkingFor({ maxThinkingTokens: 0 })).toEqual({
      thinkingEnabled: false,
      thinkingConfig: { type: 'disabled' },
    })
  })

  test('--thinking wins over MAX_THINKING_TOKENS', () => {
    expect(thinkingFor({ thinking: 'disabled' }, { maxThinkingTokens: '4096' })).toEqual({
      thinkingEnabled: false,
      thinkingConfig: { type: 'disabled' },
    })
  })
})

describe('runMcpHooksAndTelemetry — session bookkeeping', () => {
  test('logs the start for diagnostics and registers the exit log', async () => {
    const effects = stubTelemetryEffects()
    stubMcpPrefetch(new Map())
    runMcpHooksAndTelemetry(hooksInput(), NO_COORDINATOR)
    // Loading settings logs its own diagnostics; keep the session's two.
    const session = () => effects.diag.filter(([, event]) => event === 'started' || event === 'exited')
    expect(session()).toEqual([['info', 'started', { version: MACRO.VERSION, is_native_binary: false }]])
    expect(effects.cleanups).toHaveLength(1)
    await effects.cleanups[0]!()
    expect(session()).toEqual([
      ['info', 'started', { version: MACRO.VERSION, is_native_binary: false }],
      ['info', 'exited'],
    ])
  })

  test('tracks the session for the "open here" group and registers its PID file', () => {
    const effects = stubTelemetryEffects()
    stubMcpPrefetch(new Map())
    runMcpHooksAndTelemetry(hooksInput(), NO_COORDINATOR)
    expect(effects.track.mock.calls).toHaveLength(1)
    expect(effects.register.mock.calls).toHaveLength(1)
  })

  test('a registered session takes the --name and is counted', async () => {
    const registered = deferred<boolean>()
    const effects = stubTelemetryEffects({ registered: registered.promise })
    stubMcpPrefetch(new Map())
    runMcpHooksAndTelemetry(hooksInput({ sessionNameArg: 'night shift' }), NO_COORDINATOR)
    expect(effects.name.mock.calls).toHaveLength(0)
    registered.resolve(true)
    await registered.promise
    await Promise.resolve()
    expect(effects.name.mock.calls).toEqual([['night shift']])
    expect(effects.count.mock.calls).toHaveLength(1)
  })

  test('without --name it is counted but not named', async () => {
    const registered = deferred<boolean>()
    const effects = stubTelemetryEffects({ registered: registered.promise })
    stubMcpPrefetch(new Map())
    runMcpHooksAndTelemetry(hooksInput(), NO_COORDINATOR)
    registered.resolve(true)
    await registered.promise
    await Promise.resolve()
    expect(effects.name.mock.calls).toHaveLength(0)
    expect(effects.count.mock.calls).toHaveLength(1)
  })

  test('a session whose PID file was not written is neither named nor counted', async () => {
    const registered = deferred<boolean>()
    const effects = stubTelemetryEffects({ registered: registered.promise })
    stubMcpPrefetch(new Map())
    runMcpHooksAndTelemetry(hooksInput({ sessionNameArg: 'night shift' }), NO_COORDINATOR)
    registered.resolve(false)
    await registered.promise
    await Promise.resolve()
    expect(effects.name.mock.calls).toHaveLength(0)
    expect(effects.count.mock.calls).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// runInteractiveStartupBlock
// ---------------------------------------------------------------------------

const DEPRECATED_MODEL = 'claude-3-opus-20240229'
const CURRENT_MODEL = 'claude-startup-cover-current'

function interactiveInput(over: Partial<RunInteractiveStartupBlockInput> = {}): RunInteractiveStartupBlockInput {
  return {
    options: {},
    ctx: { kairosEnabled: false },
    agentSetting: undefined,
    resolvedInitialModel: CURRENT_MODEL,
    permissionModeNotification: undefined,
    toolPermissionContext: { mode: 'acceptEdits', marker: 'kept' },
    initialMainLoopModel: CURRENT_MODEL,
    agentDefinitions: { allAgents: [], activeAgents: [] },
    mainThreadAgentDefinition: undefined,
    verbose: undefined,
    remoteControl: false,
    remoteControlName: undefined,
    inputPrompt: '',
    thinkingEnabled: true,
    mcpTools: [],
    ...over,
  } as RunInteractiveStartupBlockInput
}

function teammateDeps(planModeRequired: boolean) {
  let asked = 0
  return {
    deps: {
      getTeammateUtils: () => {
        asked++
        return { isPlanModeRequired: () => planModeRequired }
      },
    },
    asked: () => asked,
  }
}

let history: ReturnType<typeof stub>

function startInteractive(over: Partial<RunInteractiveStartupBlockInput> = {}, planModeRequired = false) {
  const teammate = teammateDeps(planModeRequired)
  const result = runInteractiveStartupBlock(interactiveInput(over), teammate.deps)
  return { ...result, teammateAsked: teammate.asked }
}

describe('runInteractiveStartupBlock — the initial AppState', () => {
  beforeEach(() => {
    history = stub(historyModule, 'addToHistory', () => undefined)
  })

  test('carries the boot inputs and starts every other slice empty', () => {
    setConfig({ remoteControlAtStartup: false })
    setFlagSettings({ outputStyle: 'Explanatory' })
    const agentDefinitions = { allAgents: [{ agentType: 'reviewer' }], activeAgents: [] }
    const { initialState } = startInteractive({
      agentDefinitions,
      mainThreadAgentDefinition: { agentType: 'reviewer' },
      thinkingEnabled: false,
      remoteControlName: 'laptop',
    })

    expect(initialState.settings).toMatchObject({ outputStyle: 'Explanatory' })
    expect(initialState.settings).toEqual(getInitialSettings())
    expect(initialState.agentDefinitions).toBe(agentDefinitions as never)
    expect(initialState.speculation).toBe(IDLE_SPECULATION_STATE)
    expect(initialState.attribution).toMatchObject({ promptCount: 0, permissionPromptCount: 0, startingHeadSha: null })
    expect(initialState).toMatchObject({
      tasks: {},
      mainLoopModel: CURRENT_MODEL,
      mainLoopModelForSession: null,
      isBriefOnly: false,
      selectedIPAgentIndex: -1,
      collapsedTaskGroups: [],
      seededTaskGroups: [],
      footerTasksCollapsed: true,
      coordinatorTaskIndex: -1,
      viewSelectionMode: 'none',
      pendingContainerStop: null,
      pendingMcpDisconnect: null,
      footerSelection: null,
      toolPermissionContext: { mode: 'acceptEdits', marker: 'kept' },
      agent: 'reviewer',
      mcp: { clients: [], tools: [], commands: [], resources: {}, pluginReconnectKey: 0 },
      plugins: {
        enabled: [],
        disabled: [],
        commands: [],
        errors: [],
        installationStatus: { marketplaces: [], plugins: [] },
        needsRefresh: false,
      },
      statusLineText: undefined,
      kairosEnabled: false,
      replBridgeEnabled: false,
      replBridgeExplicit: false,
      replBridgeOutboundOnly: false,
      replBridgeConnected: false,
      replBridgeSessionActive: false,
      replBridgeReconnecting: false,
      replBridgeInitialName: 'laptop',
      showRemoteCallout: false,
      notifications: { current: null, queue: [] },
      elicitation: { queue: [] },
      todos: {},
      fileHistory: { snapshots: [], snapshotSequence: 0 },
      thinkingEnabled: false,
      inbox: { messages: [] },
      promptSuggestion: { text: null, promptId: null, shownAt: 0, acceptedAt: 0, generationRequestId: null },
      speculationSessionTimeSavedMs: 0,
      workerSandboxPermissions: { queue: [], selectedIndex: 0 },
      pendingWorkerRequest: null,
      pendingSandboxRequest: null,
      initialMessage: null,
      teamContext: undefined,
    } as never)
    expect(initialState.agentNameRegistry).toEqual(new Map())
    expect(initialState.sessionHooks).toEqual(new Map())
    expect(initialState.activeOverlays).toEqual(new Set())
    expect(initialState.fileHistory.trackedFiles).toEqual(new Set())
    for (const key of [
      'replBridgeConnectUrl',
      'replBridgeSessionUrl',
      'replBridgeEnvironmentId',
      'replBridgeSessionId',
      'replBridgeError',
    ] as const) {
      expect(key in initialState).toBe(true)
      expect(initialState[key]).toBeUndefined()
    }
  })

  test('verbose: the flag wins, then the global config, then false', () => {
    setConfig({ verbose: true })
    expect(startInteractive({ verbose: false }).initialState.verbose).toBe(false)
    expect(startInteractive({ verbose: undefined }).initialState.verbose).toBe(true)
    setConfig({ verbose: undefined as never })
    expect(startInteractive({ verbose: undefined }).initialState.verbose).toBe(false)
  })

  test('the subagent progress collapses unless the config says otherwise', () => {
    setConfig({ collapseSubagentProgress: false })
    expect(startInteractive().initialState.collapseSubagentProgress).toBe(false)
    setConfig({ collapseSubagentProgress: undefined as never })
    expect(startInteractive().initialState.collapseSubagentProgress).toBe(true)
  })

  test('the expanded view is the teammate tree, then the todos, then none', () => {
    setConfig({ showSpinnerTree: true, showExpandedTodos: true })
    expect(startInteractive().initialState.expandedView).toBe('teammates')
    setConfig({ showSpinnerTree: false, showExpandedTodos: true })
    expect(startInteractive().initialState.expandedView).toBe('tasks')
    setConfig({ showSpinnerTree: false, showExpandedTodos: false })
    expect(startInteractive().initialState.expandedView).toBe('none')
  })

  test('the remote-control bridge is on for the flag, the config default or kairos; explicit only for the flag', () => {
    const bridge = (over: Partial<RunInteractiveStartupBlockInput>) => {
      const { replBridgeEnabled, replBridgeExplicit, kairosEnabled } = startInteractive(over).initialState
      return { replBridgeEnabled, replBridgeExplicit, kairosEnabled }
    }
    setConfig({ remoteControlAtStartup: false })
    expect(bridge({ remoteControl: true })).toEqual({ replBridgeEnabled: true, replBridgeExplicit: true, kairosEnabled: false })
    expect(bridge({ ctx: { kairosEnabled: true } as never })).toEqual({
      replBridgeEnabled: true,
      replBridgeExplicit: false,
      kairosEnabled: true,
    })
    expect(bridge({})).toEqual({ replBridgeEnabled: false, replBridgeExplicit: false, kairosEnabled: false })
    setConfig({ remoteControlAtStartup: true })
    expect(bridge({})).toEqual({ replBridgeEnabled: true, replBridgeExplicit: false, kairosEnabled: false })
  })

  test('the permission-mode notice comes first, then the deprecation warning for the startup model', () => {
    const { initialState } = startInteractive({
      permissionModeNotification: 'Auto-accept edits is on',
      resolvedInitialModel: DEPRECATED_MODEL,
    })
    expect(initialState.notifications.queue).toEqual([
      { key: 'permission-mode-notification', text: 'Auto-accept edits is on', priority: 'high' },
      {
        key: 'model-deprecation-warning',
        text: '⚠ Claude 3 Opus will be retired on January 5, 2026. Consider switching to a newer model.',
        color: 'warning',
        priority: 'high',
      },
    ] as never)
  })

  test('no notice and a current model start with an empty queue', () => {
    expect(startInteractive().initialState.notifications.queue).toEqual([])
  })

  test('a teammate that requires plan mode starts in plan mode, when agent swarms are on', () => {
    process.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '1'
    const required = startInteractive({}, true)
    expect(required.initialState.toolPermissionContext.mode).toBe('plan')
    expect(required.initialState.showTeammateMessagePreview).toBe(false)

    const notRequired = startInteractive({}, false)
    expect(notRequired.initialState.toolPermissionContext.mode).toBe('acceptEdits')
  })

  test('with agent swarms off the mode is untouched and the teammate is not asked', () => {
    const started = startInteractive({}, true)
    expect(started.initialState.toolPermissionContext.mode).toBe('acceptEdits')
    expect(started.initialState.showTeammateMessagePreview).toBeUndefined()
    expect(started.teammateAsked()).toBe(0)
  })

  test('the CLI prompt becomes the initial message and a history entry', () => {
    const started = startInteractive({ inputPrompt: 'fix the flaky build' })
    const initial = started.initialState.initialMessage as { message: { type: string; message: { content: unknown } } }
    expect(initial.message.type).toBe('user')
    expect(initial.message.message.content).toBe('fix the flaky build')
    expect(history.mock.calls).toEqual([['fix the flaky build']])
  })

  test('without a prompt there is no initial message and nothing goes to history', () => {
    const started = startInteractive({ inputPrompt: '' })
    expect(started.initialState.initialMessage).toBeNull()
    expect(history.mock.calls).toHaveLength(0)
  })

  test('--effort wins over the stored effort', () => {
    expect(startInteractive({ options: { effort: 'high' } }).initialState.effortValue).toBe('high')
    expect(startInteractive({ options: {} }).initialState.effortValue).toBe(getInitialEffortSetting())
  })

  test('hands back the MCP tools it was given, and counts the startup', () => {
    const before = getGlobalConfig().numStartups ?? 0
    const mcpTools = [{ name: 'mcp__repo__search' }]
    const { initialTools } = startInteractive({ mcpTools })
    expect(initialTools).toBe(mcpTools)
    expect(getGlobalConfig().numStartups).toBe(before + 1)
  })
})
