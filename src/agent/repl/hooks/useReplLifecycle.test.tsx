// When the REPL keeps the Mac awake: caffeinate is a stand-in on the PATH that
// writes its launches down, as in preventSleep.test.ts, so this runs on Linux.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'
import * as React from 'react'
import { PassThrough } from 'stream'

import { useReplLifecycle } from 'src/agent/repl/hooks/useReplLifecycle.js'
import { forceStopPreventSleep } from 'src/platform/preventSleep.js'
import { render } from 'src/terminal/ink.js'
import { type AppState, AppStateProvider, useAppStateStore } from 'src/terminal/state/AppState.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'

const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
const realPath = process.env.PATH
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'repl-awake-'))
  const fake = join(dir, 'caffeinate')
  writeFileSync(fake, `#!/bin/sh\necho $$ >> '${join(dir, 'pids')}'\nexec sleep 30\n`)
  chmodSync(fake, 0o755)
  process.env.PATH = `${dir}${delimiter}${realPath}`
  Object.defineProperty(process, 'platform', { ...realPlatform, value: 'darwin' })
})
afterEach(() => {
  forceStopPreventSleep()
  process.env.PATH = realPath
  Object.defineProperty(process, 'platform', realPlatform)
  rmSync(dir, { recursive: true, force: true })
})

function isAwake(): boolean {
  const pids = join(dir, 'pids')
  if (!existsSync(pids)) return false
  return readFileSync(pids, 'utf8').trim().split('\n').some(pid => {
    try {
      process.kill(Number(pid), 0)
      return true
    } catch {
      return false
    }
  })
}

async function settles(expected: boolean): Promise<boolean> {
  for (let waited = 0; waited < 1_500 && isAwake() !== expected; waited += 20) await Bun.sleep(20)
  // Long enough for a launch, or an end, that should not have come.
  await Bun.sleep(600)
  return isAwake()
}

const agent = (status: string): AppState['tasks'] =>
  ({ a1: { id: 'a1', type: 'local_agent', status, agentType: 'Code', isBackgrounded: true } }) as unknown as AppState['tasks']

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

async function mount(tasks: AppState['tasks'], { isLoading = false, asking = false } = {}): Promise<{ unmount: () => void }> {
  const stream = new PassThrough()
  stream.on('data', () => {})
  return render(
    <AppStateProvider initialState={{ ...getDefaultAppState(), tasks }}>
      <Harness isLoading={isLoading} asking={asking} />
    </AppStateProvider>,
    { stdout: stream as unknown as NodeJS.WriteStream, patchConsole: false },
  )
}

describe('the Mac stays awake while something works', () => {
  test('census 12-31: an agent still running after the turn holds it, until it ends', async () => {
    const ui = await mount(agent('running'))
    expect(await settles(true)).toBe(true)
    store.setState(prev => ({ ...prev, tasks: agent('completed') }))
    expect(await settles(false)).toBe(false)
    ui.unmount()
  })

  test('control: a turn holds it', async () => {
    const ui = await mount({}, { isLoading: true })
    expect(await settles(true)).toBe(true)
    ui.unmount()
  })

  test('control: nothing running lets it sleep, and so does a question left for the user', async () => {
    const idle = await mount(agent('completed'))
    expect(await settles(false)).toBe(false)
    idle.unmount()
    const asking = await mount(agent('running'), { isLoading: true, asking: true })
    expect(await settles(false)).toBe(false)
    asking.unmount()
  })
})
