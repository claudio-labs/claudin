import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  createTask,
  getTaskListId,
  isTodoV2Enabled,
  resetTaskList,
} from 'src/agent/tasks/tasks.js'
import { TaskListTool } from 'src/tools/TaskListTool/TaskListTool.js'

let configDir: string
const savedConfigDir = process.env.CLAUDIN_CONFIG_DIR

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'tasklist-'))
  process.env.CLAUDIN_CONFIG_DIR = configDir
  process.env.CLAUDIN_TASK_LIST_ID = 'tasklist-test'
  process.env.CLAUDIN_ENABLE_TASKS = '1'
})

afterAll(() => {
  rmSync(configDir, { recursive: true, force: true })
  if (savedConfigDir === undefined) delete process.env.CLAUDIN_CONFIG_DIR
  else process.env.CLAUDIN_CONFIG_DIR = savedConfigDir
  delete process.env.CLAUDIN_TASK_LIST_ID
  delete process.env.CLAUDIN_ENABLE_TASKS
})

afterEach(async () => {
  await resetTaskList(getTaskListId())
})

describe('TaskListTool', () => {
  test('isEnabled() reflects isTodoV2Enabled()', () => {
    expect(TaskListTool.isEnabled?.()).toBe(isTodoV2Enabled())
  })

  test('isReadOnly() and isConcurrencySafe() are true', () => {
    expect(TaskListTool.isReadOnly?.()).toBe(true)
    expect(TaskListTool.isConcurrencySafe?.()).toBe(true)
  })

  test('input schema accepts only empty object', () => {
    expect(TaskListTool.inputSchema.safeParse({}).success).toBe(true)
    expect(TaskListTool.inputSchema.safeParse({ x: 1 }).success).toBe(false)
  })

  test('call() returns empty list when no tasks exist', async () => {
    const { data } = await TaskListTool.call()
    expect(data.tasks).toEqual([])
  })

  test('call() returns stored tasks and hides _internal entries', async () => {
    const lid = getTaskListId()
    const visible = await createTask(lid, {
      subject: 'visible',
      description: 'd',
      status: 'pending',
      owner: 'alice',
      blocks: [],
      blockedBy: [],
    })
    await createTask(lid, {
      subject: 'internal',
      description: 'd',
      status: 'pending',
      owner: undefined,
      blocks: [],
      blockedBy: [],
      metadata: { _internal: true },
    })

    const { data } = await TaskListTool.call()
    expect(data.tasks).toHaveLength(1)
    expect(data.tasks[0]?.id).toBe(visible)
    expect(data.tasks[0]?.owner).toBe('alice')
  })

  test('call() filters resolved blockers out of blockedBy', async () => {
    const lid = getTaskListId()
    const blocker = await createTask(lid, {
      subject: 'blocker',
      description: 'd',
      status: 'completed',
      owner: undefined,
      blocks: [],
      blockedBy: [],
    })
    const dependent = await createTask(lid, {
      subject: 'dependent',
      description: 'd',
      status: 'pending',
      owner: undefined,
      blocks: [],
      blockedBy: [blocker],
    })

    const { data } = await TaskListTool.call()
    const dep = data.tasks.find(t => t.id === dependent)
    expect(dep?.blockedBy).toEqual([])
  })

  test('call() lists tasks in id order, 10 after 9', async () => {
    const lid = getTaskListId()
    // Ids keep climbing across the earlier tests' resets (the high water
    // mark), so compare against the ids this test was handed, in creation order.
    const created: string[] = []
    for (let i = 1; i <= 12; i++) {
      created.push(
        await createTask(lid, {
          subject: `step ${i}`,
          description: 'd',
          status: 'pending',
          owner: undefined,
          blocks: [],
          blockedBy: [],
        }),
      )
    }
    expect(created.some(id => id.length > 1)).toBe(true)
    const { data } = await TaskListTool.call()
    expect(data.tasks.map(t => t.id)).toEqual(created)
  })

  test('mapToolResultToToolResultBlockParam handles empty and populated cases', () => {
    const map = TaskListTool.mapToolResultToToolResultBlockParam
    expect(map).toBeDefined()
    expect(map?.({ tasks: [] }, 'u')?.content).toBe('No tasks found')

    const block = map?.(
      {
        tasks: [
          {
            id: '1',
            subject: 'a',
            status: 'pending',
            owner: 'alice',
            blockedBy: ['2'],
          },
        ],
      },
      'u',
    )
    expect(block?.content).toBe('#1 [pending] a (alice) [blocked by #2]')
  })
})
