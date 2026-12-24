import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import * as React from 'react'
import { PassThrough } from 'stream'

// Track what the hook would do without actually killing the test process or
// spawning real subprocesses. We install module mocks before importing the
// hook so the real `process.kill` / `spawnSync` / worktree lookups never run.
type Mocks = {
  killCalls: Array<{ pid: number; signal: NodeJS.Signals | number }>
  spawnSyncCalls: Array<unknown[]>
  currentWorktreeSession: unknown
  exitCallResult: React.ReactNode
}

const mocks: Mocks = {
  killCalls: [],
  spawnSyncCalls: [],
  currentWorktreeSession: null,
  exitCallResult: null,
}

// Captured BEFORE `beforeAll` installs the stub below. `mock.restore()` does not
// undo `mock.module()`, so without an explicit re-install the stubbed
// `child_process` stays in place for every test file that runs after this one in
// the same worker — and it is stdlib, so the victim need not import anything of
// ours to be hit. It cost a day here: the stub returns `{ status: 0 }` with no
// `stdout`, which made `bootSnapshot.test.ts` read `String(undefined)` as the
// output of `bin/claudin --help` and report the entire help text as changed.
const realChildProcess = { ...(await import('node:child_process')) }
// The worktree barrel's stub also replaced the getCurrentWorktreeSession that
// worktree/session.ts exports, so later files read this file's fake session.
const realWorktree = { ...(await import('src/vcs/git/worktree.js')) }
// The other three stubs below would leak the same way: a no-op session
// rename, an ExitFlow that renders nothing and an /exit command with no name.
const realConcurrentSessions = { ...(await import('src/sessions/concurrentSessions.js')) }
const realExitFlow = { ...(await import('src/platform/ExitFlow.js')) }
const realExitCommand = { ...(await import('src/commands/exit/index.js')) }

// `handleExit()` arms a 10s failsafe that runs
// `process.kill(process.pid, 'SIGKILL')`, and the branches exercised below (the
// worktree prompt, the collapsed double-press) return with it still ticking —
// the timer is deliberately not unref'd in production. `afterAll` hands
// `process.kill` back to the real one long before those 10s elapse, so the bomb
// goes off inside whatever file bun is running by then and takes the whole run
// down with exit 137 and no output to explain it. Record every timer armed
// while this file owns the globals and disarm them at teardown.
const armedTimers = new Set<ReturnType<typeof setTimeout>>()
const realSetTimeout = globalThis.setTimeout

beforeAll(() => {
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const handle = realSetTimeout(...args)
    armedTimers.add(handle)
    return handle
  }) as typeof setTimeout

  // Replace `process.kill` so SIGKILL paths don't actually terminate bun.
  const realKill = process.kill.bind(process)
  ;(process as unknown as { kill: typeof process.kill }).kill = ((
    pid: number,
    signal?: NodeJS.Signals | number,
  ) => {
    mocks.killCalls.push({ pid, signal: signal ?? 0 })
    return true
  }) as typeof process.kill
  // Restore on teardown via afterAll.
  ;(globalThis as unknown as { __realProcessKill: typeof process.kill }).__realProcessKill = realKill

  mock.module('child_process', () => ({
    spawnSync: (...args: unknown[]) => {
      mocks.spawnSyncCalls.push(args)
      return { status: 0 }
    },
  }))
  mock.module('src/sessions/concurrentSessions.js', () => ({
    updateSessionName: () => {},
  }))
  mock.module('src/vcs/git/worktree.js', () => ({
    getCurrentWorktreeSession: () => mocks.currentWorktreeSession,
  }))
  mock.module('src/platform/ExitFlow.js', () => ({
    ExitFlow: () => null,
  }))
  mock.module('src/commands/exit/index.js', () => ({
    default: {
      load: async () => ({
        call: async () => mocks.exitCallResult,
      }),
    },
  }))
})

afterAll(() => {
  mock.restore()
  mock.module('child_process', () => realChildProcess)
  mock.module('src/vcs/git/worktree.js', () => realWorktree)
  mock.module('src/sessions/concurrentSessions.js', () => realConcurrentSessions)
  mock.module('src/platform/ExitFlow.js', () => realExitFlow)
  mock.module('src/commands/exit/index.js', () => realExitCommand)
  globalThis.setTimeout = realSetTimeout
  for (const handle of armedTimers) clearTimeout(handle)
  armedTimers.clear()
  const realKill = (globalThis as unknown as { __realProcessKill?: typeof process.kill }).__realProcessKill
  if (realKill) {
    ;(process as unknown as { kill: typeof process.kill }).kill = realKill
  }
})

// Import AFTER mocks are installed.
const { useReplExit } = await import('src/agent/repl/hooks/useReplExit.js')
const { render } = await import('src/terminal/ink.js')

type HookResult = ReturnType<typeof useReplExit>

/** Poll: a state update commits, and is reported, on a later turn of the loop. */
async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms
  while (!check() && Date.now() < end) await new Promise<void>((r) => setTimeout(r, 5))
}

// Capture the hook return value across renders via a mutable ref the test
// holds. Ink renders the harness in a real React tree so state transitions
// flow through React the same way they do in REPL.tsx.
function Harness({ onResult }: { onResult: (r: HookResult) => void }) {
  const result = useReplExit()
  React.useEffect(() => {
    onResult(result)
  })
  return null
}

/**
 * `lateMs` holds back every result after the first, the way a busy process
 * commits a state update (and runs the effect that reports it) late.
 */
async function mountHarness({ lateMs = 0 }: { lateMs?: number } = {}): Promise<{
  getResult: () => HookResult
  unmount: () => void
}> {
  let latest: HookResult | null = null
  let reports = 0
  const stream = new PassThrough()
  stream.on('data', () => {})
  const instance = await render(
    <Harness
      onResult={(r) => {
        if (reports++ === 0 || lateMs === 0) latest = r
        else setTimeout(() => { latest = r }, lateMs)
      }}
    />,
    { stdout: stream as unknown as NodeJS.WriteStream, patchConsole: false },
  )
  await until(() => latest !== null)
  return {
    getResult: () => {
      if (!latest) throw new Error('hook did not produce a result')
      return latest
    },
    unmount: () => instance.unmount(),
  }
}

function resetMocks(): void {
  mocks.killCalls = []
  mocks.spawnSyncCalls = []
  mocks.currentWorktreeSession = null
  mocks.exitCallResult = null
}

describe('useReplExit', () => {
  test('initial state: not exiting, no exitFlow', async () => {
    resetMocks()
    const h = await mountHarness()
    try {
      const r = h.getResult()
      expect(r.isExiting).toBe(false)
      expect(r.exitFlow).toBeNull()
    } finally {
      h.unmount()
    }
  })

  test('worktree path: sets exitFlow and isExiting on first call', async () => {
    resetMocks()
    mocks.currentWorktreeSession = { name: 'wt-1' }
    const h = await mountHarness({ lateMs: 50 })
    try {
      await h.getResult().handleExit()
      // A fixed wait read the state before it committed on a loaded worker.
      await until(() => h.getResult().isExiting)
      const r = h.getResult()
      expect(r.isExiting).toBe(true)
      expect(r.exitFlow).not.toBeNull()
      // No kill yet — failsafe timer is armed but hasn't fired.
      expect(mocks.killCalls.length).toBe(0)
    } finally {
      h.unmount()
    }
  })

  // It was there before the session, so there is no keep-or-remove to ask.
  test('a worktree the session only entered exits without the dialog', async () => {
    resetMocks()
    mocks.currentWorktreeSession = { name: 'wt-1', attached: true }
    mocks.exitCallResult = null
    const h = await mountHarness()
    try {
      await h.getResult().handleExit()
      await new Promise<void>((r) => setTimeout(r, 10))
      expect(h.getResult().exitFlow).toBeNull()
    } finally {
      h.unmount()
    }
  })

  test('exit completes when call() returns null', async () => {
    resetMocks()
    // No worktree — falls through to exit.load().call().
    mocks.exitCallResult = null
    const h = await mountHarness()
    try {
      await h.getResult().handleExit()
      await new Promise<void>((r) => setTimeout(r, 10))
      const r = h.getResult()
      // exitFlowResult === null branch clears isExiting back to false.
      expect(r.isExiting).toBe(false)
      expect(r.exitFlow).toBeNull()
    } finally {
      h.unmount()
    }
  })

  test('same-press double-dispatch collapses (no SIGKILL within 250ms)', async () => {
    resetMocks()
    mocks.currentWorktreeSession = { name: 'wt-1' }
    const h = await mountHarness()
    try {
      // Two synchronous calls — both fire in the same tick (PromptInput +
      // useExitOnCtrlCDWithKeybindings). Second one must be collapsed.
      const p1 = h.getResult().handleExit()
      const p2 = h.getResult().handleExit()
      await Promise.all([p1, p2])
      await new Promise<void>((r) => setTimeout(r, 10))
      expect(mocks.killCalls.length).toBe(0)
    } finally {
      h.unmount()
    }
  })
})
