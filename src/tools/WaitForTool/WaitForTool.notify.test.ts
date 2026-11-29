// A wait ends when its thread has what the next tool round would deliver
// (midTurnDrain.ts), and only then.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'

import type { ToolUseContext } from 'src/tools/Tool.js'
import { WaitForTool } from 'src/tools/WaitForTool/WaitForTool.js'
import * as queue from 'src/agent/messageQueueManager.js'
import { enqueue, enqueuePendingNotification, resetCommandQueue } from 'src/agent/messageQueueManager.js'
import { queuePendingMessage } from 'src/agent/tasks/LocalAgentTask/LocalAgentTask.js'
import { getAgentPendingMessageAttachments } from 'src/agent/attachments/pipeline.js'

function makeCtx(agentId?: string): ToolUseContext {
  return {
    abortController: new AbortController(),
    getAppState: () => ({ tasks: {} }),
    setAppState: () => {},
    options: {},
    ...(agentId ? { agentId } : {}),
  } as unknown as ToolUseContext
}

const NOTICE = '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n</task-notification>'

// The shell reads MACRO.VERSION; one an earlier file left is kept whole.
const macroHost = globalThis as { MACRO?: Record<string, unknown> }
let definedMacro = false
beforeAll(() => {
  definedMacro = macroHost.MACRO === undefined
  macroHost.MACRO ??= { VERSION: 'test' }
})
afterAll(() => {
  if (definedMacro) delete macroHost.MACRO
})
afterEach(() => resetCommandQueue())

async function waitWith(enqueueIt: () => void, agentId?: string) {
  setTimeout(enqueueIt, 300)
  const { data } = await WaitForTool.call(
    { command: 'echo waiting', until: 'NEVER_MATCHES', interval_s: 0.2, timeout_s: 2, description: 'd' },
    makeCtx(agentId),
  )
  return data
}

describe('WaitFor returns when its thread has a notice to read', () => {
  test('a background agent finishing ends the main thread wait', async () => {
    const data = await waitWith(() =>
      enqueuePendingNotification({ value: NOTICE, mode: 'task-notification', priority: 'next' }),
    )
    expect(data.reason).toBe('notified')
    expect(data.matched).toBe(false)
    expect(data.output).toContain('waiting')
  }, 10_000)

  test('a notice wakes the pause between polls instead of waiting it out', async () => {
    setTimeout(() => enqueuePendingNotification({ value: NOTICE, mode: 'task-notification', priority: 'next' }), 300)
    const started = Date.now()
    const { data } = await WaitForTool.call(
      { command: 'echo waiting', until: 'NEVER_MATCHES', interval_s: 3, timeout_s: 6, description: 'd' },
      makeCtx(),
    )
    expect(Date.now() - started).toBeLessThan(1500)
    expect(data.reason).toBe('notified')
  }, 10_000)

  test('a notice already queued when the wait starts ends it at once', async () => {
    enqueuePendingNotification({ value: NOTICE, mode: 'task-notification', priority: 'next' })
    const data = await waitWith(() => {})
    expect(data.reason).toBe('notified')
    // Before the first poll, which could block for the wait's whole budget.
    expect(data.polls).toBe(0)
    expect(data.output).toBe('')
  }, 10_000)

  test('a prompt the user typed meanwhile ends the main thread wait', async () => {
    const data = await waitWith(() => enqueue({ value: 'stop waiting', mode: 'prompt' }))
    expect(data.reason).toBe('notified')
  }, 10_000)

  test("a notice addressed to a sub-agent ends that sub-agent's wait", async () => {
    const data = await waitWith(
      () =>
        enqueuePendingNotification({ value: NOTICE, mode: 'task-notification', priority: 'next', agentId: 'agent-x' as never }),
      'agent-x',
    )
    expect(data.reason).toBe('notified')
  }, 10_000)

  test('control: a later-priority notice (drained only at turn end) does not end it', async () => {
    const data = await waitWith(() =>
      enqueuePendingNotification({ value: NOTICE, mode: 'task-notification', priority: 'later' }),
    )
    expect(data.reason).toBe('timeout')
  }, 10_000)

  test('control: a notice addressed to a sub-agent does not end the main thread wait', async () => {
    const data = await waitWith(() =>
      enqueuePendingNotification({ value: NOTICE, mode: 'task-notification', priority: 'next', agentId: 'agent-x' as never }),
    )
    expect(data.reason).toBe('timeout')
  }, 10_000)

  test("control: a prompt typed meanwhile does not end a sub-agent's wait", async () => {
    const data = await waitWith(() => enqueue({ value: 'stop waiting', mode: 'prompt' }), 'agent-x')
    expect(data.reason).toBe('timeout')
  }, 10_000)

  // The trap pipeline.ts records for Claude Code's Sleep: a `!cmd` queued
  // mid-turn passes the drain filter but is never consumed, so waking on it
  // would end every later wait at once until the turn ends.
  test('control: a bash-mode command queued meanwhile does not end it', async () => {
    const data = await waitWith(() => enqueue({ value: 'ls', mode: 'bash' }))
    expect(data.reason).toBe('timeout')
  }, 10_000)

  test('control: a slash command typed meanwhile does not end it', async () => {
    const data = await waitWith(() => enqueue({ value: '/model', mode: 'prompt' }))
    expect(data.reason).toBe('timeout')
  }, 10_000)

  test('every pause unsubscribes from the queue, however it ends', async () => {
    let live = 0
    let pauses = 0
    const subscribe = queue.subscribeToCommandQueue
    const spy = spyOn(queue, 'subscribeToCommandQueue').mockImplementation(listener => {
      live++
      const unsubscribe = subscribe(listener)
      // The first pause runs out its timer; the notice cuts the second short.
      if (++pauses === 2) {
        setTimeout(() => enqueuePendingNotification({ value: NOTICE, mode: 'task-notification', priority: 'next' }), 0)
      }
      return () => {
        live--
        unsubscribe()
      }
    })
    try {
      const { data } = await WaitForTool.call(
        { command: 'echo waiting', until: 'NEVER_MATCHES', interval_s: 0.2, timeout_s: 4, description: 'd' },
        makeCtx(),
      )
      expect(data.reason).toBe('notified')
      expect(pauses).toBe(2)
      expect(live).toBe(0)
    } finally {
      spy.mockRestore()
    }
  }, 10_000)
})

// SendMessage to a running sub-agent, and what the user types in its view,
// wait on its task in AppState, not on the queue; the next tool round hands
// them over all the same (pipeline.ts getAgentPendingMessageAttachments).
describe("a sub-agent's wait and the messages sent to it", () => {
  const AGENT = 'agent-pending-x'

  function subAgentCtx() {
    let state = {
      tasks: { [AGENT]: { type: 'local_agent', id: AGENT, status: 'running', pendingMessages: [] as string[] } },
    } as Record<string, unknown>
    const setAppState = (f: (prev: never) => unknown) => {
      state = f(state as never) as Record<string, unknown>
    }
    const ctx = {
      ...makeCtx(AGENT),
      getAppState: () => state,
      setAppState,
      setAppStateForTasks: setAppState,
    } as unknown as ToolUseContext
    return { ctx, setAppState }
  }

  test('control: the next tool round hands a pending message to the sub-agent', () => {
    const { ctx, setAppState } = subAgentCtx()
    queuePendingMessage(AGENT, 'parent says: stop waiting', setAppState as never)
    expect(getAgentPendingMessageAttachments(ctx).map(a => a.type)).toEqual(['queued_command'])
  })

  test('a message sent to the running sub-agent ends its wait', async () => {
    const { ctx, setAppState } = subAgentCtx()
    setTimeout(() => queuePendingMessage(AGENT, 'parent says: stop waiting', setAppState as never), 300)
    const { data } = await WaitForTool.call(
      { command: 'echo waiting', until: 'NEVER_MATCHES', interval_s: 0.2, timeout_s: 2, description: 'd' },
      ctx,
    )
    expect(data.reason).toBe('notified')
  }, 10_000)
})
