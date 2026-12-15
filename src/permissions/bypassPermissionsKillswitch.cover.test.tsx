// Cover for bypassPermissionsKillswitch.ts, written ahead of the commit that
// deletes the remote-mode flag (getIsRemoteMode() has no setter, so it is
// always false). That commit drops the `if (getIsRemoteMode()) return` at the
// top of the hook's effect; nothing here sets, mocks or asserts on it, and
// every test passes unchanged without it.
//
// What it pins is the hook's wiring, which survives the deletion:
// useKickOffCheckAndDisableAutoModeIfNeeded runs the auto-mode gate check once
// on mount, against the store's permission context and the store's own
// setState, without touching the run-once latch; a change to either model
// field (mainLoopModel, mainLoopModelForSession) resets the latch FIRST and
// then checks again, reading the permission context as it is at that moment
// rather than the one captured at mount.
//
// The check itself is a `feature('TRANSCRIPT_CLASSIFIER')` block. Every
// feature() reads false under `bun test`, so lines 20-54 (the gate probe and
// the notification it queues) cannot run here: what is pinned instead is that
// without the flag the check never verifies gate access and leaves the state
// alone. verifyAutoModeGateAccess is stubbed in every test (it can probe the
// active provider over the network), so a mutation that lifts the gate stays
// offline. The other spies call through to the real functions; all are
// restored after each test.
//
// The AppState store reads settings when it is created, so the config dir and
// the original cwd point at an empty temp dir for the file and are put back.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'
import { feature } from 'bun:bundle'
import { mkdtempSync, realpathSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as React from 'react'

import * as killswitch from 'src/permissions/bypassPermissionsKillswitch.js'
import * as permissionSetup from 'src/permissions/permissionSetup.js'
import { getOriginalCwd, setOriginalCwd } from 'src/platform/bootstrap/state.js'
import { resetSettingsCache } from 'src/platform/settings/settingsCache.js'
import { type MountedHook, mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { AppStateProvider, type AppStateStore, useAppStateStore } from 'src/terminal/state/AppState.js'
import type { ToolPermissionContext } from 'src/tools/Tool.js'

const realCheck = killswitch.checkAndDisableAutoModeIfNeeded
const realReset = killswitch.resetAutoModeGateCheck

const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR
const savedOriginalCwd = getOriginalCwd()
let root = ''

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'killswitch-cover-')))
  process.env.CLAUDIN_CONFIG_DIR = root
  setOriginalCwd(root)
  resetSettingsCache()
})

afterAll(() => {
  // Put the state back before removing the dir it points at.
  setOriginalCwd(savedOriginalCwd)
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  resetSettingsCache()
  rmSync(root, { recursive: true, force: true })
})

/** Every call to the two exports, in order, with the context the check got. */
type Call = { name: 'check'; ctx: ToolPermissionContext; setAppState: unknown } | { name: 'reset' }
let calls: Call[] = []
let mounted: MountedHook | null = null
let verify: ReturnType<typeof spyOn<typeof permissionSetup, 'verifyAutoModeGateAccess'>>

beforeEach(() => {
  calls = []
  verify = spyOn(permissionSetup, 'verifyAutoModeGateAccess').mockImplementation(async () => ({
    updateContext: (ctx: ToolPermissionContext) => ctx,
    notification: undefined,
  }))
  spyOn(killswitch, 'checkAndDisableAutoModeIfNeeded').mockImplementation((ctx, setAppState) => {
    calls.push({ name: 'check', ctx, setAppState })
    return realCheck(ctx, setAppState)
  })
  spyOn(killswitch, 'resetAutoModeGateCheck').mockImplementation(() => {
    calls.push({ name: 'reset' })
    realReset()
  })
})

afterEach(async () => {
  await mounted?.cleanup()
  mounted = null
  mock.restore()
})

function Harness({ ctl }: { ctl: { store?: AppStateStore } }): React.ReactNode {
  killswitch.useKickOffCheckAndDisableAutoModeIfNeeded()
  ctl.store = useAppStateStore()
  return null
}

async function mount(): Promise<AppStateStore> {
  const ctl: { store?: AppStateStore } = {}
  mounted = await mountHook(
    <AppStateProvider>
      <Harness ctl={ctl} />
    </AppStateProvider>,
  )
  await waitForCondition(() => calls.length > 0, { label: 'the mount-time gate check' })
  return ctl.store!
}

const checks = (): Extract<Call, { name: 'check' }>[] =>
  calls.filter((c): c is Extract<Call, { name: 'check' }> => c.name === 'check')

describe('useKickOffCheckAndDisableAutoModeIfNeeded', () => {
  test('on mount, checks once against the store context and setState, without resetting the latch', async () => {
    const store = await mount()

    expect(calls.map(c => c.name)).toEqual(['check'])
    expect(checks()[0]!.ctx).toBe(store.getState().toolPermissionContext)
    expect(checks()[0]!.setAppState).toBe(store.setState)
  })

  test('a main-loop model change resets the latch, then checks the context as it is now', async () => {
    const store = await mount()
    // Not a dependency of the effect: changing it alone runs nothing, and the
    // next check must see it rather than the context captured at mount.
    store.setState(prev => ({
      ...prev,
      toolPermissionContext: { ...prev.toolPermissionContext, mode: 'acceptEdits' },
    }))
    const current = store.getState().toolPermissionContext

    store.setState(prev => ({ ...prev, mainLoopModel: 'opus' }))
    await waitForCondition(() => checks().length === 2, { label: 'the re-check after /model' })

    expect(calls.map(c => c.name)).toEqual(['check', 'reset', 'check'])
    expect(checks()[1]!.ctx).toBe(current)
    expect(checks()[1]!.ctx.mode).toBe('acceptEdits')
    expect(checks()[1]!.setAppState).toBe(store.setState)
  })

  test('a session model change does the same', async () => {
    const store = await mount()

    store.setState(prev => ({ ...prev, mainLoopModelForSession: 'sonnet' }))
    await waitForCondition(() => checks().length === 2, { label: 'the re-check after a session model change' })

    expect(calls.map(c => c.name)).toEqual(['check', 'reset', 'check'])
  })

  test('each later change resets and checks again', async () => {
    const store = await mount()

    store.setState(prev => ({ ...prev, mainLoopModel: 'opus' }))
    await waitForCondition(() => checks().length === 2, { label: 'the second check' })
    store.setState(prev => ({ ...prev, mainLoopModel: 'haiku' }))
    await waitForCondition(() => checks().length === 3, { label: 'the third check' })

    expect(calls.map(c => c.name)).toEqual(['check', 'reset', 'check', 'reset', 'check'])
  })
})

// The shipped build turns the classifier on, and this pins only the build
// without it, so `bun test --feature=TRANSCRIPT_CLASSIFIER` skips it.
const CLASSIFIER = feature('TRANSCRIPT_CLASSIFIER') ? true : false

describe.if(!CLASSIFIER)('checkAndDisableAutoModeIfNeeded — a build without the classifier', () => {
  test('without the transcript classifier in the build, it verifies nothing and leaves the state alone', async () => {
    const setAppState = mock((_f: unknown) => {})
    const ctx = { mode: 'default' } as ToolPermissionContext

    await expect(realCheck(ctx, setAppState)).resolves.toBeUndefined()
    // A second call after a reset behaves the same: there is no latch to trip.
    realReset()
    await realCheck(ctx, setAppState)

    expect(verify).not.toHaveBeenCalled()
    expect(setAppState).not.toHaveBeenCalled()
  })
})
