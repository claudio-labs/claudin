// Mounting the notification hooks of src/platform/notifications/ on a real Ink
// root, for the cover suites written ahead of the remote-mode deletion
// (useIDEStatusIndicator, useLspInitializationNotification,
// useMcpConnectivityStatus, usePluginAutoupdateNotification,
// usePluginInstallationStatus). The "B" only keeps it apart from a harness
// another round adds beside it.
//
// Every one of those hooks speaks through useNotifications(), which writes
// AppState. So the host renders each notification the store holds — the
// current one, then the queue — as `<key> » <text or jsx>` on its own line,
// and hands the test the store for the structured fields (priority, color,
// timeoutMs) and for plugin state.
//
// The hooks and the notification queue arm timers: the IDE hint waits 3 s,
// the LSP poll runs every 5 s, and every toast expires through a setTimeout
// whose handle notifications.tsx keeps in a module variable. The recorder
// wraps setTimeout/setInterval while a test runs, so a suite can see what was
// armed and with which delay, fire a timer instead of waiting it out, and see
// whether a cleanup cleared it. Whatever is still pending when the test ends
// is cleared before the globals go back — a toast timer left running would
// fire inside a later file and null the handle that file's toast is using.
// A test that arms a module timer which must run to completion (the scroll
// drain in bootstrap/state) waits for it before it ends.
//
// CLAUDIN_CONFIG_DIR points at a temp dir for the whole file, so IDE
// detection reads lockfiles the suite wrote and nothing reaches the
// developer's own config home; the settings cache is reset on both sides of
// the swap.
//
// NOT a `.test` file — it exports helpers, it does not register tests.

import { afterAll, afterEach, beforeAll, beforeEach } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as React from 'react'

import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import {
  lastFrame,
  type MountedHook,
  mountHook,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { Notification } from 'src/terminal/contexts/notifications.js'
import { Box, Text } from 'src/terminal/ink.js'
import { AppStateProvider, useAppState, useAppStateStore } from 'src/terminal/state/AppState.js'
import type { AppState, AppStateStore } from 'src/terminal/state/AppStateStore.js'

// ---------------------------------------------------------------------------
// Timers

export type RecordedTimer = {
  kind: 'timeout' | 'interval'
  delay: number
  fn: (...args: unknown[]) => unknown
  args: unknown[]
  handle: ReturnType<typeof setTimeout>
  cleared: boolean
  /** Times the runtime (or `fire`) ran it. */
  runs: number
}

export type TimerRecorder = {
  /** Every timer armed since the test started, in order. */
  all: () => RecordedTimer[]
  /** Armed, not cleared, and (for a timeout) not run yet. */
  pending: (delay?: number) => RecordedTimer[]
  /**
   * Run a timer now instead of waiting for it. A timeout is cleared first, so
   * the runtime does not run it a second time; an interval is ticked once and
   * stays armed.
   */
  fire: (timer: RecordedTimer) => void
}

type TimerState = {
  records: RecordedTimer[]
  byHandle: Map<unknown, RecordedTimer>
  real: {
    setTimeout: typeof setTimeout
    clearTimeout: typeof clearTimeout
    setInterval: typeof setInterval
    clearInterval: typeof clearInterval
  }
}

function installTimers(): TimerState {
  const real = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  }
  const state: TimerState = { records: [], byHandle: new Map(), real }

  const arm = (kind: RecordedTimer['kind']) =>
    ((fn: (...args: unknown[]) => unknown, delay?: number, ...args: unknown[]) => {
      const record = { kind, delay: delay ?? 0, fn, args, cleared: false, runs: 0 } as RecordedTimer
      const run = (...runArgs: unknown[]) => {
        record.runs++
        return fn(...runArgs)
      }
      const armReal = kind === 'timeout' ? real.setTimeout : real.setInterval
      record.handle = (armReal as (f: (...a: unknown[]) => unknown, d?: number, ...a: unknown[]) => ReturnType<typeof setTimeout>)(
        run,
        delay,
        ...args,
      )
      state.records.push(record)
      state.byHandle.set(record.handle, record)
      return record.handle
    }) as unknown

  const clear = (kind: RecordedTimer['kind']) =>
    ((handle?: ReturnType<typeof setTimeout>) => {
      const record = state.byHandle.get(handle)
      if (record) record.cleared = true
      ;(kind === 'timeout' ? real.clearTimeout : real.clearInterval)(handle)
    }) as unknown

  globalThis.setTimeout = arm('timeout') as typeof setTimeout
  globalThis.setInterval = arm('interval') as typeof setInterval
  globalThis.clearTimeout = clear('timeout') as typeof clearTimeout
  globalThis.clearInterval = clear('interval') as typeof clearInterval
  return state
}

function isPending(t: RecordedTimer): boolean {
  return !t.cleared && (t.kind === 'interval' || t.runs === 0)
}

function uninstallTimers(state: TimerState): void {
  for (const t of state.records) {
    if (!isPending(t)) continue
    ;(t.kind === 'timeout' ? state.real.clearTimeout : state.real.clearInterval)(t.handle)
    t.cleared = true
  }
  globalThis.setTimeout = state.real.setTimeout
  globalThis.clearTimeout = state.real.clearTimeout
  globalThis.setInterval = state.real.setInterval
  globalThis.clearInterval = state.real.clearInterval
}

// ---------------------------------------------------------------------------
// The host

type HostProbe<P> = {
  store: AppStateStore | null
  setProps: ((props: P) => void) | null
  commits: number
}

function line(n: Notification): React.ReactNode {
  return (
    <Box key={n.key}>
      <Text>{`${n.key} » `}</Text>
      {'jsx' in n ? n.jsx : <Text>{n.text}</Text>}
    </Box>
  )
}

function Host<P>({
  useHook,
  initialProps,
  probe,
}: {
  useHook: (props: P) => void
  initialProps: P
  probe: HostProbe<P>
}): React.ReactNode {
  const [props, setProps] = React.useState<P>(() => initialProps)
  const store = useAppStateStore()
  useHook(props)
  const notifications = useAppState(s => s.notifications)
  probe.store = store
  probe.setProps = setProps
  // Declared after the hook, so it runs after the hook's own effects in the
  // same commit: a bump here means the hook has finished reacting.
  React.useEffect(() => {
    probe.commits++
  })
  const all = [...(notifications.current ? [notifications.current] : []), ...notifications.queue]
  return (
    <Box flexDirection="column">
      <Text>{all.length === 0 ? 'no notifications' : `${all.length} notification(s)`}</Text>
      {all.map(line)}
    </Box>
  )
}

export type MountedNotificationHook<P> = {
  store: AppStateStore
  frame: () => string
  until: (predicate: (frame: string) => boolean, label: string) => Promise<void>
  /** The current notification first, then the queue. */
  notifications: () => Notification[]
  keys: () => string[]
  get: (key: string) => Notification | undefined
  /** Re-render with new props and wait until the hook's effects have run. */
  update: (props: P) => Promise<void>
  /**
   * Change a slice of the store the hook (or the notification list) reads,
   * and wait until the hook's effects have run. A slice nothing reads
   * commits nothing, and this times out.
   */
  setState: (f: (prev: AppState) => AppState) => Promise<void>
  /**
   * Run `act` — something that sets the hook's own state, like a subscription
   * callback — and wait for the commit it causes, effects included.
   */
  act: (act: () => void) => Promise<void>
  cleanup: () => Promise<void>
}

export type NotificationHookHarness = {
  timers: TimerRecorder
  mount: <P>(
    useHook: (props: P) => void,
    props: P,
    options?: { initialState?: AppState },
  ) => Promise<MountedNotificationHook<P>>
  /** The config dir this file reads, a fresh temp dir. */
  configDir: () => string
}

/**
 * Call at the top level of a test file: the hooks register in that file.
 * Every host still mounted when a test ends is unmounted, then every timer
 * the test armed is cleared, then the timer globals go back.
 */
export function useNotificationHookHarness(): NotificationHookHarness {
  let timerState: TimerState | null = null
  const mounted: MountedHook[] = []
  let dir = ''
  let savedConfigDir: string | undefined

  beforeAll(() => {
    savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'notif-hooks-b-')))
    process.env.CLAUDIN_CONFIG_DIR = dir
    resetSettingsCache()
  })

  afterAll(() => {
    if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
    else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
    resetSettingsCache()
    rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    timerState = installTimers()
  })

  afterEach(async () => {
    while (mounted.length > 0) await mounted.pop()!.cleanup()
    if (timerState) uninstallTimers(timerState)
    timerState = null
  })

  const timers: TimerRecorder = {
    all: () => [...(timerState?.records ?? [])],
    pending: delay =>
      (timerState?.records ?? []).filter(t => isPending(t) && (delay === undefined || t.delay === delay)),
    fire: t => {
      if (t.kind === 'timeout') {
        timerState?.real.clearTimeout(t.handle)
        t.cleared = true
      }
      t.runs++
      t.fn(...t.args)
    },
  }

  async function mount<P>(
    useHook: (props: P) => void,
    props: P,
    options?: { initialState?: AppState },
  ): Promise<MountedNotificationHook<P>> {
    const probe: HostProbe<P> = { store: null, setProps: null, commits: 0 }
    const hook = await mountHook(
      <AppStateProvider initialState={options?.initialState}>
        <Host useHook={useHook} initialProps={props} probe={probe} />
      </AppStateProvider>,
      { columns: 200 },
    )
    mounted.push(hook)
    await waitForCondition(() => probe.commits > 0, { label: 'the first commit', timeoutMs: 5000 })

    const frame = () => lastFrame(hook.streams.getOutput())
    const notifications = () => {
      const { current, queue } = probe.store!.getState().notifications
      return [...(current ? [current] : []), ...queue]
    }
    const afterCommit = async (act: () => void, label: string) => {
      const before = probe.commits
      act()
      await waitForCondition(() => probe.commits > before, { label, timeoutMs: 5000 })
    }

    return {
      store: probe.store!,
      frame,
      until: (predicate, label) =>
        waitForCondition(() => predicate(frame()), { label, timeoutMs: 5000 }).catch(err => {
          throw new Error(`${(err as Error).message}\nLast frame:\n${frame()}`)
        }),
      notifications,
      keys: () => notifications().map(n => n.key),
      get: key => notifications().find(n => n.key === key),
      update: next => afterCommit(() => probe.setProps!(next), 'the commit after new props'),
      setState: f => afterCommit(() => probe.store!.setState(f), 'the commit after a store change'),
      act: fn => afterCommit(fn, 'the commit after act'),
      cleanup: hook.cleanup,
    }
  }

  return { timers, mount, configDir: () => dir }
}
