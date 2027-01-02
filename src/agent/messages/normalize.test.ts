/**
 * Characterization tests for normalize-bucket exports of src/agent/messages/messages.ts.
 *
 * Written before the file split (ROADMAP 11a) to detect silent regressions when
 * functions move to src/agent/messages/normalize.ts. Snapshots freeze the
 * current behavior — diffs in Fase 2 commits = regression.
 *
 * Scope (per plan): normalizeMessages overloads, mergeUserMessagesAndToolResults,
 * normalizeMessagesForAPI, ensureToolResultPairing, stripAdvisorBlocks,
 * stripSignatureBlocks, filterTrailing/Whitespace/OrphanedThinking.
 *
 * filterTrailingThinkingFromLastAssistant is module-private; we cover it
 * indirectly via normalizeMessagesForAPI.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { addClippedIds, applyStableStubs, resetClippedIds } from 'src/agent/compact/stableStubState.js'
import {
  createAssistantMessage,
  createUserMessage,
  ensureToolResultPairing,
  filterOrphanedThinkingOnlyMessages,
  filterWhitespaceOnlyAssistantMessages,
  mergeUserMessagesAndToolResults,
  normalizeMessages,
  normalizeMessagesForAPI,
  normalizeMessagesForDisplay,
  stripAdvisorBlocks,
  stripSignatureBlocks,
} from 'src/agent/messages/messages.js'
import { resetGlobalConfigForTests } from 'src/platform/config/config.js'
import { normalizeForSnapshot } from 'src/agent/messages/__testutils__/snapshot.js'

afterAll(() => {
  resetGlobalConfigForTests()
})

// ---------- fixture helpers ----------

function userText(text: string) {
  return createUserMessage({ content: text })
}

function assistantText(text: string) {
  return createAssistantMessage({ content: text })
}

function assistantBlocks(content: any[]) {
  return createAssistantMessage({ content })
}

function toolUseBlock(id: string, name: string, input: object = {}) {
  return { type: 'tool_use' as const, id, name, input }
}

function toolResultBlock(toolUseId: string, content: string) {
  return {
    type: 'tool_result' as const,
    tool_use_id: toolUseId,
    content,
  }
}

function userWithToolResult(toolUseId: string, content: string) {
  return createUserMessage({ content: [toolResultBlock(toolUseId, content)] })
}

// ---------- normalizeMessages ----------

describe('normalizeMessages', () => {
  test('passes through single-block assistant + user pair', () => {
    const msgs = [userText('hi'), assistantText('hello')]
    const out = normalizeMessages(msgs)
    expect(out).toHaveLength(2)
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })

  test('splits multi-block assistant into one message per block', () => {
    const msgs = [
      userText('do it'),
      assistantBlocks([
        { type: 'text', text: 'sure' },
        toolUseBlock('toolu_1', 'Bash', { command: 'ls' }),
      ]),
    ]
    const out = normalizeMessages(msgs)
    // assistant with 2 blocks becomes 2 messages
    expect(out).toHaveLength(3)
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })

  test('orphan tool_result user message is preserved as-is', () => {
    const msgs = [userText('go'), userWithToolResult('toolu_missing', 'x')]
    const out = normalizeMessages(msgs)
    expect(out).toHaveLength(2)
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })

  test('a tool_result keeps the permission decision behind its call, and that it was cut short', () => {
    const permissionDecision = { decision: 'reject' as const, source: 'user_reject' }
    const [out] = normalizeMessages([
      createUserMessage({ content: [toolResultBlock('toolu_1', 'no')], permissionDecision, interrupted: true }),
    ])
    expect(out).toMatchObject({ type: 'user', permissionDecision, interrupted: true })
  })
})

// ---------- mergeUserMessagesAndToolResults ----------

describe('normalizeMessagesForDisplay', () => {
  const split = () => assistantBlocks([{ type: 'text', text: 'both' }, toolUseBlock('t2', 'Bash')])
  const conversation = () => [
    userText('go'),
    assistantBlocks([toolUseBlock('t1', 'Bash', { command: 'ls' })]),
    createUserMessage({ content: [toolResultBlock('t1', 'a.ts')] }),
    split(),
    createUserMessage({ content: [toolResultBlock('t2', 'ok')] }),
    assistantText('done'),
  ]

  test('gives what normalizeMessages gives, the first time and the next', () => {
    const messages = conversation()
    const expected = normalizeMessages(messages)

    expect(normalizeMessagesForDisplay(messages)).toEqual(expected)
    expect(normalizeMessagesForDisplay(messages)).toEqual(expected)
  })

  test('gives the same objects for the messages it had when another arrives', () => {
    const messages = conversation()
    const before = normalizeMessagesForDisplay(messages)
    const after = normalizeMessagesForDisplay([...messages, userText('next')])

    expect(after).toHaveLength(before.length + 1)
    expect(before.filter((part, i) => part !== after[i])).toEqual([])
  })

  // After a message of several blocks every id is derived, so the parts of a
  // message depend on what stands before it: a rewind can take that away.
  test('follows a message whose ids change with the ones before it', () => {
    const [several, late] = [split(), assistantText('late')]

    for (const messages of [[late], [several, late], [late]]) {
      expect(normalizeMessagesForDisplay(messages)).toEqual(normalizeMessages(messages))
    }
  })
})

describe('mergeUserMessagesAndToolResults', () => {
  test('merges adjacent user content blocks, hoisting tool_results first', () => {
    const a = userText('first')
    const b = userWithToolResult('toolu_42', 'ok')
    const merged = mergeUserMessagesAndToolResults(a, b)
    expect(merged.type).toBe('user')
    expect(normalizeForSnapshot(merged)).toMatchSnapshot()
  })
})

// ---------- normalizeMessagesForAPI ----------

// What the user types while the agent works goes out right behind a tool_result. Joined to it, as the app's own notes
// are, it went with the result once a clip took that: 3 of the 20 typed that way in two weeks of sessions.
describe('a message typed while the agent works', () => {
  const TYPED = 'NEVER TOUCH THE LOCK FILE'
  const request = (resultChars: number, queued: object) =>
    normalizeMessagesForAPI([
      userText('go'),
      assistantBlocks([toolUseBlock('t1', 'Bash', { command: 'x' })]),
      userWithToolResult('t1', 'row\n'.repeat(resultChars / 4)),
      {
        type: 'attachment',
        uuid: 'q1',
        timestamp: '2026-12-30T00:00:00.000Z',
        attachment: { type: 'queued_command', prompt: TYPED, ...queued },
      } as never,
      assistantText('ok'),
    ])

  afterEach(() => {
    resetClippedIds()
  })

  // A clip keeps the head of a long result and nothing of a short one.
  // The last one is typed into the view of a running sub-agent (getAgentPendingMessageAttachments).
  test.each([
    [1_200, { commandMode: 'prompt' }],
    [3_600, { commandMode: 'prompt' }],
    [1_200, { isMeta: true, origin: { kind: 'human' } }],
  ])('outlives a clip of the result before it, of %d characters', (chars, queued) => {
    const sent = request(chars, queued)
    addClippedIds(['t1'])
    const clipped = JSON.stringify(applyStableStubs(sent as never))
    expect(clipped).toContain('[clipped: ')
    expect(clipped).toContain(TYPED)
  })

  test.each([
    { commandMode: 'task-notification', origin: { kind: 'task-notification' } },
    { isMeta: true, origin: { kind: 'agent', name: 'main' } },
  ])('control: what the app or another agent wrote still goes inside the result', queued => {
    const content = request(1_200, queued)[2]!.message.content as Array<{ type: string; content?: string }>
    expect(content.map(block => block.type)).toEqual(['tool_result'])
    expect(content[0]!.content).toContain(TYPED)
  })
})

// The next scan of the history finds these and does not say them again, so a clip that takes them takes them for good:
// 29 of 69 changes of CLAUDE.md in two weeks of sessions.
describe('what a conversation is told once', () => {
  const RULE = 'THE-RULE-OF-THIS-WORKTREE'
  const told = (attachment: object) =>
    normalizeMessagesForAPI([
      userText('go'),
      assistantBlocks([toolUseBlock('t1', 'Bash', { command: 'cd wt' })]),
      userWithToolResult('t1', 'row\n'.repeat(900)),
      { type: 'attachment', uuid: 'd1', timestamp: '2026-12-30T00:00:00.000Z', attachment } as never,
      assistantText('ok'),
    ])

  afterEach(() => {
    resetClippedIds()
  })

  test.each([
    ['a change of CLAUDE.md', { type: 'claude_md_delta', addedContent: RULE, contentHash: 'h', isInitial: false, partial: true }],
    ['the instructions of an MCP server', { type: 'mcp_instructions_delta', addedNames: ['s'], addedBlocks: [RULE], removedNames: [] }],
  ])('%s outlives a clip of the result it came behind', (_what, attachment) => {
    const sent = told({ ...attachment, outlivesClip: true })
    addClippedIds(['t1'])
    const clipped = JSON.stringify(applyStableStubs(sent as never))
    expect(clipped).toContain('[clipped: ')
    expect(clipped).toContain(RULE)
  })

  test('control: one an older transcript holds keeps its bytes, inside the result', () => {
    const sent = told({ type: 'claude_md_delta', addedContent: RULE, contentHash: 'h', isInitial: false, partial: true })
    const content = sent[2]!.message.content as Array<{ type: string; content?: string }>
    expect(content.map(block => block.type)).toEqual(['tool_result'])
    expect(content[0]!.content).toContain(RULE)
  })
})

describe('normalizeMessagesForAPI', () => {
  test('5-turn fixture with tool use/result roundtrip', () => {
    const msgs = [
      userText('hello'),
      assistantText('hi'),
      userText('run ls'),
      assistantBlocks([toolUseBlock('toolu_a', 'Bash', { command: 'ls' })]),
      userWithToolResult('toolu_a', 'file1\nfile2'),
      assistantText('done'),
    ]
    const out = normalizeMessagesForAPI(msgs)
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })

  test('empty input returns empty output', () => {
    expect(normalizeMessagesForAPI([])).toEqual([])
  })
})

// ---------- ensureToolResultPairing ----------

describe('ensureToolResultPairing', () => {
  test('paired tool_use → tool_result passes through', () => {
    const msgs = [
      assistantBlocks([toolUseBlock('toolu_p', 'Bash')]),
      userWithToolResult('toolu_p', 'ok'),
    ]
    const out = ensureToolResultPairing(msgs as any)
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })

  test('orphan tool_result (no preceding assistant) gets placeholder', () => {
    const msgs = [userWithToolResult('toolu_orphan', 'stranded')]
    const out = ensureToolResultPairing(msgs as any)
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })

  test('tool_use without result gets stub result appended', () => {
    const msgs = [
      assistantBlocks([toolUseBlock('toolu_lonely', 'Bash')]),
      userText('next turn anyway'),
    ]
    const out = ensureToolResultPairing(msgs as any)
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })
})

// ---------- strip + filter ----------

describe('stripAdvisorBlocks', () => {
  test('removes advisor blocks, inserts placeholder when emptied', () => {
    const advisorOnly = createAssistantMessage({
      content: [
        { type: 'text', text: 'advisor reply', advisor: true } as any,
      ],
    })
    const out = stripAdvisorBlocks([advisorOnly] as any)
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })

  test('passes through messages with no advisor blocks unchanged', () => {
    const plain = [userText('hi'), assistantText('hello')] as any
    expect(stripAdvisorBlocks(plain)).toBe(plain)
  })
})

describe('stripSignatureBlocks', () => {
  test('strips thinking blocks from assistant messages', () => {
    const withThinking = createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 'reasoning', signature: 'sig' } as any,
        { type: 'text', text: 'answer' } as any,
      ],
    })
    const out = stripSignatureBlocks([withThinking])
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })

  test('passes through messages with no thinking unchanged (identity)', () => {
    const plain = [userText('hi'), assistantText('hello')]
    expect(stripSignatureBlocks(plain)).toBe(plain)
  })
})

describe('filterWhitespaceOnlyAssistantMessages', () => {
  test('drops whitespace-only assistant, merges adjacent users', () => {
    const msgs = [
      userText('first'),
      assistantBlocks([{ type: 'text', text: '   \n\t  ' }]),
      userText('second'),
    ] as any
    const out = filterWhitespaceOnlyAssistantMessages(msgs)
    expect(out.length).toBeLessThan(msgs.length)
    expect(normalizeForSnapshot(out)).toMatchSnapshot()
  })

  test('keeps assistant with real content (identity return)', () => {
    const msgs = [userText('hi'), assistantText('hello')] as any
    expect(filterWhitespaceOnlyAssistantMessages(msgs)).toBe(msgs)
  })
})

describe('filterOrphanedThinkingOnlyMessages', () => {
  test('keeps thinking-only message when sibling with same id has real content', () => {
    const id = 'msg_shared'
    const thinkingPart = createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 't', signature: 's' } as any,
      ],
    })
    thinkingPart.message.id = id
    const textPart = createAssistantMessage({
      content: [{ type: 'text', text: 'real' } as any],
    })
    textPart.message.id = id

    const msgs = [userText('q'), thinkingPart, textPart] as any
    const out = filterOrphanedThinkingOnlyMessages(msgs)
    expect(out.length).toBe(msgs.length)
  })

  test('drops thinking-only message with no real-content sibling', () => {
    const orphan = createAssistantMessage({
      content: [
        { type: 'thinking', thinking: 't', signature: 's' } as any,
      ],
    })
    orphan.message.id = 'msg_orphan'

    const msgs = [userText('q'), orphan] as any
    const out = filterOrphanedThinkingOnlyMessages(msgs)
    expect(out.find(m => m === orphan)).toBeUndefined()
  })
})
