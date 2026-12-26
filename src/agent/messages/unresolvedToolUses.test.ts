import { expect, test } from 'bun:test'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { unresolvedToolUseIDs } from 'src/agent/messages/unresolvedToolUses.js'

test('the calls with no result yet, parallel ones too', () => {
  const calls = createAssistantMessage({ content: ['a', 'b', 'c'].map(id => ({ type: 'tool_use', id, name: 'Bash', input: {} })) as never })
  const answer = createUserMessage({ content: [{ type: 'tool_result', tool_use_id: 'b', content: 'ok' }] })
  expect([...unresolvedToolUseIDs([createUserMessage({ content: 'go' }), calls, answer])]).toEqual(['a', 'c'])
  expect(unresolvedToolUseIDs([]).size).toBe(0)
})
