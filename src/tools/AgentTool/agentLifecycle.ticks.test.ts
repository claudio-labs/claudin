import { expect, test } from 'bun:test'
import { createAssistantMessage, createProgressMessage } from 'src/agent/messages/messages.js'
import type { Message } from 'src/shared/types/message.js'
import type { AppState } from 'src/terminal/state/AppState.js'
import { runAsyncAgentLifecycle } from 'src/tools/AgentTool/agentToolUtils.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

// What an agent's view shows while the agent runs is kept on its task, one
// message at a time as they come.
test('a wait in a background agent keeps one tick on its task, not one a second', async () => {
  const wait = createAssistantMessage({ content: [{ type: 'tool_use', id: 'w1', name: 'WaitFor', input: {} }] as never })
  const tick = (seconds: number): Message =>
    createProgressMessage({ toolUseID: `t-${seconds}`, parentToolUseID: 'w1', data: { type: 'wait_progress', elapsedTimeSeconds: seconds } }) as Message

  // `notified`, so that its end queues no notice for whatever runs next.
  const task = { id: 'a1', type: 'local_agent', status: 'running', retain: true, notified: true, messages: [] as Message[], pendingMessages: [] }
  let state = { tasks: { a1: task } } as unknown as AppState
  const messages = () => (state.tasks.a1 as unknown as typeof task).messages
  let whileItRan: Message[] = []

  await runAsyncAgentLifecycle({
    taskId: 'a1',
    abortController: new AbortController(),
    async *makeStream() {
      yield wait
      for (let seconds = 1; seconds <= 30; seconds++) yield tick(seconds)
      whileItRan = messages()
      yield createAssistantMessage({ content: 'done' })
    },
    metadata: { prompt: 'p', resolvedAgentModel: 'm', isBuiltInAgent: true, startTime: Date.now(), agentType: 'Code', isAsync: true } as never,
    description: 'the audit',
    toolUseContext: { options: { tools: [] } } as unknown as ToolUseContext,
    rootSetAppState: update => {
      state = update(state)
    },
    agentIdForCleanup: 'a1',
    enableSummarization: false,
    getWorktreeResult: async () => ({}),
  })

  expect(whileItRan).toHaveLength(2)
  expect(whileItRan[0]).toBe(wait)
  expect(whileItRan[1]).toMatchObject({ type: 'progress', data: { elapsedTimeSeconds: 30 } })
})
