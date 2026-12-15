// Mounting one notification hook on a real AppState store, for the cover
// suites written ahead of the remote-mode deletion.
//
// Every hook in this directory speaks through useNotifications(), which writes
// into AppState.notifications — the object the footer renders from. So the
// suites read what a hook said straight off the store rather than off a painted
// frame. The host calls the hook with props a test can change, and bumps a
// commit counter in an effect declared AFTER the hook: once the counter moves,
// the hook's own effects for that commit have run. That is what lets a suite
// assert that nothing was said without sleeping.
//
// The store goes in through AppStoreContext rather than AppStateProvider. The
// provider also subscribes to settings changes and, on each one, re-snapshots
// the hooks config (applySettingsChange) — process-wide state the settings
// suite would otherwise leave behind after it fires a change. None of these
// hooks reads anything else the provider adds.
//
// The queue arms its dismiss timers (5 s to 60 s) with setTimeout and keeps the
// handle in one module-level variable shared by every queue in the process. A
// timer left running fires inside a later file and clears that variable under
// whichever suite owns it by then, so cleanup() clears each one this mount
// armed before handing setTimeout back.
//
// NOT a `.test` file — it exports helpers, it does not register tests.

import { afterAll, beforeAll } from 'bun:test'
import * as React from 'react'
import { useEffect, useState } from 'react'

import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { Notification } from 'src/terminal/contexts/notifications.js'
import {
  type AppState,
  type AppStateStore,
  AppStoreContext,
  getDefaultAppState,
  useAppStateStore,
} from 'src/terminal/state/AppState.js'
import { createStore } from 'src/terminal/state/store.js'

type Box<P, R> = {
  setProps?: (next: { value: P }) => void
  setStore?: (next: AppStateStore) => void
  store?: AppStateStore
  result?: R
  commits: number
}

/** Hands the store to everything below, and lets a test swap it for a new one. */
function StoreHost<P, R>({
  initialStore,
  box,
  children,
}: {
  initialStore: AppStateStore
  box: Box<P, R>
  children: React.ReactNode
}): React.ReactNode {
  const [store, setStore] = useState(initialStore)
  box.setStore = setStore
  return <AppStoreContext.Provider value={store}>{children}</AppStoreContext.Provider>
}

function Host<P, R>({
  useHook,
  initialProps,
  box,
}: {
  useHook: (props: P) => R
  initialProps: P
  box: Box<P, R>
}): React.ReactNode {
  // Boxed, so a function-valued prop (a startup compute) is held, not called.
  const [props, setProps] = useState({ value: initialProps })
  box.setProps = setProps
  box.store = useAppStateStore()
  box.result = useHook(props.value)
  useEffect(() => {
    box.commits++
  })
  return null
}

/**
 * Record the queue's dismiss timers until the returned function clears them.
 * The queue passes its state as setTimeout's extra arguments
 * (`src/terminal/contexts/notifications.tsx`); nothing else a mounted hook
 * reaches does, and React's own timers must be left alone.
 */
function trackQueueTimers(): () => void {
  const real = globalThis.setTimeout
  const armed: ReturnType<typeof setTimeout>[] = []
  const tracking = ((handler: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = real(handler, ms, ...args)
    if (args.length > 0) armed.push(handle)
    return handle
  }) as typeof setTimeout
  globalThis.setTimeout = tracking
  return () => {
    for (const handle of armed) clearTimeout(handle)
    if (globalThis.setTimeout === tracking) globalThis.setTimeout = real
  }
}

export type MountedNotificationHook<P, R> = {
  /** The store the hook was mounted on; `replaceStore` does not change it. */
  store: AppStateStore
  /** The notification on screen, or null. */
  current: () => Notification | null
  /** On screen first, then the queue in order. */
  shown: () => Notification[]
  /** The text of each notification in `shown()`; '' for a JSX one. */
  texts: () => string[]
  /** What the hook returned on its last render. */
  result: () => R
  /** Re-render with new props and wait until the hook's effects have run. */
  setProps: (next: P) => Promise<void>
  /** Update a slice the hook reads and wait until its effects have run. */
  setAppState: (updater: (prev: AppState) => AppState) => Promise<void>
  /**
   * Put a fresh store (default state) under the hook and wait for the commit.
   * Every setter useNotifications hands out changes identity with it, so each
   * effect that depends on one runs again. Returns the new store.
   */
  replaceStore: () => Promise<AppStateStore>
  /** Wait for one more commit of the host (and so of the hook's effects). */
  nextCommit: (act: () => void, label: string) => Promise<void>
  until: (predicate: () => boolean, label: string) => Promise<void>
  /** Unmount, clear the queue's timers and restore setTimeout. Safe to call twice. */
  cleanup: () => Promise<void>
}

export function textOf(notification: Notification | null | undefined): string {
  return notification && 'text' in notification ? notification.text : ''
}

/** Let every queued microtask and the current macrotask finish. */
export function drain(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

export async function mountNotificationHook<P, R>(
  useHook: (props: P) => R,
  props: P,
  options: { state?: Partial<AppState> } = {},
): Promise<MountedNotificationHook<P, R>> {
  const box: Box<P, R> = { commits: 0 }
  const appStore = createStore<AppState>({ ...getDefaultAppState(), ...options.state })
  const untrack = trackQueueTimers()
  let mounted: Awaited<ReturnType<typeof mountHook>>
  try {
    mounted = await mountHook(
      <StoreHost initialStore={appStore} box={box}>
        <Host useHook={useHook} initialProps={props} box={box} />
      </StoreHost>,
    )
  } catch (error) {
    untrack()
    throw error
  }

  const until = (predicate: () => boolean, label: string) =>
    waitForCondition(predicate, { label, timeoutMs: 3000 })
  const nextCommit = async (act: () => void, label: string) => {
    const before = box.commits
    act()
    await until(() => box.commits > before, label)
  }

  let done = false
  const cleanup = async () => {
    if (done) return
    done = true
    try {
      await mounted.cleanup()
    } finally {
      untrack()
    }
  }

  try {
    await until(() => box.commits > 0 && box.store !== undefined, 'the first commit')
  } catch (error) {
    await cleanup()
    throw error
  }
  const store = box.store!
  const current = () => store.getState().notifications.current
  const shown = () => {
    const { current: now, queue } = store.getState().notifications
    return now ? [now, ...queue] : [...queue]
  }

  return {
    store,
    current,
    shown,
    texts: () => shown().map(textOf),
    result: () => box.result as R,
    setProps: next => nextCommit(() => box.setProps!({ value: next }), 'the re-render with new props'),
    setAppState: updater => nextCommit(() => store.setState(updater), 'the re-render after an AppState update'),
    replaceStore: async () => {
      const next = createStore<AppState>(getDefaultAppState())
      await nextCommit(() => box.setStore!(next), 'the re-render on a new store')
      return next
    },
    nextCommit,
    until,
    cleanup,
  }
}

const ANTHROPIC_PROFILE = {
  id: 'p-notif-cover-anthropic',
  name: 'Anthropic',
  provider: 'anthropic' as const,
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-sonnet-4-5',
}
const OPENAI_PROFILE = {
  id: 'p-notif-cover-openai',
  name: 'OpenAI',
  provider: 'openai' as const,
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-5',
}

/**
 * Pin the active provider for the calling file: an Anthropic profile (the
 * first-party API) by default, an OpenAI one on request. The profiles live in
 * the in-memory test config, which every file in the run shares, so the
 * caller's profiles and active id are put back in afterAll. Call it at the top
 * level of the suite so the hooks register in that file's scope.
 */
export function useNotificationProviders(): { activate: (which: 'anthropic' | 'openai') => void } {
  let savedProfiles: ReturnType<typeof getGlobalConfig>['providerProfiles']
  let savedActiveId: string | undefined

  const activate = (which: 'anthropic' | 'openai') => {
    const id = which === 'anthropic' ? ANTHROPIC_PROFILE.id : OPENAI_PROFILE.id
    saveGlobalConfig(c => ({ ...c, activeProviderProfileId: id }))
    invalidateActiveProviderCache()
  }

  beforeAll(() => {
    const config = getGlobalConfig()
    savedProfiles = config.providerProfiles
    savedActiveId = config.activeProviderProfileId
    saveGlobalConfig(c => ({ ...c, providerProfiles: [ANTHROPIC_PROFILE, OPENAI_PROFILE] }))
    activate('anthropic')
  })

  afterAll(() => {
    saveGlobalConfig(c => ({ ...c, providerProfiles: savedProfiles, activeProviderProfileId: savedActiveId }))
    invalidateActiveProviderCache()
  })

  return { activate }
}
