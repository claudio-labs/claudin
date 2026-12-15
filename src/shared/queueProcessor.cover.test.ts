// Pins processQueueIfReady and hasQueuedCommands ahead of their move to
// agent/ (plan: arch slice ownership, A4): the REPL's between-turn drain.
// Slash commands and bash-mode commands go to executeInput one at a time;
// everything else is batched by the mode of the highest-priority main-thread
// item; commands addressed to a sub-agent are never touched.
//
// The queue is the process-global one in agent/messageQueueManager.ts, reset
// with its own resetCommandQueue() before and after every test. The
// `commands.length === 0` return after dequeueAllMatching is unreachable: the
// peeked item always matches its own mode, so the drain finds at least it.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  enqueue,
  enqueuePendingNotification,
  getCommandQueue,
  resetCommandQueue,
} from 'src/agent/messageQueueManager.js'
import { hasQueuedCommands, processQueueIfReady } from 'src/shared/queueProcessor.js'
import { asAgentId } from 'src/shared/types/ids.js'
import type { QueuedCommand } from 'src/shared/types/textInputTypes.js'

beforeEach(() => {
  resetCommandQueue()
})

afterEach(() => {
  resetCommandQueue()
})

function recorder() {
  const batches: QueuedCommand[][] = []
  const executeInput = async (commands: QueuedCommand[]) => {
    batches.push(commands)
  }
  return { batches, executeInput }
}

const values = (cmds: readonly QueuedCommand[]) => cmds.map(c => c.value)
const SUB = asAgentId('a0123456789abcdef')

describe('hasQueuedCommands', () => {
  test('mirrors the queue, sub-agent items included', () => {
    expect(hasQueuedCommands()).toBe(false)
    enqueue({ value: 'x', mode: 'prompt', agentId: SUB })
    expect(hasQueuedCommands()).toBe(true)
    resetCommandQueue()
    expect(hasQueuedCommands()).toBe(false)
  })
})

describe('processQueueIfReady', () => {
  test('an empty queue: nothing processed, executeInput not called', () => {
    const r = recorder()
    expect(processQueueIfReady(r)).toEqual({ processed: false })
    expect(r.batches).toEqual([])
  })

  test('only sub-agent commands: nothing processed, the queue is untouched', () => {
    const r = recorder()
    enqueue({ value: 'for the sub-agent', mode: 'prompt', agentId: SUB })
    enqueuePendingNotification({ value: '<task-notification/>', mode: 'task-notification', agentId: SUB })
    expect(processQueueIfReady(r)).toEqual({ processed: false })
    expect(r.batches).toEqual([])
    expect(getCommandQueue()).toHaveLength(2)
  })

  test('a slash command goes alone, even with prompts queued behind it', () => {
    const r = recorder()
    enqueue({ value: '/help', mode: 'prompt' })
    enqueue({ value: 'hello', mode: 'prompt' })
    expect(processQueueIfReady(r)).toEqual({ processed: true })
    expect(r.batches.map(values)).toEqual([['/help']])
    expect(values(getCommandQueue())).toEqual(['hello'])
  })

  test('leading whitespace before the slash still counts as a slash command', () => {
    const r = recorder()
    enqueue({ value: '   /compact', mode: 'prompt' })
    enqueue({ value: 'next', mode: 'prompt' })
    processQueueIfReady(r)
    expect(r.batches.map(values)).toEqual([['   /compact']])
  })

  test('a content-block command is a slash command when its first text block is', () => {
    const r = recorder()
    const blocks: QueuedCommand['value'] = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
      { type: 'text', text: ' /review' },
      { type: 'text', text: 'not looked at' },
    ]
    enqueue({ value: blocks, mode: 'prompt' })
    enqueue({ value: 'after', mode: 'prompt' })
    processQueueIfReady(r)
    expect(r.batches).toHaveLength(1)
    expect(r.batches[0]![0]!.value).toBe(blocks)
    expect(values(getCommandQueue())).toEqual(['after'])
  })

  test('content blocks whose first text block is not a slash, or with no text at all, batch as prompts', () => {
    const r = recorder()
    const plain: QueuedCommand['value'] = [
      { type: 'text', text: 'plain' },
      { type: 'text', text: '/later block is ignored' },
    ]
    const imageOnly: QueuedCommand['value'] = [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } },
    ]
    enqueue({ value: plain, mode: 'prompt' })
    enqueue({ value: imageOnly, mode: 'prompt' })
    expect(processQueueIfReady(r)).toEqual({ processed: true })
    expect(r.batches).toHaveLength(1)
    expect(r.batches[0]!.map(c => c.value)).toEqual([plain, imageOnly])
    expect(getCommandQueue()).toEqual([])
  })

  test('bash-mode commands go one at a time', () => {
    const r = recorder()
    enqueue({ value: 'ls', mode: 'bash' })
    enqueue({ value: 'pwd', mode: 'bash' })
    processQueueIfReady(r)
    expect(r.batches.map(values)).toEqual([['ls']])
    processQueueIfReady(r)
    expect(r.batches.map(values)).toEqual([['ls'], ['pwd']])
    expect(processQueueIfReady(r)).toEqual({ processed: false })
  })

  test('prompts batch together; other modes, slash commands and sub-agent items stay', () => {
    const r = recorder()
    enqueue({ value: 'one', mode: 'prompt' })
    enqueue({ value: 'sub', mode: 'prompt', agentId: SUB })
    enqueue({ value: '/slash', mode: 'prompt' })
    enqueue({ value: 'two', mode: 'prompt' })
    enqueue({ value: 'ls', mode: 'bash' })
    enqueue({ value: 'three', mode: 'prompt', priority: 'later' })
    enqueuePendingNotification({ value: 'note', mode: 'task-notification' })
    expect(processQueueIfReady(r)).toEqual({ processed: true })
    expect(r.batches.map(values)).toEqual([['one', 'two', 'three']])
    expect(values(getCommandQueue())).toEqual(['sub', '/slash', 'ls', 'note'])
  })

  test('the batch mode comes from the highest-priority main-thread item', () => {
    const r = recorder()
    enqueue({ value: 'prompt first in line', mode: 'prompt' })
    enqueuePendingNotification({ value: 'urgent note', mode: 'task-notification', priority: 'now' })
    enqueuePendingNotification({ value: 'later note', mode: 'task-notification' })
    enqueue({ value: 'sub now', mode: 'prompt', priority: 'now', agentId: SUB })
    processQueueIfReady(r)
    expect(r.batches.map(values)).toEqual([['urgent note', 'later note']])
    expect(values(getCommandQueue())).toEqual(['prompt first in line', 'sub now'])
  })

  test('a slash command behind a higher-priority prompt waits its turn', () => {
    const r = recorder()
    enqueue({ value: '/model', mode: 'prompt', priority: 'later' })
    enqueue({ value: 'now please', mode: 'prompt', priority: 'now' })
    processQueueIfReady(r)
    expect(r.batches.map(values)).toEqual([['now please']])
    processQueueIfReady(r)
    expect(r.batches.map(values)).toEqual([['now please'], ['/model']])
  })

  test('executeInput is not awaited: the result is synchronous', () => {
    let resolveRun: () => void = () => {}
    const pending = new Promise<void>(res => {
      resolveRun = res
    })
    const calls: QueuedCommand[][] = []
    enqueue({ value: 'x', mode: 'prompt' })
    const result = processQueueIfReady({
      executeInput: commands => {
        calls.push(commands)
        return pending
      },
    })
    expect(result).toEqual({ processed: true })
    expect(calls).toHaveLength(1)
    resolveRun()
  })
})
