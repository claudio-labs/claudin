// Mounting the /config list (src/platform/settings/ui/Config.tsx) on a real
// Ink root, for the Config.*.cover.test.tsx suites.
//
// Config reads and writes four stores, and each one is redirected here:
//   - global config: a fake store behind spies on the config barrel, with the
//     production semantics the in-memory test store lacks. Under `bun test`
//     getGlobalConfig() returns ONE object that saveGlobalConfig mutates in
//     place, so Config's mount-time snapshot (`initialConfig`) would alias the
//     live config: the change summary on Enter could never see a change, and
//     the revert on Esc would write back the object it is reverting. The fake
//     replaces the object on every write, the way the write-through cache does.
//   - settings files: real files, under a temp CLAUDIN_CONFIG_DIR (user) and a
//     temp project dir set as the original cwd (local/project).
//   - AppState: a real AppStateProvider whose every new state is recorded.
//   - theme: a real ThemeProvider, saving through the (fake) global config.
// The logins it reads are in memory, with none at first.
//
// The environment-dependent gates Config consults (fullscreen detection, IDE
// terminal, fast mode, auto-updater, swarm CLI override, CLAUDE.md includes,
// Nerd Font detection) are pinned with spies, so a test names the branch it drives instead of
// inheriting it from the developer's terminal. Every spy and env var is put
// back in afterEach.
//
// NOT a `.test` file — it exports helpers, it does not register tests except
// through useConfigScreenEnv(), which each suite calls at its top level.

import { afterEach, beforeEach, type Mock, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import * as React from 'react'
import { Suspense } from 'react'

import * as teammateModeSnapshot from 'src/agent/coordinator/swarm/backends/teammateModeSnapshot.js'
import type { CommandResultDisplay, LocalJSXCommandContext } from 'src/commands/commands.js'
import * as claudemd from 'src/memory/instructions/claudemd.js'
import type { MemoryFileInfo } from 'src/memory/instructions/claudemd.js'
import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import * as configModule from 'src/platform/config/config.js'
import type { GlobalConfig } from 'src/platform/config/config.js'
import * as ide from 'src/platform/ide/ide.js'
import { _setSecureStorageForTesting } from 'src/platform/secureStorage/index.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { Config } from 'src/platform/settings/ui/Config.js'
import { Settings } from 'src/platform/settings/ui/Settings.js'
import * as status from 'src/platform/settings/ui/Status.js'
import { clearOAuthTokenCache } from 'src/providers/auth/auth.js'
import * as fastMode from 'src/providers/fastMode.js'
import { claudeLogin } from 'src/providers/oauth/__testutils__/anthropicAccounts.js'
import { createMemorySecureStorage } from 'src/providers/oauth/__testutils__/memorySecureStorage.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import { lastFrame, mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { Tab, Tabs } from 'src/terminal/design-system/Tabs.js'
import { ThemeProvider } from 'src/terminal/design-system/ThemeProvider.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import * as fullscreen from 'src/terminal/render/fullscreen.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import * as terminalFont from 'src/terminal/terminalFont.js'

export const KEY = {
  up: '\x1B[A',
  down: '\x1B[B',
  right: '\x1B[C',
  left: '\x1B[D',
  tab: '\t',
  enter: '\r',
  space: ' ',
} as const

const WHITESPACE_RUN_RE = /\s+/g
const ROW_PREFIX_RE = /^(?:❯| ) /
const VALUE_GAP_RE = /^\s{2,}\S/
const ANSI_RE = /\x1B\[[0-9;]*m/g

/** The value column of the row whose label is `label`, or undefined. */
export function rowValue(frame: string, label: string): string | undefined {
  for (const line of frame.split('\n')) {
    const body = line.replace(ROW_PREFIX_RE, '')
    if (!body.startsWith(label)) continue
    const rest = body.slice(label.length)
    if (VALUE_GAP_RE.test(rest)) return rest.trim()
  }
  return undefined
}

/** The label under the ❯ pointer, or undefined when nothing is selected. */
export function selectedLabel(frame: string): string | undefined {
  const line = frame.split('\n').find(l => l.startsWith('❯ '))
  return line?.slice(2).split('  ')[0]?.trim()
}

/** The onClose summary without chalk's bold. */
export function plainSummary(result: string | undefined): string[] {
  return (result ?? '').replace(ANSI_RE, '').split('\n')
}

/** Env vars Config (or a gate it calls) reads; cleared before every test. */
const ENV_KEYS = [
  'CLAUDIN_CONFIG_DIR',
  'CLAUDIN_DISABLE_FILE_CHECKPOINTING',
  'CLAUDIN_FPS',
  'CLAUDIN_NERD_FONT',
  'CLAUDIN_NO_FLICKER',
  'CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_COWORK_PLUGINS',
] as const

type AutoUpdaterReason = ReturnType<typeof configModule.getAutoUpdaterDisabledReason>

/** The version ChannelDowngradeDialog names; MACRO is a build-time global. */
export const TEST_VERSION = '9.9.9-config-test'
const globals = globalThis as Record<string, unknown>

export type ConfigGates = {
  /** getAutoUpdaterDisabledReason(); null = auto-updates enabled. */
  autoUpdaterDisabledReason: AutoUpdaterReason
  /** isFullscreenForcedByEnv(): the renderer row says "(env)". */
  fullscreenForcedByEnv: boolean
  /** isSupportedTerminal(): IDE-integrated terminal. */
  supportedTerminal: boolean
  /** isFastModeEnabled() && isFastModeAvailable(). */
  fastMode: boolean
  /** getCliTeammateModeOverride(). */
  cliTeammateModeOverride: teammateModeSnapshot.TeammateMode | null
  /** What getMemoryFiles(true) resolves to. */
  memoryFiles: MemoryFileInfo[]
  /** hasNerdFontGlyphs(): what `auto` resolved to in the terminal. */
  nerdFontGlyphs: boolean
}

const DEFAULT_GATES: ConfigGates = {
  autoUpdaterDisabledReason: null,
  fullscreenForcedByEnv: false,
  supportedTerminal: false,
  fastMode: false,
  cliTeammateModeOverride: null,
  memoryFiles: [],
  nerdFontGlyphs: false,
}

export type ConfigScreenEnv = {
  /** The fake global config as it stands now. */
  globalConfig: () => GlobalConfig
  /** Seed the fake global config before mounting. */
  seedGlobalConfig: (patch: Partial<GlobalConfig>) => void
  /** Sign in to a claude.ai account per profile, the first one in use. Its e-mail is `<id>@example.test`. */
  signInToClaudeAi: (...profiles: Array<{ id: string; name: string }>) => void
  /** How many writes replaced the global config object. */
  globalConfigWrites: () => number
  /** Pin the environment-dependent gates before mounting. */
  setGates: (patch: Partial<ConfigGates>) => void
  /** Calls to clearCliTeammateModeOverride, by mode. */
  teammateOverrideClears: () => string[]
  /** settings.json under the temp CLAUDIN_CONFIG_DIR; null while absent. */
  userSettings: () => Record<string, unknown> | null
  /** .claudin/settings.local.json under the temp project (the original cwd). */
  localSettings: () => Record<string, unknown> | null
  writeUserSettings: (raw: string) => void
  writeLocalSettings: (raw: string) => void
}

/** A settings file as JSON, or null while it does not exist. */
function readJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  return JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>
}

function writeRaw(path: string, raw: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, raw)
  resetSettingsCache()
}

/** A double for a lodash-memoized export: its type carries a `cache`. */
function memoizedDouble<F extends (...args: never[]) => unknown>(impl: (...args: Parameters<F>) => ReturnType<F>): F {
  return Object.assign(impl, { cache: new Map() }) as unknown as F
}

/**
 * Registers the per-test setup and teardown in the calling file's scope and
 * returns accessors. Call it once, at the top level of a suite.
 */
export function useConfigScreenEnv(): ConfigScreenEnv {
  let root = ''
  let project = ''
  let configDir = ''
  let store: GlobalConfig
  let writes = 0
  let gates: ConfigGates = { ...DEFAULT_GATES }
  let clears: string[] = []
  const savedEnv = new Map<string, string | undefined>()
  const savedCwd = getOriginalCwd()
  let savedMacro: unknown
  let hadMacro = false
  const spies: Array<Mock<(...args: never[]) => unknown>> = []
  const track = <T,>(spy: T): T => {
    spies.push(spy as unknown as Mock<(...args: never[]) => unknown>)
    return spy
  }

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key])
      delete process.env[key]
    }
    root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'config-screen-')))
    project = join(root, 'project')
    configDir = join(root, 'config')
    mkdirSync(project, { recursive: true })
    mkdirSync(configDir, { recursive: true })
    process.env.CLAUDIN_CONFIG_DIR = configDir
    setOriginalCwd(project)
    resetSettingsCache()
    hadMacro = 'MACRO' in globals
    savedMacro = globals.MACRO
    globals.MACRO = { ...((savedMacro as Record<string, unknown> | undefined) ?? {}), VERSION: TEST_VERSION }

    configModule.resetGlobalConfigForTests()
    store = { ...configModule.getGlobalConfig(), autoUpdates: true }
    writes = 0
    gates = { ...DEFAULT_GATES }
    clears = []
    _setSecureStorageForTesting(createMemorySecureStorage())
    clearOAuthTokenCache()

    track(spyOn(configModule, 'getGlobalConfig').mockImplementation(() => store))
    track(
      spyOn(configModule, 'saveGlobalConfig').mockImplementation(updater => {
        const next = updater(store)
        if (next === store) return
        store = next
        writes++
      }),
    )
    track(
      spyOn(configModule, 'getAutoUpdaterDisabledReason').mockImplementation(
        () => gates.autoUpdaterDisabledReason,
      ),
    )
    track(
      spyOn(fullscreen, 'isFullscreenEnvEnabled').mockImplementation(() => store.flickerFreeMode === true),
    )
    track(spyOn(fullscreen, 'isFullscreenForcedByEnv').mockImplementation(() => gates.fullscreenForcedByEnv))
    track(
      spyOn(ide, 'isSupportedTerminal').mockImplementation(
        memoizedDouble<typeof ide.isSupportedTerminal>(() => gates.supportedTerminal),
      ),
    )
    track(spyOn(fastMode, 'isFastModeEnabled').mockImplementation(() => gates.fastMode))
    track(spyOn(fastMode, 'isFastModeAvailable').mockImplementation(() => gates.fastMode))
    // Settings builds the Status tab's install diagnostics on mount, whatever
    // tab is open; a suite that mounts it inSettings must not run them.
    track(spyOn(status, 'buildDiagnostics').mockImplementation(async () => []))
    track(spyOn(terminalFont, 'hasNerdFontGlyphs').mockImplementation(() => gates.nerdFontGlyphs))
    track(
      spyOn(teammateModeSnapshot, 'getCliTeammateModeOverride').mockImplementation(
        () => gates.cliTeammateModeOverride,
      ),
    )
    track(
      spyOn(teammateModeSnapshot, 'clearCliTeammateModeOverride').mockImplementation(mode => {
        clears.push(mode)
      }),
    )
    // One promise per test: React.use() suspends on a fresh promise every
    // render, so a new one per call would never settle.
    let memoryFilesPromise: Promise<MemoryFileInfo[]> | null = null
    track(
      spyOn(claudemd, 'getMemoryFiles').mockImplementation(
        memoizedDouble<typeof claudemd.getMemoryFiles>(() => {
          memoryFilesPromise ??= Promise.resolve(gates.memoryFiles)
          return memoryFilesPromise
        }),
      ),
    )
    invalidateActiveProviderCache()
  })

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore()
    _setSecureStorageForTesting(null)
    clearOAuthTokenCache()
    invalidateActiveProviderCache()
    configModule.resetGlobalConfigForTests()
    configModule.resetProjectConfigForTests()
    resetSettingsCache()
    setOriginalCwd(savedCwd)
    if (hadMacro) globals.MACRO = savedMacro
    else delete globals.MACRO
    for (const key of ENV_KEYS) {
      const saved = savedEnv.get(key)
      if (saved === undefined) delete process.env[key]
      else process.env[key] = saved
    }
    rmSync(root, { recursive: true, force: true })
  })

  return {
    globalConfig: () => store,
    seedGlobalConfig: patch => {
      store = { ...store, ...patch }
    },
    signInToClaudeAi: (...profiles) => {
      _setSecureStorageForTesting(
        createMemorySecureStorage({
          accounts: Object.fromEntries(profiles.map(({ id }) => [id, { kind: 'claudeAiOauth', credentials: claudeLogin(id) }])),
        }),
      )
      store = {
        ...store,
        providerProfiles: profiles.map(profile => ({
          ...profile,
          provider: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          model: '',
        })),
        activeProviderProfileId: profiles[0]?.id,
      }
    },
    globalConfigWrites: () => writes,
    setGates: patch => {
      gates = { ...gates, ...patch }
    },
    teammateOverrideClears: () => clears,
    userSettings: () => readJson(join(configDir, 'settings.json')),
    localSettings: () => readJson(join(project, '.claudin', 'settings.local.json')),
    writeUserSettings: raw => writeRaw(join(configDir, 'settings.json'), raw),
    writeLocalSettings: raw => writeRaw(join(project, '.claudin', 'settings.local.json'), raw),
  }
}

export type CloseCall = { result?: string; display?: CommandResultDisplay }

export type MountOptions = {
  /** Fields over getDefaultAppState(). */
  appState?: Partial<AppState>
  /** Initial ThemeProvider setting. */
  theme?: 'dark' | 'light' | 'auto'
  /** context.messages; an assistant entry arms the thinking-mode warning. */
  messages?: Array<{ type: string }>
  /** context.options.mcpClients; a connected 'ide' client shows the diff-tool row. */
  mcpClients?: Array<{ type: string; name: string }>
  /** Pane height Settings.tsx would pass; maxVisible = contentHeight - 10. */
  contentHeight?: number
  /** Mount inside a Tabs row, the way Settings.tsx does, so ↑ can focus it. */
  inTabs?: boolean
  /**
   * Mount the real Settings dialog on its Config tab, so Settings' own Esc
   * (close the dialog) competes with Config's (revert, then close).
   */
  inSettings?: boolean
}

export type MountedConfig = {
  press: (keys: string) => Promise<void>
  /** A bare ESC resolves only after the escape-sequence timeout. */
  pressEscape: () => Promise<void>
  /**
   * From list mode: `/` opens a fresh search, `query` filters, Enter puts the
   * cursor on the first match. The query stays applied afterwards.
   */
  focusRow: (query: string) => Promise<void>
  frame: () => string
  /** Whitespace-collapsed frame, for order/contiguity assertions. */
  flat: () => string
  appState: () => AppState
  closes: CloseCall[]
  tabsHidden: boolean[]
  searchModeChanges: boolean[]
  cleanup: () => Promise<void>
}

export async function mountConfig(options: MountOptions = {}): Promise<MountedConfig> {
  const initialState: AppState = {
    ...getDefaultAppState(),
    thinkingEnabled: true,
    promptSuggestionEnabled: true,
    ...options.appState,
  }
  let latest = initialState
  const closes: CloseCall[] = []
  const tabsHidden: boolean[] = []
  const searchModeChanges: boolean[] = []
  const context = {
    options: { mcpClients: options.mcpClients ?? [] },
    messages: options.messages ?? [],
  } as unknown as LocalJSXCommandContext

  const onClose = (result?: string, opts?: { display?: CommandResultDisplay }) => {
    closes.push({ result, display: opts?.display })
  }
  const config = options.inSettings ? (
    <Settings context={context} onClose={onClose} defaultTab="Config" />
  ) : (
    <Suspense fallback={null}>
      <Config
        context={context}
        onClose={onClose}
        setTabsHidden={hidden => {
          tabsHidden.push(hidden)
        }}
        onIsSearchModeChange={inSearch => {
          searchModeChanges.push(inSearch)
        }}
        contentHeight={options.contentHeight ?? 120}
      />
    </Suspense>
  )
  const mounted = await mountHook(
    <AppStateProvider
      initialState={initialState}
      onChangeAppState={({ newState }: { newState: AppState }) => {
        latest = newState
      }}
    >
      <KeybindingSetup>
        <ThemeProvider initialState={options.theme ?? 'dark'}>
          {options.inTabs ? (
            <Tabs selectedTab="Config" initialHeaderFocused={false}>
              {[
                <Tab key="config" title="Config">
                  {config}
                </Tab>,
              ]}
            </Tabs>
          ) : (
            config
          )}
        </ThemeProvider>
      </KeybindingSetup>
    </AppStateProvider>,
    { columns: 110 },
  )
  // Suspense on getMemoryFiles first, then the passive-effect key listeners.
  await waitForCondition(() => lastFrame(mounted.streams.getOutput()).includes('Search settings'), {
    label: 'the /config list to mount',
  })
  await Bun.sleep(60)
  const frame = () => lastFrame(mounted.streams.getOutput())
  const press = async (keys: string) => {
    mounted.streams.stdin.write(keys)
    await Bun.sleep(40)
  }
  return {
    press,
    pressEscape: async () => {
      mounted.streams.stdin.write('\x1B')
      await Bun.sleep(300)
    },
    focusRow: async query => {
      await press('/')
      await press(query)
      await press(KEY.enter)
    },
    frame,
    flat: () => frame().replace(WHITESPACE_RUN_RE, ' '),
    appState: () => latest,
    closes,
    tabsHidden,
    searchModeChanges,
    cleanup: mounted.cleanup,
  }
}
