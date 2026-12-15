// Cover for useTeammateShutdownNotification.ts (the hook is
// useTeammateLifecycleNotification), written ahead of the remote-mode deletion,
// which removes the `if (getIsRemoteMode()) return` at the top of its effect:
// nothing ever sets remote mode. Nothing here sets, mocks or asserts on remote
// mode, so every test passes unchanged once that line is gone.
//
// The suite pins what the footer says as in-process teammates come and go, read
// off the real notification queue in AppState: a running teammate says
// "1 agent spawned" and a completed one "1 agent shut down", both low priority
// for five seconds; teammates arriving together or one after another fold into
// one notice that counts them ("3 agents spawned"); each teammate is announced
// once per state, however often the task map changes; and any other task type,
// or a teammate in any other status, says nothing.
import { afterEach, describe, expect, test } from 'bun:test'

import {
  drain,
  mountNotificationHook,
  type MountedNotificationHook,
} from 'src/platform/notifications/__testutils__/notificationHookHarness.js'
import { useTeammateLifecycleNotification } from 'src/platform/notifications/useTeammateShutdownNotification.js'
import type { AppState } from 'src/terminal/state/AppState.js'

type Tasks = AppState['tasks']
type Status = 'pending' | 'running' | 'completed' | 'failed' | 'killed'

let ui: MountedNotificationHook<null, void> | null = null

afterEach(async () => {
  await ui?.cleanup()
  ui = null
})

function teammate(id: string, status: Status): Tasks[string] {
  return { id, type: 'in_process_teammate', status } as unknown as Tasks[string]
}

function tasksOf(...entries: Tasks[string][]): Tasks {
  return Object.fromEntries(entries.map(task => [task.id, task]))
}

async function mount(tasks: Tasks = {}): Promise<MountedNotificationHook<null, void>> {
  ui = await mountNotificationHook(() => useTeammateLifecycleNotification(), null, { state: { tasks } })
  return ui
}

/** Replace the task map with a fresh object, as every task update does. */
function setTasks(view: MountedNotificationHook<null, void>, tasks: Tasks): Promise<void> {
  return view.setAppState(prev => ({ ...prev, tasks }))
}

describe('useTeammateLifecycleNotification — spawns', () => {
  test('a running teammate says "1 agent spawned", low priority, for five seconds', async () => {
    const view = await mount()
    await setTasks(view, tasksOf(teammate('t1', 'running')))
    expect(view.shown()).toHaveLength(1)
    expect(view.current()).toMatchObject({
      key: 'teammate-spawn',
      text: '1 agent spawned',
      priority: 'low',
      timeoutMs: 5000,
    })
  })

  test('a teammate is announced once, however often the task map changes', async () => {
    const view = await mount()
    await setTasks(view, tasksOf(teammate('t1', 'running')))
    await setTasks(view, tasksOf(teammate('t1', 'running')))
    await setTasks(view, tasksOf(teammate('t1', 'running')))
    expect(view.texts()).toEqual(['1 agent spawned'])
  })

  test('teammates already running at mount are announced together', async () => {
    const view = await mount(tasksOf(teammate('t1', 'running'), teammate('t2', 'running')))
    expect(view.texts()).toEqual(['2 agents spawned'])
    expect(view.current()).toMatchObject({ key: 'teammate-spawn', priority: 'low', timeoutMs: 5000 })
  })

  test('a teammate arriving later folds into the count on screen', async () => {
    const view = await mount()
    await setTasks(view, tasksOf(teammate('t1', 'running'), teammate('t2', 'running')))
    await setTasks(view, tasksOf(teammate('t1', 'running'), teammate('t2', 'running'), teammate('t3', 'running')))
    expect(view.texts()).toEqual(['3 agents spawned'])
  })
})

describe('useTeammateLifecycleNotification — shutdowns', () => {
  test('a teammate that finishes says "1 agent shut down" after its spawn, which is not repeated', async () => {
    const view = await mount()
    await setTasks(view, tasksOf(teammate('t1', 'running')))
    await setTasks(view, tasksOf(teammate('t1', 'completed')))
    expect(view.texts()).toEqual(['1 agent spawned', '1 agent shut down'])
    expect(view.shown()[1]).toMatchObject({ key: 'teammate-shutdown', priority: 'low', timeoutMs: 5000 })
  })

  test('teammates finishing one after another fold into one count', async () => {
    const view = await mount(tasksOf(teammate('t1', 'completed')))
    expect(view.texts()).toEqual(['1 agent shut down'])
    await setTasks(view, tasksOf(teammate('t1', 'completed'), teammate('t2', 'completed')))
    await setTasks(view, tasksOf(teammate('t1', 'completed'), teammate('t2', 'completed')))
    expect(view.texts()).toEqual(['2 agents shut down'])
    await setTasks(view, tasksOf(teammate('t1', 'completed'), teammate('t2', 'completed'), teammate('t3', 'completed')))
    expect(view.texts()).toEqual(['3 agents shut down'])
  })

  test('a teammate first seen completed says only that it shut down', async () => {
    const view = await mount()
    await setTasks(view, tasksOf(teammate('t1', 'completed')))
    expect(view.texts()).toEqual(['1 agent shut down'])
  })
})

describe('useTeammateLifecycleNotification — what it ignores', () => {
  test('other task types, and teammates pending, failed or killed, say nothing', async () => {
    const view = await mount()
    await setTasks(
      view,
      tasksOf(
        { id: 'b1', type: 'local_bash', status: 'running' } as unknown as Tasks[string],
        { id: 'a1', type: 'local_agent', status: 'completed' } as unknown as Tasks[string],
        teammate('t1', 'pending'),
        teammate('t2', 'failed'),
        teammate('t3', 'killed'),
      ),
    )
    await drain()
    expect(view.shown()).toEqual([])
  })
})
