// Mounting the whole ProviderManager on a real Ink root, against REAL provider
// profiles, for the characterization suites split by area
// (`ProviderManager.<area>.test.tsx`).
//
// The original `ProviderManager.test.tsx` swaps the profile store, discovery
// and credential modules with `mock.module` and loads the component through a
// cache-busting `?ts=` import. Both choices have a cost: module mocks leak
// across files in this suite, and a fresh module instance per test hides the
// coverage it produces (testing.md, "A cache-busting import hides coverage").
// These suites do neither. Instead they use the seams the code already has:
//
// - profiles live in the in-memory test config (`saveGlobalConfig` and
//   `saveCurrentProjectConfig` never touch disk under NODE_ENV=test);
// - every credential store goes through `getSecureStorage()`, which
//   `_setSecureStorageForTesting` points at an in-memory store;
// - network calls (Ollama, Atomic Chat, /models, the xAI, Kimi and GitHub
//   device flows) go through the global `fetch`, which is spied and routed;
// - `CODEX_HOME` points at a temp dir, so the Codex CLI login the setup screen
//   finds is the one the test wrote, never the developer's.
//
// NOT a `.test` file: it exports helpers. `useProviderManagerHarness()` must be
// called at the top level of each suite so its hooks register in that file.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PassThrough } from 'node:stream'

import { afterEach, beforeEach, mock, spyOn } from 'bun:test'
import * as React from 'react'

import type { ProviderProfile } from 'src/platform/config/config.js'
// The sub-modules, not the `config.js` barrel: a sibling suite mock.modules the
// barrel (testing.md, "Cross-file mock leaks").
import {
  getGlobalConfig,
  resetGlobalConfigForTests,
  saveGlobalConfig,
} from 'src/platform/config/config/globalConfig.js'
import {
  getCurrentProjectConfig,
  resetProjectConfigForTests,
  saveCurrentProjectConfig,
} from 'src/platform/config/config/projectConfig.js'
import {
  _setSecureStorageForTesting,
  type SecureStorage,
  type SecureStorageData,
} from 'src/platform/secureStorage/index.js'
import { invalidateKimiCredentialCache } from 'src/providers/oauth/kimiCredentials.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import {
  createTestStreams,
  lastFrame,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import {
  ProviderManager,
  type ProviderManagerResult,
} from 'src/providers/ui/ProviderManager.js'
import { createRoot } from 'src/terminal/ink.js'
import { KeybindingSetup } from 'src/terminal/keybindings/KeybindingProviderSetup.js'
import { AppStateProvider } from 'src/terminal/state/AppState.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import { onChangeAppState } from 'src/terminal/state/onChangeAppState.js'

export { waitForCondition }

// ---------------------------------------------------------------------------
// In-memory secure storage
// ---------------------------------------------------------------------------

export type MemorySecureStorage = SecureStorage & {
  /** What `read()` returns. Tests seed and inspect it directly. */
  data: SecureStorageData | null
  /**
   * When set, `update()` fails. A string becomes the warning; `true` fails
   * WITHOUT a warning, which is what reaches a caller's own fallback text.
   */
  failUpdates: boolean | string
  /** Delay before `readAsync()` resolves, to hold a screen in its busy state. */
  readAsyncDelayMs: number
}

export function createMemorySecureStorage(): MemorySecureStorage {
  const storage: MemorySecureStorage = {
    name: 'memory',
    data: null,
    failUpdates: false,
    readAsyncDelayMs: 0,
    read() {
      return storage.data ? structuredClone(storage.data) : null
    },
    async readAsync() {
      if (storage.readAsyncDelayMs > 0) await Bun.sleep(storage.readAsyncDelayMs)
      return storage.read()
    },
    update(next) {
      if (storage.failUpdates === true) return { success: false }
      if (typeof storage.failUpdates === 'string') {
        return { success: false, warning: storage.failUpdates }
      }
      storage.data = structuredClone(next)
      return { success: true }
    },
    delete() {
      storage.data = null
      return true
    },
  }
  return storage
}

// ---------------------------------------------------------------------------
// fetch routing
// ---------------------------------------------------------------------------

/** Answer a request, or return undefined to fall through to the next route. */
export type FetchRoute = (
  url: string,
  init: RequestInit | undefined,
) => Response | Promise<Response> | undefined

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

// ---------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------

export function seedProfiles(
  profiles: ProviderProfile[],
  options?: { activeId?: string; projectActiveId?: string },
): void {
  saveGlobalConfig(current => ({
    ...current,
    providerProfiles: profiles,
    activeProviderProfileId: options?.activeId,
  }))
  if (options?.projectActiveId !== undefined) {
    saveCurrentProjectConfig(current => ({
      ...current,
      activeProviderProfileId: options.projectActiveId,
    }))
  }
}

export function storedProfiles(): ProviderProfile[] {
  return getGlobalConfig().providerProfiles ?? []
}

export function globalActiveId(): string | undefined {
  return getGlobalConfig().activeProviderProfileId
}

export function projectActiveId(): string | undefined {
  return getCurrentProjectConfig().activeProviderProfileId
}

// ---------------------------------------------------------------------------
// Harness lifecycle
// ---------------------------------------------------------------------------

const HARNESS_ENV_KEYS = [
  'CLAUDIN_SIMPLE',
  'CLAUDIN_USE_GITHUB',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'CODEX_HOME',
  'BROWSER',
] as const

export type ProviderManagerHarness = {
  storage: MemorySecureStorage
  /** Every URL the component (or a flow it mounted) fetched, in order. */
  fetchedUrls: string[]
  /** Routes tried in order; an unmatched request answers 404. */
  routes: FetchRoute[]
  /** Write a Codex CLI ChatGPT login into the temp CODEX_HOME. */
  writeCodexCliLogin: () => string
}

// The in-memory suppression flag `suppressNextMainLoopModelPersist()` arms is
// consumed only by the real `onChangeAppState`, which these suites never
// install (it would persist the session model). Feeding it one no-op change —
// the same object on both sides, so no diff branch runs — disarms the flag
// instead of handing it to whichever file runs next.
function consumeModelPersistSuppression(): void {
  const state = { toolPermissionContext: { mode: 'default' } } as unknown as AppState
  onChangeAppState({ newState: state, oldState: state })
}

export function useProviderManagerHarness(): ProviderManagerHarness {
  const harness: ProviderManagerHarness = {
    storage: createMemorySecureStorage(),
    fetchedUrls: [],
    routes: [],
    writeCodexCliLogin: () => {
      throw new Error('harness not initialised')
    },
  }

  const savedEnv: Partial<Record<(typeof HARNESS_ENV_KEYS)[number], string>> = {}
  let codexHome = ''
  let fetchSpy: ReturnType<typeof spyOn> | null = null

  beforeEach(() => {
    for (const key of HARNESS_ENV_KEYS) {
      const value = process.env[key]
      if (value === undefined) delete savedEnv[key]
      else savedEnv[key] = value
    }
    // Bare mode hides the OAuth presets and makes every credential call a
    // no-op; a sibling file that leaks it must not decide these tests.
    delete process.env.CLAUDIN_SIMPLE
    delete process.env.CLAUDIN_USE_GITHUB
    delete process.env.GITHUB_TOKEN
    delete process.env.GH_TOKEN
    // `true` is the binary: a browser launch (Kimi opens the verification URL)
    // succeeds without opening anything.
    process.env.BROWSER = 'true'
    codexHome = mkdtempSync(join(tmpdir(), 'claudin-pm-harness-codex-'))
    process.env.CODEX_HOME = codexHome

    harness.storage = createMemorySecureStorage()
    _setSecureStorageForTesting(harness.storage)
    invalidateKimiCredentialCache()
    harness.fetchedUrls = []
    harness.routes = []
    harness.writeCodexCliLogin = () => {
      const authPath = join(codexHome, 'auth.json')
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
      return authPath
    }

    fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      harness.fetchedUrls.push(url)
      for (const route of harness.routes) {
        const answer = await route(url, init)
        if (answer) return answer
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch)

    resetConfig()
  })

  afterEach(() => {
    fetchSpy?.mockRestore()
    fetchSpy = null
    _setSecureStorageForTesting(null)
    invalidateKimiCredentialCache()
    consumeModelPersistSuppression()
    resetConfig()
    // A non-Anthropic profile resolved during a test must not stay cached for
    // the next file (testing.md, the #362 leak).
    invalidateActiveProviderCache()
    for (const key of HARNESS_ENV_KEYS) {
      const value = savedEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (codexHome) rmSync(codexHome, { force: true, recursive: true })
    codexHome = ''
  })

  return harness
}

function resetConfig(): void {
  // resetGlobalConfigForTests re-assigns only the DEFAULT keys; the optional
  // ones these suites write would survive it (testing.md).
  saveGlobalConfig(current => ({
    ...current,
    activeProviderProfileId: undefined,
    openaiAdditionalModelOptionsCache: undefined,
    openaiAdditionalModelOptionsCacheByProfile: undefined,
  }))
  resetGlobalConfigForTests()
  resetProjectConfigForTests()
}

// ---------------------------------------------------------------------------
// Mounting and driving
// ---------------------------------------------------------------------------

export type AppStateChange = { newState: AppState; oldState: AppState }

export type MountedProviderManager = {
  stdin: PassThrough
  getOutput: () => string
  /** The last rendered frame, ANSI stripped. */
  frame: () => string
  onDone: ReturnType<typeof mock<(result?: ProviderManagerResult) => void>>
  appStateChanges: AppStateChange[]
  dispose: () => Promise<void>
}

export async function mountProviderManager(options?: {
  mode?: 'first-run' | 'manage'
  onDone?: (result?: ProviderManagerResult) => void
  /** Session model the AppState starts with (the default state has none). */
  mainLoopModel?: string
  switchTo?: readonly string[]
}): Promise<MountedProviderManager> {
  const { stdout, stdin, getOutput } = createTestStreams()
  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const appStateChanges: AppStateChange[] = []
  const onDone = mock((result?: ProviderManagerResult) => {
    options?.onDone?.(result)
  })

  root.render(
    <AppStateProvider
      initialState={
        options?.mainLoopModel
          ? { ...getDefaultAppState(), mainLoopModel: options.mainLoopModel }
          : undefined
      }
      onChangeAppState={change => {
        appStateChanges.push(change)
      }}
    >
      <KeybindingSetup>
        <ProviderManager mode={options?.mode ?? 'manage'} onDone={onDone} switchTo={options?.switchTo} />
      </KeybindingSetup>
    </AppStateProvider>,
  )

  let disposed = false
  return {
    stdin,
    getOutput,
    frame: () => lastFrame(getOutput()),
    onDone,
    appStateChanges,
    dispose: async () => {
      if (disposed) return
      disposed = true
      root.unmount()
      stdin.end()
      stdout.end()
      await Bun.sleep(0)
    },
  }
}

export async function waitForFrame(
  mounted: MountedProviderManager,
  predicate: (frame: string) => boolean,
  label = 'frame',
  timeoutMs = 4000,
): Promise<string> {
  let frame = ''
  try {
    await waitForCondition(
      () => {
        frame = mounted.frame()
        return predicate(frame)
      },
      { timeoutMs, label },
    )
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n--- last frame ---\n${frame}`,
    )
  }
  return frame
}

/** Collapse every run of whitespace, so a wrapped line still reads as one. */
export function flatten(text: string): string {
  return text.replace(/\s+/g, ' ')
}

/**
 * Wait until every text shows. Matching runs over the whitespace-flattened
 * frame — a long status line wraps at the pane width — and the flattened
 * frame is what resolves.
 */
export async function waitForText(
  mounted: MountedProviderManager,
  ...texts: string[]
): Promise<string> {
  const frame = await waitForFrame(
    mounted,
    current => texts.every(text => flatten(current).includes(flatten(text))),
    texts.join(' + '),
  )
  return flatten(frame)
}

/** On the "which account?" screen, sign in again to the account named `name`. */
export async function signInAgain(
  mounted: MountedProviderManager,
  name: string,
  done?: () => boolean,
): Promise<void> {
  await waitForText(mounted, 'which account?')
  await selectRow(mounted, `Sign in again to ${name}`, 'j', done)
}

/** The session-model values pushed into AppState, in order. */
export function modelChanges(mounted: MountedProviderManager): Array<string | null> {
  return mounted.appStateChanges
    .filter(({ newState, oldState }) => newState.mainLoopModel !== oldState.mainLoopModel)
    .map(({ newState }) => newState.mainLoopModel)
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function focusedRowRegExp(label: string): RegExp {
  // "❯ 3. Edit provider   Update URL…" — the pointer, an optional row number
  // and favorite star, then the label as a whole word: "OpenAI" must not
  // match the focused "Azure OpenAI" row.
  return new RegExp(
    `^\\s*[❯>]\\s*(?:\\d+\\.\\s+)?(?:★\\s*)?${escapeRegExp(label)}(?=\\s|$|\\()`,
  )
}

export function isRowFocused(mounted: MountedProviderManager, label: string): boolean {
  const re = focusedRowRegExp(label)
  return mounted.frame().split('\n').some(line => re.test(line))
}

/**
 * Move a Select's focus onto `label`, one key at a time.
 *
 * Ink attaches a Select's key listener in a passive effect, after the frame
 * that first paints it, so a key written the instant the frame appears can
 * reach no listener. Re-press only while the pointer has not moved.
 */
export async function focusRow(
  mounted: MountedProviderManager,
  label: string,
  key: 'j' | 'k' = 'j',
  presses = 45,
): Promise<void> {
  for (let press = 0; press < presses; press++) {
    if (isRowFocused(mounted, label)) return
    const before = mounted.frame()
    mounted.stdin.write(key)
    const deadline = Date.now() + 500
    while (Date.now() < deadline) {
      await Bun.sleep(10)
      if (isRowFocused(mounted, label) || mounted.frame() !== before) break
    }
  }
  if (!isRowFocused(mounted, label)) {
    throw new Error(
      `Timed out waiting for the "${label}" row to take focus\n--- last frame ---\n${mounted.frame()}`,
    )
  }
}

function focusedLine(mounted: MountedProviderManager, label: string): string | undefined {
  const re = focusedRowRegExp(label)
  return mounted
    .frame()
    .split('\n')
    .find(line => re.test(line))
    ?.trim()
}

/**
 * Press Enter on the focused `label` row until the screen leaves it — or, for
 * a row that closes the manager without repainting, until `until` holds.
 *
 * "Left" means the focused row's whole line (number, label, description) is
 * gone: a text input pre-filled with the label renders as "❯ OpenAI" too.
 */
export async function confirmRow(
  mounted: MountedProviderManager,
  label: string,
  until?: () => boolean,
): Promise<void> {
  const line = focusedLine(mounted, label)
  const left = (): boolean =>
    until
      ? until()
      : line === undefined
        ? !isRowFocused(mounted, label)
        : !mounted
            .frame()
            .split('\n')
            .some(current => current.trim() === line)
  for (let press = 0; press < 8; press++) {
    mounted.stdin.write('\r')
    const deadline = Date.now() + 500
    while (Date.now() < deadline) {
      await Bun.sleep(10)
      if (left()) return
    }
  }
  throw new Error(
    `Timed out waiting for Enter on the "${label}" row\n--- last frame ---\n${mounted.frame()}`,
  )
}

export async function selectRow(
  mounted: MountedProviderManager,
  label: string,
  key: 'j' | 'k' = 'j',
  until?: () => boolean,
): Promise<void> {
  await focusRow(mounted, label, key)
  await confirmRow(mounted, label, until)
}

/**
 * Submit a text step and wait until `next` shows. Re-presses Enter while the
 * step's own text stays on screen: the input may not be listening yet on the
 * frame that first paints it.
 */
export async function submitStep(
  mounted: MountedProviderManager,
  current: (frame: string) => boolean,
  next: (frame: string) => boolean,
  label = 'next step',
): Promise<string> {
  for (let press = 0; press < 8; press++) {
    mounted.stdin.write('\r')
    const deadline = Date.now() + 500
    while (Date.now() < deadline) {
      await Bun.sleep(10)
      const frame = mounted.frame()
      if (next(frame)) return frame
      if (!current(frame)) break
    }
    if (next(mounted.frame())) return mounted.frame()
    if (!current(mounted.frame())) break
  }
  return waitForFrame(mounted, next, label)
}

/** Type into the focused text input, replacing what it holds. */
export async function replaceInput(
  mounted: MountedProviderManager,
  text: string,
): Promise<void> {
  mounted.stdin.write('\x15') // ctrl+u: kill to line start (cursor sits at the end)
  await Bun.sleep(30)
  if (text) {
    mounted.stdin.write(text)
    await waitForFrame(mounted, frame => frame.includes(text), `typed "${text}"`)
  }
}

/** Send Esc and wait for `next`, re-sending while the screen has not moved. */
export async function pressEscUntil(
  mounted: MountedProviderManager,
  next: (frame: string) => boolean,
  label = 'after Esc',
): Promise<string> {
  for (let press = 0; press < 6; press++) {
    const before = mounted.frame()
    mounted.stdin.write('\x1b')
    const deadline = Date.now() + 600
    while (Date.now() < deadline) {
      await Bun.sleep(10)
      const frame = mounted.frame()
      if (next(frame)) return frame
      if (frame !== before) break
    }
    if (next(mounted.frame())) return mounted.frame()
  }
  return waitForFrame(mounted, next, label)
}

/** Open the manage menu's "Add provider" entry and wait for the preset list. */
export async function openPresetList(mounted: MountedProviderManager): Promise<void> {
  await waitForText(mounted, 'Provider manager', 'Add provider')
  await selectRow(mounted, 'Add provider', 'k')
  await waitForText(mounted, 'Choose provider preset')
}

export function profile(
  id: string,
  overrides: Partial<ProviderProfile> = {},
): ProviderProfile {
  return {
    id,
    name: `Profile ${id}`,
    provider: 'openai',
    baseUrl: 'https://api.example.test/v1',
    model: `model-${id}`,
    apiKey: `sk-${id}`,
    ...overrides,
  }
}
