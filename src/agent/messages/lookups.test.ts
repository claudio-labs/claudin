/**
 * Characterization tests for lookups bucket of src/agent/messages/messages.ts.
 * See normalize.test.ts header for context (ROADMAP 11a).
 */
import { afterAll, describe, expect, test } from 'bun:test'
import {
  buildMessageLookups,
  createAssistantMessage,
  createUserMessage,
  getLiveToolUseIDs,
  getToolResultIDs,
  getToolUseIDs,
  hasUnresolvedHooksFromLookup,
  normalizeMessages,
} from 'src/agent/messages/messages.js'
import { resetGlobalConfigForTests } from 'src/platform/config/config.js'

afterAll(() => {
  resetGlobalConfigForTests()
})

function toolUseBlock(id: string, name = 'Bash') {
  return { type: 'tool_use' as const, id, name, input: {} }
}
function toolResultBlock(toolUseId: string, content = 'ok', isError = false) {
  return {
    type: 'tool_result' as const,
    tool_use_id: toolUseId,
    content,
    ...(isError && { is_error: true }),
  }
}

function buildFixture() {
  const assistant = createAssistantMessage({
    content: [
      { type: 'text', text: 'using two tools' } as any,
      toolUseBlock('toolu_1') as any,
      toolUseBlock('toolu_2') as any,
    ],
  })

  const result1 = createUserMessage({ content: [toolResultBlock('toolu_1', 'ok1')] })
  const result2 = createUserMessage({
    content: [toolResultBlock('toolu_2', 'fail', true)],
  })

  const messages = [createUserMessage({ content: 'go' }), assistant, result1, result2]
  return { messages, assistant }
}

describe('buildMessageLookups', () => {
  test('builds tool_result map, errored set', () => {
    const { messages } = buildFixture()
    const normalized = normalizeMessages(messages)
    const lookups = buildMessageLookups(normalized, messages)

    // Tool results indexed.
    expect(lookups.toolResultByToolUseID.has('toolu_1')).toBe(true)
    expect(lookups.toolResultByToolUseID.has('toolu_2')).toBe(true)

    // Resolved + errored.
    expect(lookups.resolvedToolUseIDs.has('toolu_1')).toBe(true)
    expect(lookups.resolvedToolUseIDs.has('toolu_2')).toBe(true)
    expect(lookups.erroredToolUseIDs.has('toolu_1')).toBe(false)
    expect(lookups.erroredToolUseIDs.has('toolu_2')).toBe(true)

    // toolUseByToolUseID populated.
    expect(lookups.toolUseByToolUseID.get('toolu_1')?.id).toBe('toolu_1')

    // Counts.
    expect(lookups.normalizedMessageCount).toBe(normalized.length)
  })
})

test('a command whose exit code a pipe hid is marked as the failure it is', () => {
  const ran = (id: string, hiddenExit: object) =>
    createUserMessage({ content: [toolResultBlock(id)], toolUseResult: { stdout: '', stderr: '', hiddenExit } })
  const messages = [ran('toolu_1', { code: 1 }), ran('toolu_2', { code: 1, answer: true })]
  expect([...buildMessageLookups(normalizeMessages(messages), messages).erroredToolUseIDs]).toEqual(['toolu_1'])
})

describe('hasUnresolvedHooksFromLookup', () => {
  test('returns false when no hook activity tracked', () => {
    const { messages } = buildFixture()
    const normalized = normalizeMessages(messages)
    const lookups = buildMessageLookups(normalized, messages)
    expect(
      hasUnresolvedHooksFromLookup('toolu_1', 'PreToolUse' as any, lookups),
    ).toBe(false)
  })
})

describe('getToolUseIDs / getToolResultIDs', () => {
  test('extract IDs from normalized stream', () => {
    const { messages } = buildFixture()
    const normalized = normalizeMessages(messages)

    const useIDs = getToolUseIDs(normalized)
    expect([...useIDs].sort()).toEqual(['toolu_1', 'toolu_2'])

    const resultMap = getToolResultIDs(normalized)
    expect(Object.keys(resultMap).sort()).toEqual(['toolu_1', 'toolu_2'])
    expect(resultMap['toolu_1']).toBe(false)
    expect(resultMap['toolu_2']).toBe(true)
  })
})

describe('getLiveToolUseIDs', () => {
  test('drops an id whose tool_result already landed', () => {
    const live = getLiveToolUseIDs(
      new Set(['toolu_done', 'toolu_running']),
      new Set(['toolu_done']),
      null,
    )
    expect([...live].sort()).toEqual(['toolu_running'])
  })

  test('keeps an async-launched id that is resolved AND still running', () => {
    // An async agent gets its tool_result the moment it launches, so the union
    // has to come AFTER the subtraction. Reversed, its dot freezes on launch.
    const live = getLiveToolUseIDs(
      new Set(['toolu_agent']),
      new Set(['toolu_agent']),
      new Set(['toolu_agent']),
    )
    expect(live.has('toolu_agent')).toBe(true)
  })

  test('returns the input set itself when nothing changes', () => {
    const inProgress = new Set(['toolu_running'])
    expect(getLiveToolUseIDs(inProgress, new Set(), null)).toBe(inProgress)
  })

  test('never mutates the input set', () => {
    const inProgress = new Set(['toolu_done'])
    getLiveToolUseIDs(inProgress, new Set(['toolu_done']), new Set(['toolu_x']))
    expect([...inProgress]).toEqual(['toolu_done'])
  })
})
