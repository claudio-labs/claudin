import { afterEach, describe, expect, test } from 'bun:test'
import { enqueue, enqueuePendingNotification, resetCommandQueue } from 'src/agent/messageQueueManager.js'
import {
  drainsMidTurn,
  hasMidTurnNotice,
  isInlineNotificationMode,
  type DrainThread,
} from 'src/agent/query/midTurnDrain.js'
import type { AgentId } from 'src/shared/types/ids.js'
import type { QueuedCommand } from 'src/shared/types/textInputTypes.js'

const AGENT = 'agent-x' as AgentId
const MAIN: DrainThread = { isMainThread: true, agentId: undefined }
const SUB: DrainThread = { isMainThread: false, agentId: AGENT }

function cmd(over: Partial<QueuedCommand>): QueuedCommand {
  return { value: 'v', mode: 'prompt', ...over } as QueuedCommand
}

afterEach(() => resetCommandQueue())

describe('drainsMidTurn', () => {
  test('main takes what no agent is addressed by, of any mode', () => {
    expect(drainsMidTurn(cmd({ mode: 'prompt' }), MAIN)).toBe(true)
    expect(drainsMidTurn(cmd({ mode: 'task-notification' }), MAIN)).toBe(true)
    expect(drainsMidTurn(cmd({ mode: 'bash' }), MAIN)).toBe(true)
    expect(drainsMidTurn(cmd({ mode: 'task-notification', agentId: AGENT }), MAIN)).toBe(false)
  })

  test('a slash command is never drained', () => {
    expect(drainsMidTurn(cmd({ value: '/model' }), MAIN)).toBe(false)
    expect(drainsMidTurn(cmd({ value: '  /model', mode: 'task-notification', agentId: AGENT }), SUB)).toBe(false)
  })

  test('skipSlashCommands text is the model’s, so it drains', () => {
    expect(drainsMidTurn(cmd({ value: '/model', skipSlashCommands: true }), MAIN)).toBe(true)
  })

  test('a sub-agent takes only task notices addressed to it', () => {
    expect(drainsMidTurn(cmd({ mode: 'task-notification', agentId: AGENT }), SUB)).toBe(true)
    expect(drainsMidTurn(cmd({ mode: 'task-notification', agentId: 'agent-y' as AgentId }), SUB)).toBe(false)
    expect(drainsMidTurn(cmd({ mode: 'task-notification' }), SUB)).toBe(false)
    expect(drainsMidTurn(cmd({ mode: 'prompt', agentId: AGENT }), SUB)).toBe(false)
  })
})

describe('isInlineNotificationMode', () => {
  test('prompts and task notices become attachments; the rest stays queued', () => {
    expect(isInlineNotificationMode('prompt')).toBe(true)
    expect(isInlineNotificationMode('task-notification')).toBe(true)
    expect(isInlineNotificationMode('bash')).toBe(false)
    expect(isInlineNotificationMode('orphaned-permission')).toBe(false)
  })
})

describe('hasMidTurnNotice', () => {
  test('empty queue: nothing to deliver', () => {
    expect(hasMidTurnNotice(MAIN)).toBe(false)
  })

  test('a next-priority notice for the thread is something to deliver', () => {
    enqueuePendingNotification({ value: 'n', mode: 'task-notification', priority: 'next' })
    expect(hasMidTurnNotice(MAIN)).toBe(true)
    expect(hasMidTurnNotice(SUB)).toBe(false)
  })

  test('a later-priority notice waits for the turn to end', () => {
    enqueuePendingNotification({ value: 'n', mode: 'task-notification' })
    expect(hasMidTurnNotice(MAIN)).toBe(false)
  })

  test('a queued bash-mode command is drained but never consumed, so it is not a notice', () => {
    enqueue({ value: 'ls', mode: 'bash' })
    expect(hasMidTurnNotice(MAIN)).toBe(false)
  })

  test('a typed prompt is a notice for main only', () => {
    enqueue({ value: 'hi', mode: 'prompt' })
    expect(hasMidTurnNotice(MAIN)).toBe(true)
    expect(hasMidTurnNotice(SUB)).toBe(false)
  })

  test('a notice addressed to the sub-agent is its notice', () => {
    enqueuePendingNotification({ value: 'n', mode: 'task-notification', priority: 'next', agentId: AGENT })
    expect(hasMidTurnNotice(SUB)).toBe(true)
    expect(hasMidTurnNotice(MAIN)).toBe(false)
  })
})
