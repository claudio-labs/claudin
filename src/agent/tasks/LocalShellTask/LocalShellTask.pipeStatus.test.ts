// A run that ends in the background is judged by what failed in it, not by the
// last command of its pipe: the model wrote `make 2>&1 | tail -30`, it went
// past its timeout, and a red build would read "completed (exit code 0)".
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getCommandQueue, resetCommandQueue } from 'src/agent/messageQueueManager.js'
import { isLocalShellTask } from 'src/agent/tasks/LocalShellTask/guards.js'
import {
  backgroundAll,
  backgroundExistingForegroundTask,
  registerForeground,
  spawnShellTask,
} from 'src/agent/tasks/LocalShellTask/LocalShellTask.js'
import { exec } from 'src/platform/shell/Shell.js'
import type { ShellCommand } from 'src/shared/proc/ShellCommand.js'
import { type AppState, getDefaultAppState } from 'src/terminal/state/AppStateStore.js'

const T = 20_000

type Way = 'asked for' | 'past its timeout' | 'ctrl+b'

/** Runs `command` in the background, one of the three ways there, to its end. */
async function ended(command: string, way: Way): Promise<{ status: string; code: number | undefined; said: string }> {
  let state = getDefaultAppState()
  const setAppState = (f: (prev: AppState) => AppState): void => {
    state = f(state)
  }
  const shellCommand: ShellCommand = await exec(command, new AbortController().signal, 'bash', { timeout: 60_000, shouldAutoBackground: true })
  const input = { command, description: 'the build', shellCommand, toolUseId: undefined, agentId: undefined }
  let taskId = shellCommand.taskOutput.taskId
  if (way === 'asked for') {
    await spawnShellTask(input, { setAppState } as Parameters<typeof spawnShellTask>[1])
  } else {
    taskId = registerForeground(input, setAppState)
    if (way === 'ctrl+b') backgroundAll(() => state, setAppState)
    else backgroundExistingForegroundTask(taskId, shellCommand, 'the build', setAppState)
  }
  await shellCommand.result
  const note = (): string => getCommandQueue().map(each => String(each.value)).find(value => value.includes(taskId)) ?? ''
  for (let i = 0; i < 100 && note() === ''; i++) await Bun.sleep(20)
  const task = state.tasks[taskId]
  if (!isLocalShellTask(task)) throw new Error('the task is gone')
  return { status: task.status, code: task.result?.code, said: /<summary>(.*)<\/summary>/.exec(note())?.[1] ?? note() }
}

describe('a background run behind a pipe', () => {
  afterEach(() => resetCommandQueue())

  test.each<Way>(['asked for', 'past its timeout', 'ctrl+b'])('a failure is one: %s', async way => {
    expect(await ended("sh -c 'sleep 0.3; echo red; exit 2' 2>&1 | tail -30", way)).toEqual({
      status: 'failed',
      code: 2,
      said: 'Background command "the build" failed with exit code 2',
    })
  }, T)

  // What the same command is not told of in the foreground.
  test.each([
    ['a search that matched nothing', "printf 'a\\n' | grep zz | wc -l"],
    ['a find that could not read a directory', 'find . -name x 2>/dev/null | head -5'],
    ['an ls of a name that is not there', 'ls a.txt nope.txt 2>/dev/null | cat'],
  ])('control: %s is none', async (_what, command) => {
    const dir = mkdtempSync(join(tmpdir(), 'background-'))
    try {
      writeFileSync(join(dir, 'a.txt'), '')
      mkdirSync(join(dir, 'closed'), { mode: 0o000 })
      expect(await ended(`cd ${dir} && sleep 0.3 && ${command}`, 'past its timeout')).toMatchObject({ status: 'completed', code: 0 })
    } finally {
      chmodSync(join(dir, 'closed'), 0o755)
      rmSync(dir, { recursive: true, force: true })
    }
  }, T)
})
