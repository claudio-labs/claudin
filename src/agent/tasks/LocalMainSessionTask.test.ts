import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { readlink } from 'fs/promises'
import type { SetAppState } from 'src/agent/Task.js'
import { getCommandQueueSnapshot, resetCommandQueue } from 'src/agent/messageQueueManager.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/factories.js'
import type { TurnEvent } from 'src/agent/repl/controllers/turnHandoff.js'
import { drainSdkEvents } from 'src/agent/sdkEventQueue.js'
import { cleanupTaskOutput, getTaskOutputPath } from 'src/agent/tasks/diskOutput.js'
import { killAsyncAgent, markAgentsNotified } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js'
import {
  adoptMainSessionTurn,
  completeMainSessionTask,
  isMainSessionTask,
  type LocalMainSessionTaskState,
  registerMainSessionTask,
} from 'src/agent/tasks/LocalMainSessionTask.js'
import { getIsInteractive, setIsInteractive } from 'src/platform/bootstrap/state.js'
import { getAgentTranscriptPath } from 'src/sessions/sessionStorage.js'
import { asAgentId } from 'src/shared/types/ids.js'
import type { Message } from 'src/shared/types/message.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import { readSidechain, useRunAgentHarness } from 'src/tools/AgentTool/__testutils__/runAgentHarness.js'

/** The slice of AppState these functions read, behind a plain setter. */
function makeStore() {
  let state = { tasks: {} } as unknown as AppState
  const setAppState: SetAppState = f => {
    state = f(state)
  }
  return {
    setAppState,
    getAppState: () => state,
    task: (id: string) => state.tasks[id] as LocalMainSessionTaskState | undefined,
  }
}

const registered: string[] = []
function register(
  store: ReturnType<typeof makeStore>,
  agent?: AgentDefinition,
  abortController?: AbortController,
) {
  const result = registerMainSessionTask('fix the build', store.setAppState, agent, abortController)
  registered.push(result.taskId)
  return result
}

function patch(store: ReturnType<typeof makeStore>, taskId: string, fields: Partial<LocalMainSessionTaskState>) {
  store.setAppState(prev => ({
    ...prev,
    tasks: { ...prev.tasks, [taskId]: { ...prev.tasks[taskId]!, ...fields } as LocalMainSessionTaskState },
  }))
}

async function linkOf(taskId: string): Promise<string> {
  // The link is written fire-and-forget.
  for (let i = 0; i < 100; i++) {
    try {
      return await readlink(getTaskOutputPath(taskId))
    } catch {
      await Bun.sleep(10)
    }
  }
  throw new Error(`no output link for ${taskId}`)
}

afterEach(async () => {
  resetCommandQueue()
  await Bun.sleep(5)
  await Promise.all(registered.splice(0).map(id => cleanupTaskOutput(id)))
})

describe('registerMainSessionTask', () => {
  test('registers a running, backgrounded main-session task under an s-prefixed id', () => {
    const store = makeStore()
    const { taskId, abortSignal } = register(store)
    const task = store.task(taskId)
    expect(taskId).toMatch(/^s[0-9a-z]{8}$/)
    expect(task).toMatchObject({
      id: taskId,
      type: 'local_agent',
      status: 'running',
      agentId: taskId,
      agentType: 'main-session',
      description: 'fix the build',
      prompt: 'fix the build',
      isBackgrounded: true,
      retrieved: false,
      retain: false,
      pendingMessages: [],
    })
    expect(task?.selectedAgent?.agentType).toBe('main-session')
    expect(abortSignal).toBe(task!.abortController!.signal)
    expect(typeof task?.unregisterCleanup).toBe('function')
    task?.unregisterCleanup?.()
  })

  test('takes the abort controller it is handed, so stopping the task aborts that turn', () => {
    const store = makeStore()
    const turn = new AbortController()
    const { taskId, abortSignal } = register(store, undefined, turn)
    expect(store.task(taskId)?.abortController).toBe(turn)
    expect(abortSignal).toBe(turn.signal)
  })

  test('runs as the agent it is given', () => {
    const store = makeStore()
    const agent = { agentType: 'reviewer' } as unknown as AgentDefinition
    const { taskId } = register(store, agent)
    expect(store.task(taskId)?.selectedAgent).toBe(agent)
  })

  test("its output file links to the task's own transcript, not the session's", async () => {
    const store = makeStore()
    const { taskId } = register(store)
    expect(await linkOf(taskId)).toBe(getAgentTranscriptPath(asAgentId(taskId)))
  })
})

describe('completeMainSessionTask', () => {
  test('a backgrounded task ends completed, keeps its last message and queues one notice', () => {
    const store = makeStore()
    const { taskId } = register(store)
    const first = { type: 'user', uuid: 'u1' } as unknown as Message
    const last = { type: 'assistant', uuid: 'a1' } as unknown as Message
    patch(store, taskId, { messages: [first, last], toolUseId: 'toolu_bg' })

    completeMainSessionTask(taskId, true, store.setAppState)

    const task = store.task(taskId)
    expect(task?.status).toBe('completed')
    expect(task?.endTime).toBeNumber()
    expect(task?.messages).toEqual([last])
    expect(task?.notified).toBe(true)
    const queued = getCommandQueueSnapshot()
    expect(queued).toHaveLength(1)
    expect(queued[0]?.mode).toBe('task-notification')
    const text = String(queued[0]?.value)
    for (const part of [
      `<task-id>${taskId}</task-id>`,
      '<tool-use-id>toolu_bg</tool-use-id>',
      `<output-file>${getTaskOutputPath(taskId)}</output-file>`,
      '<status>completed</status>',
      '<summary>Background session "Background session" completed</summary>',
    ]) {
      expect(text).toContain(part)
    }
  })

  test('a failure ends failed and says so', () => {
    const store = makeStore()
    const { taskId } = register(store)
    completeMainSessionTask(taskId, false, store.setAppState)
    expect(store.task(taskId)?.status).toBe('failed')
    expect(store.task(taskId)?.messages).toBeUndefined()
    const text = String(getCommandQueueSnapshot()[0]?.value)
    expect(text).toContain('<status>failed</status>')
    expect(text).toContain('<summary>Background session "Background session" failed</summary>')
    expect(text).not.toContain('<tool-use-id>')
  })

  test('only a running task completes, and it is announced once', () => {
    const store = makeStore()
    const { taskId } = register(store)
    completeMainSessionTask(taskId, true, store.setAppState)
    const after = store.task(taskId)
    completeMainSessionTask(taskId, false, store.setAppState)
    expect(store.task(taskId)).toBe(after)
    expect(getCommandQueueSnapshot()).toHaveLength(1)
  })

  describe('a task in the foreground', () => {
    let interactive: boolean
    beforeAll(() => {
      interactive = getIsInteractive()
      setIsInteractive(false)
    })
    afterAll(() => {
      setIsInteractive(interactive)
    })
    beforeEach(() => {
      drainSdkEvents()
    })

    test('is marked notified with no notice, and SDK consumers get its end', () => {
      const store = makeStore()
      const { taskId } = register(store)
      patch(store, taskId, { isBackgrounded: false, toolUseId: 'toolu_fg' })
      drainSdkEvents()

      completeMainSessionTask(taskId, true, store.setAppState)

      expect(store.task(taskId)?.notified).toBe(true)
      expect(getCommandQueueSnapshot()).toEqual([])
      const events = drainSdkEvents()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        subtype: 'task_notification',
        task_id: taskId,
        tool_use_id: 'toolu_fg',
        status: 'completed',
        summary: 'Background session',
      })
    })
  })
})

describe('isMainSessionTask', () => {
  test('a local agent whose agent type is main-session, and nothing else', () => {
    expect(isMainSessionTask({ type: 'local_agent', agentType: 'main-session' })).toBe(true)
    expect(isMainSessionTask({ type: 'local_agent', agentType: 'Code' })).toBe(false)
    expect(isMainSessionTask({ type: 'local_bash', agentType: 'main-session' })).toBe(false)
    expect(isMainSessionTask({ type: 'local_agent' })).toBe(false)
    expect(isMainSessionTask(null)).toBe(false)
    expect(isMainSessionTask('main-session')).toBe(false)
  })
})

function adopt(store: ReturnType<typeof makeStore>, messages = [createUserMessage({ content: 'run the suite' })]) {
  const controller = new AbortController()
  const sink = adoptMainSessionTurn({
    messages,
    abortController: controller,
    description: 'run the suite',
    setAppState: store.setAppState,
  })
  const taskId = Object.keys(store.getAppState().tasks).at(-1)!
  registered.push(taskId)
  return { sink, controller, taskId, messages }
}

function bash(command: string) {
  return createAssistantMessage({
    content: [{ type: 'tool_use', id: `toolu_${command}`, name: 'Bash', input: { command } }] as never,
  })
}

describe('adoptMainSessionTurn', () => {
  test('the turn becomes a running main-session task on its own controller, nothing aborted', () => {
    const store = makeStore()
    const { controller, taskId } = adopt(store)
    const task = store.task(taskId)
    expect(task).toMatchObject({ status: 'running', agentType: 'main-session', description: 'run the suite' })
    expect(task?.abortController).toBe(controller)
    expect(controller.signal.aborted).toBe(false)
  })

  test('keeps the messages the turn yields after the hand-over, with their progress', () => {
    const store = makeStore()
    const { sink, taskId, messages } = adopt(store)
    const call = bash('sleep 45')
    const reply = createAssistantMessage({ content: 'DONE' })

    sink.push({ type: 'stream_event' } as unknown as TurnEvent)
    sink.push(call)
    sink.push(reply)

    const task = store.task(taskId)
    expect(task?.messages).toEqual([...messages, call, reply])
    expect(task?.progress?.toolUseCount).toBe(1)
    expect(task?.progress?.tokenCount).toBeGreaterThan(0)
    expect(task?.progress?.recentActivities).toEqual([{ toolName: 'Bash', input: { command: 'sleep 45' } }])
  })

  test('the activities are the five latest tool uses', () => {
    const store = makeStore()
    const { sink, taskId } = adopt(store)
    for (const n of [1, 2, 3, 4, 5, 6, 7]) sink.push(bash(`step ${n}`))
    const activities = store.task(taskId)?.progress?.recentActivities
    expect(activities?.map(a => a.input.command)).toEqual(['step 3', 'step 4', 'step 5', 'step 6', 'step 7'])
    expect(store.task(taskId)?.progress?.toolUseCount).toBe(7)
  })

  test('ends completed when the turn ends, failed when its query threw', () => {
    const store = makeStore()
    const ok = adopt(store)
    ok.sink.end()
    expect(store.task(ok.taskId)?.status).toBe('completed')

    const bad = adopt(store)
    bad.sink.end(new Error('stream died'))
    expect(store.task(bad.taskId)?.status).toBe('failed')
    const notices = getCommandQueueSnapshot().map(cmd => String(cmd.value))
    expect(notices).toHaveLength(2)
    expect(notices[0]).toContain('<status>completed</status>')
    expect(notices[1]).toContain('<status>failed</status>')
  })

  describe('stopped', () => {
    let interactive: boolean
    beforeAll(() => {
      interactive = getIsInteractive()
      setIsInteractive(false)
    })
    afterAll(() => {
      setIsInteractive(interactive)
    })
    beforeEach(() => {
      drainSdkEvents()
    })

    test('stopping the task aborts the turn; what it yields after is dropped and it is not completed', () => {
      const store = makeStore()
      const { sink, controller, taskId } = adopt(store)
      drainSdkEvents()

      killAsyncAgent(taskId, store.setAppState)
      expect(controller.signal.aborted).toBe(true)
      sink.push(createAssistantMessage({ content: 'late' }))
      sink.push(createAssistantMessage({ content: 'later' }))
      sink.end()

      const task = store.task(taskId)
      expect(task?.status).toBe('killed')
      expect(task?.messages).toBeUndefined()
      expect(task?.notified).toBe(true)
      expect(getCommandQueueSnapshot()).toEqual([])
      const events = drainSdkEvents()
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({ task_id: taskId, status: 'stopped', summary: 'run the suite' })
    })

    test('stopped with nothing yielded after, its end announces the stop, not a completion', () => {
      const store = makeStore()
      const { sink, taskId } = adopt(store)
      killAsyncAgent(taskId, store.setAppState)
      drainSdkEvents()
      sink.end()
      expect(getCommandQueueSnapshot()).toEqual([])
      expect(drainSdkEvents()).toMatchObject([{ task_id: taskId, status: 'stopped' }])
      sink.end()
      expect(drainSdkEvents()).toEqual([])
    })

    test('a stop that already announced itself is not announced again', () => {
      const store = makeStore()
      const { sink, taskId } = adopt(store)
      markAgentsNotified(taskId, store.setAppState)
      killAsyncAgent(taskId, store.setAppState)
      drainSdkEvents()
      sink.end()
      expect(drainSdkEvents()).toEqual([])
      expect(getCommandQueueSnapshot()).toEqual([])
    })
  })
})

describe("adoptMainSessionTurn — the task's transcript", () => {
  useRunAgentHarness()

  test('holds the conversation so far, then what the turn yields, chained', async () => {
    const store = makeStore()
    const { sink, taskId, messages } = adopt(store)
    const reply = createAssistantMessage({ content: 'DONE' })
    sink.push(reply)
    let entries: Awaited<ReturnType<typeof readSidechain>> = []
    for (let i = 0; i < 100 && entries.length < 2; i++) {
      await Bun.sleep(10)
      entries = await readSidechain(asAgentId(taskId)).catch(() => [])
    }
    // Both writes are fire-and-forget, so the file order is not theirs; the
    // chain is.
    expect(entries.map(entry => entry.uuid).sort()).toEqual([messages[0]!.uuid, reply.uuid].sort())
    expect(entries.find(entry => entry.uuid === reply.uuid)?.parentUuid).toBe(messages[0]!.uuid)
    expect(entries.every(entry => entry.isSidechain && entry.agentId === taskId)).toBe(true)
  })
})
