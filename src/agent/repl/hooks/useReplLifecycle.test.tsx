// When the REPL keeps the Mac awake: caffeinate is a stand-in on the PATH that
// writes its launches down, as in preventSleep.test.ts, so this runs on Linux.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as React from 'react'
import { PassThrough } from 'stream'

import { useReplLifecycle } from 'src/agent/repl/hooks/useReplLifecycle.js'
import { installFakeCaffeinate, isAlive, launches, removeFakeCaffeinate } from 'src/platform/__testutils__/fakeCaffeinate.js'
import { render } from 'src/terminal/ink.js'
import { type AppState, AppStateProvider, useAppStateStore } from 'src/terminal/state/AppState.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'

let ui: { unmount: () => void } | undefined

beforeEach(installFakeCaffeinate)
afterEach(() => {
  ui?.unmount()
  removeFakeCaffeinate()
})

const isAwake = (): boolean => launches().some(({ pid }) => isAlive(pid))

/** Whether it holds the Mac, once it does as expected: a loaded machine takes its time to launch one. */
async function settles(expected: boolean): Promise<boolean> {
  for (let waited = 0; waited < 10_000 && isAwake() !== expected; waited += 20) await Bun.sleep(20)
  // Long enough for a launch, or an end, that should not have come.
  await Bun.sleep(600)
  return isAwake()
}

/** One background task: an agent at work, unless `fields` say otherwise. */
const task = (fields: Record<string, unknown> = {}): AppState['tasks'] =>
  ({ t1: { id: 't1', type: 'local_agent', status: 'running', agentType: 'Code', isBackgrounded: true, ...fields } }) as unknown as AppState['tasks']

type Store = ReturnType<typeof useAppStateStore>
let store: Store

function Harness({ isLoading, asking }: { isLoading: boolean; asking: boolean }): null {
  store = useAppStateStore()
  useReplLifecycle({
    isLoading,
    isWaitingForApproval: asking,
    isShowingLocalJSXCommand: false,
    toolUseConfirmQueue: [],
    pendingWorkerRequest: false,
    pendingSandboxRequest: false,
  })
  return null
}

async function mount(tasks: AppState['tasks'], { isLoading = false, asking = false } = {}): Promise<void> {
  const stream = new PassThrough()
  stream.on('data', () => {})
  ui = await render(
    <AppStateProvider initialState={{ ...getDefaultAppState(), tasks }}>
      <Harness isLoading={isLoading} asking={asking} />
    </AppStateProvider>,
    { stdout: stream as unknown as NodeJS.WriteStream, patchConsole: false },
  )
}

describe('the Mac stays awake while something works', () => {
  test('census 12-31: an agent still running after the turn holds it, until it ends', async () => {
    await mount(task())
    expect(await settles(true)).toBe(true)
    store.setState(prev => ({ ...prev, tasks: task({ status: 'completed' }) }))
    expect(await settles(false)).toBe(false)
  }, 30_000)

  test('census 12-31: so does a turn kept running from another session', async () => {
    await mount(task({ agentType: 'main-session' }))
    expect(await settles(true)).toBe(true)
  }, 30_000)

  test('control: a turn holds it', async () => {
    await mount({}, { isLoading: true })
    expect(await settles(true)).toBe(true)
  }, 30_000)

  // A server or a wait for CI may never end: one held a Mac for 21 hours.
  test('control: a command in the background lets it sleep', async () => {
    await mount(task({ type: 'local_bash', agentType: undefined }))
    expect(await settles(false)).toBe(false)
  })

  test('control: so does a question left for the user, whatever runs', async () => {
    await mount(task(), { isLoading: true, asking: true })
    expect(await settles(false)).toBe(false)
  })
})
