import { describe, expect, test } from 'bun:test'
import { appendMessage } from 'src/agent/messages/appendMessage.js'
import { appendCappedMessage, TEAMMATE_MESSAGES_UI_CAP } from 'src/agent/tasks/InProcessTeammateTask/types.js'
import type { Message } from 'src/shared/types/message.js'

const say = (uuid: string) => ({ type: 'user', uuid, message: { content: uuid } }) as unknown as Message
const tick = (id: string, type: string, seconds: number) =>
  ({ type: 'progress', uuid: `${id}-${seconds}`, toolUseID: `t-${seconds}`, parentToolUseID: id, data: { type, elapsedTimeSeconds: seconds } }) as unknown as Message
const all = (messages: Message[], add: (prev: Message[], message: Message) => Message[] = appendMessage) =>
  messages.reduce(add, [] as Message[]).map(message => message.uuid as string)

describe('appendMessage', () => {
  test('parallel calls keep one tick each, however they take turns', () => {
    const ticks = [1, 2, 3].flatMap(seconds => [tick('w1', 'wait_progress', seconds), tick('w2', 'wait_progress', seconds), tick('b1', 'bash_progress', seconds)])
    expect(all(ticks)).toEqual(['w1-3', 'w2-3', 'b1-3'])
  })

  test('a tick does not reach past what came after the last one', () => {
    expect(all([tick('w1', 'wait_progress', 1), say('prompt'), tick('w1', 'wait_progress', 2)])).toEqual(['w1-1', 'prompt', 'w1-2'])
  })

  test('progress that is no tick is kept whole', () => {
    expect(all([tick('a1', 'agent_progress', 1), tick('a1', 'agent_progress', 2)])).toHaveLength(2)
  })

  test('never changes the array it was given', () => {
    const before = [tick('w1', 'wait_progress', 1)]
    const after = appendMessage(before, tick('w1', 'wait_progress', 2))
    expect(before.map(m => m.uuid as string)).toEqual(['w1-1'])
    expect(after).not.toBe(before)
  })
})

test('a teammate’s long wait does not push its messages out of the capped list', () => {
  const ticks = Array.from({ length: TEAMMATE_MESSAGES_UI_CAP * 2 }, (_, i) => tick('w1', 'wait_progress', i))
  expect(all([say('first'), ...ticks], appendCappedMessage)).toEqual(['first', `w1-${ticks.length - 1}`])
  const many = Array.from({ length: TEAMMATE_MESSAGES_UI_CAP + 5 }, (_, i) => say(`m${i}`))
  expect(all(many, appendCappedMessage)).toHaveLength(TEAMMATE_MESSAGES_UI_CAP)
  expect(all(many, appendCappedMessage)[0]).toBe('m5')
})
