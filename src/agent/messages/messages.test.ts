import { describe, test, expect } from 'bun:test'
import {
  createAssistantMessage,
  createUserMessage,
  stripOldThinkingBlocks,
} from 'src/agent/messages/messages.js'

// Inline fixture helpers
function assistantWithThinking(text = 'reasoning') {
  return createAssistantMessage({
    content: [
      { type: 'thinking', thinking: text, signature: 'sig' } as any,
      { type: 'text', text: 'response' } as any,
    ],
  })
}

function assistantTextOnly(text = 'plain') {
  return createAssistantMessage({ content: text })
}

function userMsg(text = 'hello') {
  return createUserMessage({ content: text })
}

describe('stripOldThinkingBlocks', () => {
  test('strips thinking from old messages, keeps last N', () => {
    // 5 assistant messages with thinking; keepRecentTurns=2 → first 3 stripped
    const msgs = [
      userMsg(),
      assistantWithThinking('t1'),
      userMsg(),
      assistantWithThinking('t2'),
      userMsg(),
      assistantWithThinking('t3'),
      userMsg(),
      assistantWithThinking('t4'),
      userMsg(),
      assistantWithThinking('t5'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)

    // Indices of assistant messages: 1, 3, 5, 7, 9
    // Last 2 thinking turns = indices 7 and 9 → intact
    // First 3 thinking turns = indices 1, 3, 5 → stripped

    const stripped = [1, 3, 5].map(i => result[i] as ReturnType<typeof assistantWithThinking>)
    for (const msg of stripped) {
      const hasThinking = msg.message.content.some((b: any) => b.type === 'thinking')
      expect(hasThinking).toBe(false)
    }

    const kept = [7, 9].map(i => result[i] as ReturnType<typeof assistantWithThinking>)
    for (const msg of kept) {
      const hasThinking = msg.message.content.some((b: any) => b.type === 'thinking')
      expect(hasThinking).toBe(true)
    }
  })

  test('empty content after strip gets placeholder text block', () => {
    // Message has only a thinking block — after stripping it should get a placeholder
    const thinkingOnly = createAssistantMessage({
      content: [{ type: 'thinking', thinking: 'inner', signature: 'sig' } as any],
    })
    const msgs = [
      userMsg(),
      thinkingOnly,
      userMsg(),
      assistantWithThinking('keep1'),
      userMsg(),
      assistantWithThinking('keep2'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)
    const stripped = result[1] as ReturnType<typeof assistantWithThinking>
    expect(stripped.message.content).toEqual([
      { type: 'text', text: '[thinking omitted]', citations: [] },
    ])
  })

  test('never strips redacted_thinking blocks', () => {
    const withRedacted = createAssistantMessage({
      content: [
        { type: 'redacted_thinking', data: 'opaque' } as any,
        { type: 'text', text: 'visible' } as any,
      ],
    })
    // Put it as an old turn — it should still survive
    const msgs = [
      userMsg(),
      withRedacted,
      userMsg(),
      assistantWithThinking('k1'),
      userMsg(),
      assistantWithThinking('k2'),
      userMsg(),
      assistantWithThinking('k3'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)
    const maybeStripped = result[1] as ReturnType<typeof assistantWithThinking>
    const redactedBlock = maybeStripped.message.content.find(
      (b: any) => b.type === 'redacted_thinking',
    )
    expect(redactedBlock).toBeDefined()
    expect(redactedBlock).toMatchObject({ type: 'redacted_thinking', data: 'opaque' })
  })

  test('passthrough when no thinking blocks in history', () => {
    const msgs = [
      userMsg('a'),
      assistantTextOnly('r1'),
      userMsg('b'),
      assistantTextOnly('r2'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)
    // Same reference — no mutation occurred
    expect(result).toBe(msgs)
  })

  test('ISP layout: strips thinking blocks interleaved with tool_use in old messages', () => {
    // ISP: thinking block appears before tool_use in the same message
    const ispMsg = createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 'pre-tool reasoning', signature: 'sig' } as any,
        { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} } as any,
      ],
    })
    const msgs = [
      userMsg(),
      ispMsg,
      userMsg(),
      assistantWithThinking('k1'),
      userMsg(),
      assistantWithThinking('k2'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)
    const strippedMsg = result[1] as ReturnType<typeof assistantWithThinking>
    const hasThinking = strippedMsg.message.content.some((b: any) => b.type === 'thinking')
    expect(hasThinking).toBe(false)
    // tool_use block should remain
    const hasToolUse = strippedMsg.message.content.some((b: any) => b.type === 'tool_use')
    expect(hasToolUse).toBe(true)
  })

  test('keeps thinking in recent turns with tool_use (reasoning_content continuity)', () => {
    // Providers like Moonshot/DeepSeek need reasoning_content on recent
    // assistant tool-call messages. stripOldThinkingBlocks must preserve
    // thinking blocks in the last N turns so the shim can re-attach them.
    const withThinkingAndTool = (text: string) =>
      createAssistantMessage({
        content: [
          { type: 'thinking', thinking: text, signature: 'sig' } as any,
          { type: 'tool_use', id: `toolu_${text}`, name: 'Bash', input: { command: 'echo' } } as any,
        ],
      })

    const msgs = [
      userMsg(),
      withThinkingAndTool('old1'),
      userMsg(),
      withThinkingAndTool('old2'),
      userMsg(),
      withThinkingAndTool('recent1'),
      userMsg(),
      withThinkingAndTool('recent2'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)

    // Old turns (indices 1, 3) — thinking stripped, tool_use kept
    for (const i of [1, 3]) {
      const msg = result[i] as ReturnType<typeof createAssistantMessage>
      expect(msg.message.content.some((b: any) => b.type === 'thinking')).toBe(false)
      expect(msg.message.content.some((b: any) => b.type === 'tool_use')).toBe(true)
    }

    // Recent turns (indices 5, 7) — both thinking and tool_use intact
    for (const i of [5, 7]) {
      const msg = result[i] as ReturnType<typeof createAssistantMessage>
      expect(msg.message.content.some((b: any) => b.type === 'thinking')).toBe(true)
      expect(msg.message.content.some((b: any) => b.type === 'tool_use')).toBe(true)
    }
  })

  test('user messages are never modified', () => {
    const user1 = userMsg('first')
    const user2 = userMsg('second')
    const msgs = [
      user1,
      assistantWithThinking('t1'),
      user2,
      assistantWithThinking('t2'),
      userMsg(),
      assistantWithThinking('keep'),
    ]
    const result = stripOldThinkingBlocks(msgs, 1)
    // User messages at indices 0, 2, 4 must be identical references
    expect(result[0]).toBe(user1)
    expect(result[2]).toBe(user2)
  })

  test('sporadic thinking: old thinking turns age out even when only N thinking turns exist', () => {
    // Frontier-pinning regression (docs/tech/cache/clip-frontier-breakpoint.md):
    // the model thought on early turns only, then went tool_use-only. With the
    // old count-based window ("keep last 2 thinking-BEARING turns") the two
    // early thinking turns survived forever. Position-based: they age out as
    // soon as they're no longer among the last 2 ASSISTANT messages.
    const msgs = [
      userMsg(),
      assistantWithThinking('early1'),
      userMsg(),
      assistantWithThinking('early2'),
      userMsg(),
      assistantTextOnly('later1'),
      userMsg(),
      assistantTextOnly('later2'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)
    for (const i of [1, 3]) {
      const msg = result[i] as ReturnType<typeof assistantWithThinking>
      expect(msg.message.content.some((b: any) => b.type === 'thinking')).toBe(false)
    }
    // The last 2 assistant messages (text-only) are untouched references
    expect(result[5]).toBe(msgs[5])
    expect(result[7]).toBe(msgs[7])
  })

  test('passthrough when fewer thinking turns than keepRecentTurns', () => {
    // Only 1 thinking turn, keepRecentTurns=2 → nothing stripped
    const msgs = [
      userMsg(),
      assistantWithThinking('only-one'),
      userMsg(),
      assistantTextOnly('no-thinking'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)
    expect(result).toBe(msgs)
  })
})

describe('in-flight turn protection (review fix)', () => {
  function assistantToolOnly(id: string) {
    return createAssistantMessage({
      content: [
        { type: 'tool_use', id, name: 'Read', input: {} } as any,
      ],
    })
  }
  function userToolResult(id: string) {
    return createUserMessage({
      content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' } as any],
    })
  }

  test('thinking of the in-flight tool loop is never stripped, even past the positional window', () => {
    const turnInitial = createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 'plan', signature: 'sig' } as any,
        { type: 'tool_use', id: 't1', name: 'Read', input: {} } as any,
      ],
    })
    const msgs = [
      userMsg('do the task'),
      turnInitial,
      userToolResult('t1'),
      assistantToolOnly('t2'),
      userToolResult('t2'),
      assistantToolOnly('t3'),
      userToolResult('t3'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)
    const first = result[1] as ReturnType<typeof createAssistantMessage>
    expect(first.message.content.some((b: any) => b.type === 'thinking')).toBe(true)
  })

  test('previous-turn thinking still ages out once a new real user message arrives', () => {
    const oldThinking = createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 'old', signature: 'sig' } as any,
        { type: 'text', text: 'answer 1' } as any,
      ],
    })
    const msgs = [
      userMsg('first'),
      oldThinking,
      userMsg('second'),
      assistantTextOnly('a2'),
      userMsg('third'),
      assistantTextOnly('a3'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)
    const first = result[1] as ReturnType<typeof createAssistantMessage>
    expect(first.message.content.some((b: any) => b.type === 'thinking')).toBe(false)
  })

  test('keepRecentTurns=0 (retry path) still strips everything including the current turn', () => {
    const turnInitial = createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 'plan', signature: 'sig' } as any,
        { type: 'text', text: 'working' } as any,
      ],
    })
    const msgs = [userMsg('task'), turnInitial]
    const result = stripOldThinkingBlocks(msgs, 0)
    const first = result[1] as ReturnType<typeof createAssistantMessage>
    expect(first.message.content.some((b: any) => b.type === 'thinking')).toBe(false)
  })
})

describe('turn boundary robustness (second review)', () => {
  test('tool_result message with plumbing text siblings is NOT a turn boundary', () => {
    const turnInitial = createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 'plan', signature: 'sig' } as any,
        { type: 'tool_use', id: 'p1', name: 'Read', input: {} } as any,
      ],
    })
    const plumbingResult = createUserMessage({
      content: [
        { type: 'tool_result', tool_use_id: 'p1', content: 'ok' } as any,
        { type: 'text', text: '<system-reminder>Tool loaded.</system-reminder>' } as any,
      ],
    })
    const toolOnly = (id: string) =>
      createAssistantMessage({
        content: [{ type: 'tool_use', id, name: 'Read', input: {} } as any],
      })
    const tr = (id: string) =>
      createUserMessage({
        content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' } as any],
      })
    const msgs = [
      userMsg('task'),
      turnInitial,
      plumbingResult,
      toolOnly('p2'),
      tr('p2'),
      toolOnly('p3'),
      tr('p3'),
    ]
    const result = stripOldThinkingBlocks(msgs, 2)
    const first = result[1] as ReturnType<typeof createAssistantMessage>
    // The plumbing text sibling must not advance the boundary into the loop
    expect(first.message.content.some((b: any) => b.type === 'thinking')).toBe(true)
  })
})
