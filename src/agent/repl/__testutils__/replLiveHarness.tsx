// Live-mount harness for <REPL>: a real Ink root over PassThrough streams, so a
// test can type, press keys and read the frame the user would see, where the
// snapshot suites in this directory only get the first frame of a mount.
//
// It sits ON TOP of replTestHarness.ts — call `useLiveReplEnv()` at the top
// level of a test file and it registers setupReplMocks/teardownReplMocks plus
// everything a live session touches beyond a single paint, in THAT file's
// scope:
//   * CLAUDIN_CONFIG_DIR → a temp dir. A submitted prompt writes history, the
//     transcript and the session title there; left alone those land in the
//     developer's ~/.claudin. getProjectDir's memo (keyed by cwd only) is
//     cleared on the way in and out.
//   * CLAUDIN_NO_FLICKER pinned per mount (inline '0' / fullscreen '1'), so the
//     developer's terminal (Ghostty turns fullscreen on by itself) does not
//     pick the layout.
//   * globalThis.fetch trapped: nothing a REPL turn does here may reach the
//     network, and a call that tries is recorded and refused.
//   * The footer's PR pill answers "no PR" instead of polling `gh pr view`
//     every 2 s: each poll is a real subprocess that outlives the test and
//     reaches GitHub with the developer's auth.
//   * The model boundary: `query` (src/agent/query.ts), the three prompt
//     context loaders and the Haiku title call are spied, and the turn is
//     whatever the test scripts with `fakeModel.next(...)`. spyOn patches the
//     live ESM binding useOnQuery reads; every spy is restored in afterAll.
//
// Nothing here uses mock.module beyond what replTestHarness already registers.

import { afterAll, afterEach, beforeAll, spyOn } from 'bun:test'
import type { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import * as React from 'react'
import stripAnsi from 'strip-ansi'

import * as contextModule from 'src/agent/context.js'
import * as promptsModule from 'src/agent/prompts/prompts.js'
import * as queryModule from 'src/agent/query.js'
import { REPL, type Props as REPLProps } from 'src/agent/repl/REPL.js'
import {
  mockReplProps,
  setupReplMocks,
  teardownReplMocks,
} from 'src/agent/repl/__testutils__/replTestHarness.js'
import { clearCommandQueue } from 'src/agent/messageQueueManager.js'
import * as listTtlRefresh from 'src/mcp/listTtlRefresh.js'
import { isTurnActive } from 'src/platform/bootstrap/state.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { getProjectDir } from 'src/sessions/pure/paths.js'
import * as sessionTitle from 'src/sessions/sessionTitle.js'
import { createRoot, useStdin } from 'src/terminal/ink.js'
import instances from 'src/terminal/ink/instances.js'
import { closeSidePanel } from 'src/terminal/sidePanelStore.js'
import { AppStateProvider, useAppStateStore } from 'src/terminal/state/AppState.js'
import * as ghPrStatus from 'src/vcs/git/ghPrStatus.js'

// ── fake model ──────────────────────────────────────────────────────────────

export type QueryParams = Parameters<typeof queryModule.query>[0]
export type QueryEvent = Parameters<typeof import('src/agent/messages/streaming.js').handleMessageFromStream>[0]
export type FakeTurn = (params: QueryParams) => AsyncGenerator<QueryEvent, void, unknown>

/** The scripted model: each `query()` call takes the next queued turn, or a
 *  turn that yields nothing when the queue is empty. */
export class FakeModel {
  readonly calls: QueryParams[] = []
  private readonly turns: FakeTurn[] = []

  next(turn: FakeTurn): void {
    this.turns.push(turn)
  }

  reset(): void {
    this.calls.length = 0
    this.turns.length = 0
  }

  run(params: QueryParams): AsyncGenerator<QueryEvent, void, unknown> {
    this.calls.push(params)
    const turn = this.turns.shift()
    if (turn) return turn(params)
    return (async function* empty() {})()
  }
}

export type Gate = { promise: Promise<void>; open: () => void }
export function gate(): Gate {
  let open!: () => void
  const promise = new Promise<void>(resolve => {
    open = resolve
  })
  return { promise, open }
}

/** Resolves when the gate opens or the turn's abort signal fires. */
export function untilOpenOrAborted(g: Gate, params: QueryParams): Promise<void> {
  const signal = params.toolUseContext.abortController.signal
  if (signal.aborted) return Promise.resolve()
  return Promise.race([
    g.promise,
    new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })),
  ])
}

// ── environment ─────────────────────────────────────────────────────────────

export type LiveEnv = {
  model: FakeModel
  configDir: string
  fetchCalls: string[]
  titles: string[]
}

const TITLE_FROM_HAIKU = 'Fake haiku title'
// The one stray fetch other files leave running: an SSE MCP connect that
// failed never closes its EventSource, which redials every 3 s (team memory
// mcp-latent-bugs-pinned-2026-11-27, #7; connection.remote.test.ts "sse: a
// refused port"). Any other loopback fetch is still the REPL's.
const LEAKED_MCP_SSE_URL_RE = /^http:\/\/127\.0\.0\.1:\d+\/sse$/

/**
 * Registers the REPL mocks and the live-session isolation in the calling
 * file's scope. Returns a handle whose fields are filled in beforeAll.
 */
export function useLiveReplEnv(): LiveEnv {
  const env: LiveEnv = { model: new FakeModel(), configDir: '', fetchCalls: [], titles: [] }
  const spies: Array<{ mockRestore: () => void }> = []
  const savedEnv: Record<string, string | undefined> = {}
  const ENV_KEYS = ['CLAUDIN_CONFIG_DIR', 'CLAUDIN_NO_FLICKER', 'CLAUDIN_DISABLE_TERMINAL_TITLE'] as const
  let savedFetch: typeof globalThis.fetch | undefined

  beforeAll(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
    env.configDir = mkdtempSync(join(tmpdir(), 'repl-live-'))
    process.env.CLAUDIN_CONFIG_DIR = env.configDir
    delete process.env.CLAUDIN_DISABLE_TERMINAL_TITLE
    getProjectDir.cache.clear?.()
    resetSettingsCache()

    savedFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!LEAKED_MCP_SSE_URL_RE.test(url)) env.fetchCalls.push(url)
      throw new Error('network is not available in REPL live tests')
    }) as unknown as typeof globalThis.fetch

    setupReplMocks()

    // The context loaders are memoized; runPostCompactCleanup (and /clear)
    // call `.cache.clear()` on them, which the spy must still answer.
    const userContextCache = contextModule.getUserContext.cache
    const systemContextCache = contextModule.getSystemContext.cache
    spies.push(
      spyOn(queryModule, 'query').mockImplementation(
        ((params: QueryParams) => env.model.run(params)) as unknown as typeof queryModule.query,
      ),
      spyOn(promptsModule, 'getSystemPrompt').mockImplementation(async () => ['fake system prompt']),
      spyOn(contextModule, 'getUserContext').mockImplementation(
        (async () => ({})) as unknown as typeof contextModule.getUserContext,
      ),
      spyOn(contextModule, 'getSystemContext').mockImplementation(
        (async () => ({})) as unknown as typeof contextModule.getSystemContext,
      ),
      spyOn(listTtlRefresh, 'refreshExpiredMcpLists').mockImplementation(async () => {}),
      spyOn(sessionTitle, 'generateSessionTitle').mockImplementation(async (text: string) => {
        env.titles.push(text)
        return TITLE_FROM_HAIKU
      }),
      spyOn(ghPrStatus, 'fetchPrStatus').mockImplementation(async () => null),
    )
    Object.assign(contextModule.getUserContext, { cache: userContextCache })
    Object.assign(contextModule.getSystemContext, { cache: systemContextCache })
  })

  afterEach(async () => {
    // Unmount first, then give a turn still in flight (a queued prompt the
    // processor picked up as the test ended) a moment to reach the model, so
    // it cannot take the next test's scripted turn.
    await unmountAll()
    await Bun.sleep(25)
    env.model.reset()
    clearCommandQueue()
    closeSidePanel()
  })

  afterAll(() => {
    for (const spy of spies) spy.mockRestore()
    teardownReplMocks()
    if (savedFetch) globalThis.fetch = savedFetch
    for (const key of ENV_KEYS) {
      const value = savedEnv[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    getProjectDir.cache.clear?.()
    resetSettingsCache()
    rmSync(env.configDir, { recursive: true, force: true })
  })

  return env
}

// ── mount ───────────────────────────────────────────────────────────────────

export type AppStore = ReturnType<typeof useAppStateStore>

type Probe = { store?: AppStore; events?: EventEmitter }

function ProbeComponent({ probe }: { probe: Probe }): null {
  probe.store = useAppStateStore()
  probe.events = useStdin().internal_eventEmitter as EventEmitter | undefined
  return null
}

const SYNC_START = '\x1B[?2026h'
const SYNC_END = '\x1B[?2026l'
const OUTPUT_CAP = 600_000

function lastFrame(output: string): string {
  let frame: string | null = null
  let cursor = 0
  while (cursor < output.length) {
    const start = output.indexOf(SYNC_START, cursor)
    if (start === -1) break
    const contentStart = start + SYNC_START.length
    const end = output.indexOf(SYNC_END, contentStart)
    if (end === -1) break
    const candidate = output.slice(contentStart, end)
    if (candidate.trim().length > 0) frame = candidate
    cursor = end + SYNC_END.length
  }
  return stripAnsi(frame ?? output)
}

/** Between presses of a key whose double press means something else. */
export const SINGLE_PRESS_MS = 1200

export const KEY = {
  enter: '\r',
  escape: '\x1B',
  ctrlC: '\x03',
  ctrlO: '\x0F',
  up: '\x1B[A',
  down: '\x1B[B',
  pageUp: '\x1B[5~',
  pageDown: '\x1B[6~',
} as const

export type LiveRepl = {
  store: AppStore
  events: EventEmitter | undefined
  /** Everything written to stdout since the mount (capped), ANSI kept. */
  raw: () => string
  frame: () => string
  write: (sequence: string) => void
  /** Types `text` one chunk at a time so the prompt's input mirror keeps up. */
  type: (text: string) => Promise<void>
  waitFor: (predicate: (frame: string) => boolean, label: string, timeoutMs?: number) => Promise<string>
  waitUntil: (check: () => boolean, label: string, timeoutMs?: number) => Promise<void>
  /** Re-sends `sequence` until `predicate` holds (a key written before the
   *  handler subscribed is dropped by Ink, so one-shotting it is flaky).
   *  `intervalMs` is the wait between presses: keep it above the 800 ms
   *  double-press window for Esc and Ctrl+C unless a double press is meant —
   *  two Ctrl+C inside it start the exit flow. */
  pressUntil: (
    sequence: string,
    predicate: (frame: string) => boolean,
    label: string,
    intervalMs?: number,
  ) => Promise<string>
  rerender: (overrides: Partial<REPLProps>) => void
  /** Changes the terminal width the way a window resize does. */
  resize: (columns: number) => void
  unmount: () => Promise<void>
}

export type MountOptions = {
  columns?: number
  rows?: number
  fullscreen?: boolean
}

const mounted = new Set<LiveRepl>()

export async function mountLiveRepl(
  overrides: Partial<REPLProps> = {},
  options: MountOptions = {},
): Promise<LiveRepl> {
  process.env.CLAUDIN_NO_FLICKER = options.fullscreen ? '1' : '0'

  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number }
  stdout.columns = options.columns ?? 100
  stdout.rows = options.rows ?? 40
  let output = ''
  stdout.on('data', chunk => {
    output += String(chunk)
    if (output.length > OUTPUT_CAP) output = output.slice(-OUTPUT_CAP / 2)
  })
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

  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
    exitOnCtrlC: false,
  })
  const probe: Probe = {}
  const render = (props: Partial<REPLProps>): void => {
    root.render(
      <AppStateProvider>
        <ProbeComponent probe={probe} />
        <REPL {...mockReplProps(props)} />
      </AppStateProvider>,
    )
  }
  render(overrides)

  const frame = (): string => lastFrame(output)
  const waitUntil = async (check: () => boolean, label: string, timeoutMs = 8000): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (check()) return
      await Bun.sleep(15)
    }
    throw new Error(`Timed out waiting for ${label}. Last frame:\n${frame().slice(-2500)}`)
  }
  const waitFor = async (
    predicate: (f: string) => boolean,
    label: string,
    timeoutMs = 8000,
  ): Promise<string> => {
    await waitUntil(() => predicate(frame()), label, timeoutMs)
    return frame()
  }

  let disposed = false
  const live: LiveRepl = {
    get store() {
      if (!probe.store) throw new Error('REPL store not captured yet')
      return probe.store
    },
    get events() {
      return probe.events
    },
    raw: () => output,
    frame,
    write: sequence => {
      stdin.write(sequence)
    },
    type: async text => {
      for (const ch of text) {
        stdin.write(ch)
        await Bun.sleep(2)
      }
      await Bun.sleep(30)
    },
    waitFor,
    waitUntil,
    pressUntil: async (sequence, predicate, label, intervalMs = 700) => {
      const deadline = Date.now() + Math.max(8000, intervalMs * 4)
      while (Date.now() < deadline) {
        stdin.write(sequence)
        const settle = Date.now() + intervalMs
        while (Date.now() < settle) {
          await Bun.sleep(20)
          if (predicate(frame())) return frame()
        }
      }
      throw new Error(`Timed out pressing for ${label}. Last frame:\n${frame().slice(-2500)}`)
    },
    rerender: props => render(props),
    resize: columns => {
      stdout.columns = columns
      // Ink subscribes to 'resize' only on a TTY stdout, and a TTY stream
      // gets diffs instead of whole frames, which lastFrame cannot read. So
      // call the handler the event would have reached.
      const ink = instances.get(stdout as unknown as NodeJS.WriteStream) as unknown as
        | { handleResize?: () => void }
        | undefined
      ink?.handleResize?.()
    },
    unmount: async () => {
      if (disposed) return
      disposed = true
      mounted.delete(live)
      root.unmount()
      stdin.end()
      stdout.end()
      await Bun.sleep(0)
    },
  }
  mounted.add(live)
  await waitUntil(() => probe.store !== undefined, 'the AppState store')
  return live
}

/** Unmounts whatever a failed test left mounted. */
export async function unmountAll(): Promise<void> {
  for (const live of [...mounted]) await live.unmount()
}

// The footer's effort segment, pinned to "medium" by replTestHarness. It is on
// screen whenever the prompt is, whatever else the footer shows: other suites
// in the same run can leave footer pills behind, which replace
// `? for shortcuts` with `↓ to navigate`.
export const PROMPT_READY = /◐ medium/
const SPINNER_HINT = 'esc to interrupt'

/** The prompt is on screen and no turn is running. */
export async function waitIdle(repl: LiveRepl): Promise<string> {
  await repl.waitUntil(
    () => !isTurnActive() && PROMPT_READY.test(repl.frame()) && !repl.frame().includes(SPINNER_HINT),
    'the idle prompt',
  )
  return repl.frame()
}

/** Types `text` and presses Enter once it shows in the prompt. */
export async function submitPrompt(repl: LiveRepl, text: string): Promise<void> {
  await repl.type(text)
  await repl.waitFor(f => f.includes(text), `"${text}" in the prompt`)
  repl.write(KEY.enter)
}
