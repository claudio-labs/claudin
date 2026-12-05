// useContainerStatus — the hook that owns the session's `docker events` watcher.
//
// It runs inside a real Ink root over the real AppState store. The watcher is a
// spy, so no docker is needed, and the hook's idle check is driven by hand: the
// 60 s interval it arms is captured from setInterval and ticked under
// setSystemTime, so an hour of idleness costs nothing.

import { PassThrough } from 'node:stream'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test'
import React, { useState } from 'react'
import { containerInfo } from 'src/agent/ui/tasks/__testutils__/taskFixtures.js'
import type { ContainerTaskState } from 'src/agent/tasks/ContainerTask/types.js'
import * as eventsWatcher from 'src/containers/docker/eventsWatcher.js'
import type { ContainerWatcherOptions } from 'src/containers/docker/eventsWatcher.js'
import { useContainerStatus } from 'src/containers/hooks/useContainerStatus.js'
import { markContainersStartedByUs } from 'src/containers/startedByUs.js'
import { updateLastInteractionTime } from 'src/platform/bootstrap/state.js'
import { getCwd } from 'src/shared/fs/cwd.js'
import { createRoot } from 'src/terminal/ink.js'
import {
  AppStateProvider,
  type AppStateStore,
  useAppStateStore,
} from 'src/terminal/state/AppState.js'

const IDLE_CHECK_MS = 60_000
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const START = new Date('2026-12-05T12:00:00Z').getTime()
const KILLSWITCH = 'CLAUDIN_DISABLE_CONTAINER_PANEL'

type FakeWatcher = { opts: ContainerWatcherOptions; stopped: boolean }
type IdleCheck = { fn: () => void; handle: unknown; cleared: boolean; clear: () => void }
type Ctl = { store: AppStateStore; setEnabled: (enabled: boolean) => void }
type Mounted = { ctl: Ctl; dispose: () => Promise<void> }

let watchers: FakeWatcher[] = []
let idleChecks: IdleCheck[] = []
const mounted: Mounted[] = []
const savedKillswitch = process.env[KILLSWITCH]
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval

function Harness({ ctl, initialEnabled }: { ctl: Partial<Ctl>; initialEnabled: boolean }) {
  const [enabled, setEnabled] = useState(initialEnabled)
  useContainerStatus(enabled)
  ctl.store = useAppStateStore()
  ctl.setEnabled = setEnabled
  return null
}

async function settle(ms = 40): Promise<void> {
  await Bun.sleep(ms)
}

async function mount(initialEnabled = true): Promise<Mounted> {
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
  ;(stdout as unknown as { columns: number }).columns = 100
  stdout.on('data', () => {})

  const root = await createRoot({
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    patchConsole: false,
  })
  const ctl: Partial<Ctl> = {}
  root.render(
    <AppStateProvider>
      <Harness ctl={ctl} initialEnabled={initialEnabled} />
    </AppStateProvider>,
  )
  await settle()

  let disposed = false
  const m: Mounted = {
    ctl: ctl as Ctl,
    dispose: async () => {
      if (disposed) return
      disposed = true
      root.unmount()
      stdin.end()
      stdout.end()
      await settle(0)
    },
  }
  mounted.push(m)
  return m
}

/** One run of every idle check the hook still has armed — what the real
 * 60 s interval would do. A check the hook cleared does not run. */
function tickIdleCheck(): void {
  for (const check of idleChecks) if (!check.cleared) check.fn()
}

/** Move the clock without the user touching anything. */
function advanceTo(ms: number): void {
  setSystemTime(START + ms)
}

/** Move the clock and record a keystroke at the new time. */
function userTypesAt(ms: number): void {
  setSystemTime(START + ms)
  updateLastInteractionTime(true)
}

function containerRows(store: AppStateStore): ContainerTaskState[] {
  return Object.values(store.getState().tasks ?? {}).filter(
    (t): t is ContainerTaskState => t.type === 'container',
  )
}

beforeEach(() => {
  watchers = []
  idleChecks = []
  delete process.env[KILLSWITCH]
  userTypesAt(0)

  spyOn(eventsWatcher, 'startContainerWatcher').mockImplementation(opts => {
    const watcher: FakeWatcher = { opts, stopped: false }
    watchers.push(watcher)
    return {
      stop: () => {
        watcher.stopped = true
      },
      refresh: () => {},
    }
  })
  spyOn(globalThis, 'setInterval').mockImplementation(((
    fn: () => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const handle = realSetInterval(fn, ms, ...args)
    if (ms === IDLE_CHECK_MS) {
      idleChecks.push({ fn, handle, cleared: false, clear: () => realClearInterval(handle) })
    }
    return handle
  }) as typeof setInterval)
  spyOn(globalThis, 'clearInterval').mockImplementation(((
    handle?: ReturnType<typeof setInterval>,
  ) => {
    for (const check of idleChecks) if (check.handle === handle) check.cleared = true
    realClearInterval(handle)
  }) as typeof clearInterval)
})

afterEach(async () => {
  // Unmount while the spies are still in place, so every interval the hook
  // armed is cleared through the real clearInterval before it is handed back.
  for (const m of mounted.splice(0)) await m.dispose()
  for (const check of idleChecks) check.clear()
  mock.restore()
  setSystemTime()
})

beforeAll(() => {
  delete process.env[KILLSWITCH]
})

afterAll(() => {
  if (savedKillswitch === undefined) delete process.env[KILLSWITCH]
  else process.env[KILLSWITCH] = savedKillswitch
  // The interaction clock is process-global; leave it at the real now.
  setSystemTime()
  updateLastInteractionTime(true)
})

describe('useContainerStatus — mount', () => {
  test('starts one watcher, scoped to the session cwd', async () => {
    await mount()
    expect(watchers).toHaveLength(1)
    expect(watchers[0]!.opts.cwd).toBe(getCwd())
    expect(watchers[0]!.stopped).toBe(false)
  })

  test('the killswitch starts no watcher and no idle check', async () => {
    process.env[KILLSWITCH] = '1'
    await mount()
    expect(watchers).toHaveLength(0)
    expect(idleChecks).toHaveLength(0)
  })

  test('a disabled hook starts nothing until it is enabled', async () => {
    const m = await mount(false)
    expect(watchers).toHaveLength(0)

    m.ctl.setEnabled(true)
    await settle()
    expect(watchers).toHaveLength(1)
  })

  test('unmount stops the watcher and clears the idle check', async () => {
    const m = await mount()
    await m.dispose()
    expect(watchers[0]!.stopped).toBe(true)
    expect(idleChecks.every(c => c.cleared)).toBe(true)
  })
})

describe('useContainerStatus — snapshots', () => {
  test('each snapshot becomes a container row in AppState', async () => {
    const m = await mount()
    watchers[0]!.opts.onSnapshot([containerInfo({ id: 'snap-row-1' })])
    await settle()

    const rows = containerRows(m.ctl.store)
    expect(rows.map(r => r.container.id)).toEqual(['snap-row-1'])
    expect(rows[0]!.startedByUs).toBe(false)
  })

  test('a container this session started is marked as ours', async () => {
    markContainersStartedByUs(['use-container-status-ours'])
    const m = await mount()
    watchers[0]!.opts.onSnapshot([containerInfo({ id: 'use-container-status-ours' })])
    await settle()

    expect(containerRows(m.ctl.store)[0]!.startedByUs).toBe(true)
  })

  test('a later snapshot without the container drops its row', async () => {
    const m = await mount()
    watchers[0]!.opts.onSnapshot([containerInfo({ id: 'snap-row-2' })])
    await settle()
    watchers[0]!.opts.onSnapshot([])
    await settle()

    expect(containerRows(m.ctl.store)).toHaveLength(0)
  })
})

describe('useContainerStatus — idle', () => {
  test('keeps watching while the user keeps typing', async () => {
    await mount()
    userTypesAt(2 * HOUR)
    tickIdleCheck()
    expect(watchers).toHaveLength(1)
    expect(watchers[0]!.stopped).toBe(false)
  })

  test('keeps watching up to a minute short of an hour without input', async () => {
    await mount()
    advanceTo(HOUR - MINUTE)
    tickIdleCheck()
    expect(watchers[0]!.stopped).toBe(false)
  })

  test('stops the watcher after an hour without input', async () => {
    await mount()
    advanceTo(HOUR)
    tickIdleCheck()
    expect(watchers[0]!.stopped).toBe(true)
  })

  test('starts watching again on the first input after an idle stop', async () => {
    const m = await mount()
    advanceTo(HOUR)
    tickIdleCheck()
    expect(watchers[0]!.stopped).toBe(true)

    userTypesAt(HOUR + 5 * MINUTE)
    tickIdleCheck()

    expect(watchers).toHaveLength(2)
    expect(watchers[1]!.stopped).toBe(false)
    expect(watchers[1]!.opts.cwd).toBe(getCwd())
    // The new watcher feeds the same rows: a stack brought up while the panel
    // slept shows up once the user is back.
    watchers[1]!.opts.onSnapshot([containerInfo({ id: 'after-idle-row' })])
    await settle()
    expect(containerRows(m.ctl.store).map(r => r.container.id)).toEqual(['after-idle-row'])
  })

  test('stays stopped while the user is still away', async () => {
    await mount()
    advanceTo(HOUR)
    tickIdleCheck()
    advanceTo(3 * HOUR)
    tickIdleCheck()
    tickIdleCheck()

    expect(watchers).toHaveLength(1)
    expect(watchers[0]!.stopped).toBe(true)
  })

  test('unmount stops the watcher that came back after an idle stop', async () => {
    const m = await mount()
    advanceTo(HOUR)
    tickIdleCheck()
    userTypesAt(HOUR + MINUTE)
    tickIdleCheck()

    await m.dispose()
    expect(watchers[1]!.stopped).toBe(true)
    expect(idleChecks.every(c => c.cleared)).toBe(true)
  })
})

describe('useContainerStatus — docker unusable', () => {
  test('after docker reports itself unusable, re-enabling starts no new watcher', async () => {
    const m = await mount()
    watchers[0]!.opts.onDisabled('the docker daemon is not running')

    m.ctl.setEnabled(false)
    await settle()
    m.ctl.setEnabled(true)
    await settle()

    expect(watchers).toHaveLength(1)
  })

  test('after docker reports itself unusable, input after an idle stop starts no new watcher', async () => {
    await mount()
    watchers[0]!.opts.onDisabled('the docker daemon is not running')
    advanceTo(HOUR)
    tickIdleCheck()
    userTypesAt(HOUR + MINUTE)
    tickIdleCheck()

    expect(watchers).toHaveLength(1)
  })
})
