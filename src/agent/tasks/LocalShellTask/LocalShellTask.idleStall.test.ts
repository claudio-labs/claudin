// census 12-18 (plan §8c): one notification, and no kill, for a command that
// went to the background without being asked and then sat with no output and
// no CPU in its process tree.
//
// Bash's ceiling does not kill a command, it backgrounds it
// (`ShellCommand.#handleTimeout` → `backgroundExistingForegroundTask`); ctrl+b
// does the same through `backgroundAll`. From then on only `startStallWatchdog`
// looks at it, and that one speaks only when 45 s of silence end in a line that
// looks like a prompt. A command stuck on a lock, the network or a service
// waits forever without a word. With RunTests/Typecheck/Build off by default,
// Build's idle rule (no output AND no CPU in the tree) is what Bash inherits,
// as a notification. `CLAUDIN_BASH_IDLE_NOTIFY_MS` (default 180000, 0 = off)
// sets the threshold; it is read when the watchdog starts, so this file sets it
// before backgrounding anything.
//
// Real shells, real `ps` (Linux). The harness is the smallest one the
// lifecycle allows: `exec` a command, `registerForeground` it the way
// runShellCommand's progress loop does at 2 s, then background it through the
// production entry for each path. The notifications are read off the pending
// queue `enqueuePendingNotification` writes to, by task id.
//
// One shared window serves every case: a false alarm on a control would come
// on the same tick as the true one, so the controls are watched for as long as
// the red cases are, plus a margin that covers the next ticks.
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'
import { getCommandQueue, resetCommandQueue } from 'src/agent/messageQueueManager.js'
import { drainSdkEvents } from 'src/agent/sdkEventQueue.js'
import { isLocalShellTask } from 'src/agent/tasks/LocalShellTask/guards.js'
import {
  BACKGROUND_BASH_SUMMARY_PREFIX,
  backgroundAll,
  backgroundExistingForegroundTask,
  registerForeground,
  spawnShellTask,
} from 'src/agent/tasks/LocalShellTask/LocalShellTask.js'
import { exec } from 'src/platform/shell/Shell.js'
import type { ShellCommand } from 'src/shared/proc/ShellCommand.js'
import type { AppState } from 'src/terminal/state/AppStateStore.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'

const IDLE_ENV = 'CLAUDIN_BASH_IDLE_NOTIFY_MS'
const savedIdle = process.env[IDLE_ENV]

/** With a 3 s threshold the notice must come well before this. */
const NOTIFY_DEADLINE_MS = 25_000
/** Watched after the notice (or the deadline): covers the watchdog's next ticks. */
const MARGIN_MS = 6_000
/** Never judge the controls on less than this, however early the notice came. */
const MIN_WINDOW_MS = 12_000
const WINDOW_TIMEOUT_MS = NOTIFY_DEADLINE_MS + MARGIN_MS + 20_000

const PROMPT_SUMMARY = 'appears to be waiting for interactive input'
const STATUS_RE = /<status>/

type Harness = { getState: () => AppState; setAppState: (f: (prev: AppState) => AppState) => void }

function makeStateHarness(): Harness {
  let state = getDefaultAppState()
  return {
    getState: () => state,
    setAppState: updater => {
      state = updater(state)
    },
  }
}

type Run = {
  description: string
  shellCommand: ShellCommand
  pid: number
  taskId: string
  harness: Harness
}

const runs: Run[] = []

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** `performance.now`, not `Date.now`: one test below freezes the wall clock. */
async function waitUntil(done: () => boolean, deadlineMs: number): Promise<boolean> {
  const end = performance.now() + deadlineMs
  while (performance.now() < end) {
    if (done()) return true
    await sleep(250)
  }
  return done()
}

async function start(command: string, description: string): Promise<Omit<Run, 'taskId' | 'harness'>> {
  // A ceiling far away: these tests background the command themselves.
  const shellCommand = await exec(command, new AbortController().signal, 'bash', {
    timeout: 10 * 60_000,
    shouldAutoBackground: true,
  })
  const pid = shellCommand.pid
  if (pid === undefined) throw new Error(`no pid for ${command}`)
  return { description, shellCommand, pid }
}

/** runShellCommand's foreground task, registered at 2 s, then backgrounded by its ceiling. */
async function backgroundedByTimeout(command: string, description: string): Promise<Run> {
  const harness = makeStateHarness()
  const started = await start(command, description)
  const toolUseId = `toolu_${description}`
  const taskId = registerForeground(
    { command, description, shellCommand: started.shellCommand },
    harness.setAppState,
    toolUseId,
  )
  if (!backgroundExistingForegroundTask(taskId, started.shellCommand, description, harness.setAppState, toolUseId)) {
    throw new Error(`could not background ${command}`)
  }
  const run = { ...started, taskId, harness }
  runs.push(run)
  return run
}

/** The same foreground task, backgrounded by ctrl+b. */
async function backgroundedByCtrlB(command: string, description: string): Promise<Run> {
  const harness = makeStateHarness()
  const started = await start(command, description)
  const taskId = registerForeground(
    { command, description, shellCommand: started.shellCommand },
    harness.setAppState,
    `toolu_${description}`,
  )
  backgroundAll(harness.getState, harness.setAppState)
  const run = { ...started, taskId, harness }
  runs.push(run)
  return run
}

/** `run_in_background: true`: the model asked for it. */
async function spawnedInBackground(command: string, description: string): Promise<Run> {
  const harness = makeStateHarness()
  const started = await start(command, description)
  const handle = await spawnShellTask(
    { command, description, shellCommand: started.shellCommand, toolUseId: `toolu_${description}` },
    { abortController: new AbortController(), getAppState: harness.getState, setAppState: harness.setAppState },
  )
  const run = { ...started, taskId: handle.taskId, harness }
  runs.push(run)
  return run
}

function notificationsFor(taskId: string): string[] {
  return getCommandQueue()
    .filter(command => command.mode === 'task-notification' && typeof command.value === 'string')
    .map(command => command.value as string)
    .filter(value => value.includes(`<task-id>${taskId}</task-id>`))
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function taskStatus(run: Run): string | undefined {
  const task = run.harness.getState().tasks[run.taskId]
  return isLocalShellTask(task) ? task.status : undefined
}

async function stopAll(): Promise<void> {
  const ending = runs.splice(0).map(run => {
    run.shellCommand.kill()
    return Promise.race([run.shellCommand.result, sleep(8_000)])
  })
  await Promise.all(ending)
  // LocalShellTask's completion handlers flush and enqueue after the result.
  await sleep(300)
  resetCommandQueue()
  drainSdkEvents()
}

describe('census 12-18: a command backgrounded without asking, then idle, gets one notice', () => {
  let idleTimeout: Run
  let idleCtrlB: Run
  let chatty: Run
  let busy: Run
  let explicit: Run
  /** The notifications each task had when the window closed. */
  const seen = new Map<string, string[]>()

  beforeAll(async () => {
    resetCommandQueue()
    drainSdkEvents()
    process.env[IDLE_ENV] = '3000'
    const windowStart = performance.now()
    ;[idleTimeout, idleCtrlB, chatty, busy, explicit] = await Promise.all([
      backgroundedByTimeout('echo compiling foo.c; sleep 300', 'idle-timeout'),
      backgroundedByCtrlB('echo linking app.o; sleep 300', 'idle-ctrlb'),
      backgroundedByTimeout('while :; do echo tick; sleep 1; done', 'chatty'),
      backgroundedByTimeout('yes > /dev/null', 'busy'),
      spawnedInBackground('echo serving on :3000; sleep 300', 'explicit'),
    ])
    await waitUntil(
      () => notificationsFor(idleTimeout.taskId).length > 0 && notificationsFor(idleCtrlB.taskId).length > 0,
      NOTIFY_DEADLINE_MS,
    )
    await sleep(Math.max(MARGIN_MS, MIN_WINDOW_MS - (performance.now() - windowStart)))
    for (const run of [idleTimeout, idleCtrlB, chatty, busy, explicit]) {
      seen.set(run.description, notificationsFor(run.taskId))
    }
  }, WINDOW_TIMEOUT_MS)

  afterAll(async () => {
    await stopAll()
    if (savedIdle === undefined) delete process.env[IDLE_ENV]
    else process.env[IDLE_ENV] = savedIdle
  }, 20_000)

  test('census 12-18 watchdog: timed-out to background, one line then silent and CPU-idle → ONE statusless notice naming the last output; nothing killed', () => {
    const notices = seen.get('idle-timeout')!
    expect(notices).toHaveLength(1)
    const notice = notices[0]!
    expect(notice).not.toMatch(STATUS_RE)
    expect(notice).toContain(`${BACKGROUND_BASH_SUMMARY_PREFIX}"idle-timeout"`)
    expect(notice).not.toContain(PROMPT_SUMMARY)
    expect(notice).toMatch(/no output/i)
    expect(notice).toMatch(/\bCPU\b/)
    expect(notice).toContain('compiling foo.c')
    expect(notice).toContain('TaskStop')
    // A notice, not a stop: the command is still running in the background.
    expect(isAlive(idleTimeout.pid)).toBe(true)
    expect(idleTimeout.shellCommand.status).toBe('backgrounded')
    expect(taskStatus(idleTimeout)).toBe('running')
  })

  test('census 12-18 watchdog: backgrounded by ctrl+b, then silent and CPU-idle → ONE statusless notice; nothing killed', () => {
    const notices = seen.get('idle-ctrlb')!
    expect(notices).toHaveLength(1)
    expect(notices[0]!).not.toMatch(STATUS_RE)
    expect(notices[0]!).toContain('linking app.o')
    expect(isAlive(idleCtrlB.pid)).toBe(true)
    expect(taskStatus(idleCtrlB)).toBe('running')
  })

  describe('controls', () => {
    test('a backgrounded command that keeps printing gets no notice', () => {
      expect(seen.get('chatty')).toEqual([])
      expect(taskStatus(chatty)).toBe('running')
    })

    test('a backgrounded command busy on CPU with no output gets no notice', () => {
      expect(seen.get('busy')).toEqual([])
      expect(taskStatus(busy)).toBe('running')
    })

    test('a command the model ran with run_in_background gets no idle notice, however quiet', () => {
      expect(seen.get('explicit')).toEqual([])
      expect(taskStatus(explicit)).toBe('running')
    })
  })
})

describe('controls: the interactive-prompt notice', () => {
  afterAll(async () => {
    setSystemTime()
    await stopAll()
  }, 20_000)

  // The prompt check waits for 45 s of silence on a 5 s tick. The wall clock is
  // moved instead of waited on: after the first tick has recorded the output,
  // each jump puts the next tick 50 s past it. The idle threshold stays at its
  // default (180 s), which the jumps do not reach before the prompt notice.
  test('a backgrounded command stopped at a (y/n) prompt still gets the "waiting for interactive input" notice', async () => {
    delete process.env[IDLE_ENV]
    resetCommandQueue()
    try {
      const run = await backgroundedByTimeout("printf 'Overwrite existing config? (y/n) '; sleep 300", 'prompt')
      await sleep(6_500)
      let notices: string[] = []
      for (let jump = 0; jump < 3 && notices.length === 0; jump++) {
        setSystemTime(Date.now() + 50_000)
        await waitUntil(() => notificationsFor(run.taskId).length > 0, 5_500)
        notices = notificationsFor(run.taskId)
      }
      expect(notices).toHaveLength(1)
      expect(notices[0]!).toContain(PROMPT_SUMMARY)
      expect(notices[0]!).not.toMatch(STATUS_RE)
      expect(notices[0]!).toContain('Overwrite existing config? (y/n)')
    } finally {
      setSystemTime()
      if (savedIdle === undefined) delete process.env[IDLE_ENV]
      else process.env[IDLE_ENV] = savedIdle
    }
  }, 40_000)
})
