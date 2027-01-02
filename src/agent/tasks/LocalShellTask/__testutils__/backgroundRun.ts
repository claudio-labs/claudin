// A real command run in the background to its end, and what the model is told of it.
import { getCommandQueue } from 'src/agent/messageQueueManager.js'
import { type BashTaskKind, isLocalShellTask } from 'src/agent/tasks/LocalShellTask/guards.js'
import {
  backgroundAll,
  backgroundExistingForegroundTask,
  LocalShellTask,
  registerForeground,
  spawnShellTask,
} from 'src/agent/tasks/LocalShellTask/LocalShellTask.js'
import { exec } from 'src/platform/shell/Shell.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'

/** The ways a command gets to the background. */
export const WAYS = ['asked for', 'past its timeout', 'ctrl+b'] as const
export type Way = (typeof WAYS)[number]

type Ended = { status: string; code: number | undefined; notice: string }
type Options = { kind?: BashTaskKind; stop?: boolean; onStart?: (taskId: string) => void }

/**
 * Runs `command` in the background, one of the ways there, until it ends or is
 * stopped. The notice is the one queued by then: `-p` leaves once nothing runs
 * and nothing is queued, so one that came any later would be lost.
 */
export async function ended(command: string, way: Way, { kind, stop = false, onStart }: Options = {}): Promise<Ended> {
  let state = getDefaultAppState()
  const setAppState = (f: (prev: AppState) => AppState): void => {
    state = f(state)
  }
  const shellCommand = await exec(command, new AbortController().signal, 'bash', { timeout: 60_000, shouldAutoBackground: true })
  const input = { command, description: 'the build', shellCommand, toolUseId: undefined, agentId: undefined, kind }
  let taskId = shellCommand.taskOutput.taskId
  if (way === 'asked for') {
    await spawnShellTask(input, { setAppState } as Parameters<typeof spawnShellTask>[1])
  } else {
    taskId = registerForeground(input, setAppState)
    if (way === 'ctrl+b') backgroundAll(() => state, setAppState)
    else backgroundExistingForegroundTask(taskId, shellCommand, 'the build', setAppState)
  }
  if (stop) await LocalShellTask.kill(taskId, setAppState)
  onStart?.(taskId)
  const task = () => {
    const it = state.tasks[taskId]
    if (!isLocalShellTask(it)) throw new Error('the task is gone')
    return it
  }
  while (task().status === 'running') await new Promise(resolve => setImmediate(resolve))
  // Nothing is to come for a stopped run, so this one is given the time to.
  if (stop) await shellCommand.result.then(() => Bun.sleep(200))
  const notice = getCommandQueue().map(each => String(each.value)).find(value => value.includes(taskId)) ?? ''
  return { status: task().status, code: task().result?.code, notice }
}
