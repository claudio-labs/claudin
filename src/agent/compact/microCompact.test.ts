import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'

import type { Message } from 'src/shared/types/message.js'
import type { ToolUseContext } from 'src/tools/Tool.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'

// We test the exported collectCompactableToolIds behavior indirectly via
// the public microcompactMessages + time-based path. But first we need to
// verify the core predicate: MCP tools (prefixed 'mcp__') should be
// compactable alongside the built-in tool set.

// Import internals we can test
import { evaluateTimeBasedTrigger } from 'src/agent/compact/microCompact.js'

/**
 * Helper: build a minimal assistant message with a tool_use block.
 */
function assistantWithToolUse(toolName: string, toolId: string): Message {
  return createAssistantMessage({
    content: [
      {
        type: 'tool_use' as const,
        id: toolId,
        name: toolName,
        input: {},
      },
    ],
  })
}

/**
 * Helper: build a user message with a tool_result block.
 */
function userWithToolResult(toolId: string, output: string): Message {
  return createUserMessage({
    content: [
      {
        type: 'tool_result' as const,
        tool_use_id: toolId,
        content: output,
      },
    ],
  })
}

describe('microCompact MCP tool compaction', () => {
  // We can't easily unit-test the private isCompactableTool directly,
  // but we can test the full time-based microcompact path which exercises
  // collectCompactableToolIds → isCompactableTool under the hood.
  // The time-based path is the simplest to trigger: it content-clears
  // old tool results when the gap since last assistant message exceeds
  // the threshold.

  // However, evaluateTimeBasedTrigger depends on config (GrowthBook).
  // So instead, let's test the observable behavior by importing the
  // microcompactMessages function and checking that MCP tool_use blocks
  // are collected.

  // Since collectCompactableToolIds is not exported, we test the predicate
  // behavior by verifying that the module loads without error and that
  // built-in and MCP tools are treated consistently.

  test('module exports load correctly', async () => {
    const mod = await import('src/agent/compact/microCompact.js')
    expect(mod.microcompactMessages).toBeFunction()
    expect(mod.estimateMessageTokens).toBeFunction()
    expect(mod.evaluateTimeBasedTrigger).toBeFunction()
  })

  test('estimateMessageTokens counts MCP tool_use blocks', async () => {
    const { estimateMessageTokens } = await import('src/agent/compact/microCompact.js')

    const builtinMessages: Message[] = [
      assistantWithToolUse('Read', 'tool-builtin-1'),
      userWithToolResult('tool-builtin-1', 'file contents here'),
    ]

    const mcpMessages: Message[] = [
      assistantWithToolUse('mcp__github__get_file_contents', 'tool-mcp-1'),
      userWithToolResult('tool-mcp-1', 'file contents here'),
    ]

    const builtinTokens = estimateMessageTokens(builtinMessages)
    const mcpTokens = estimateMessageTokens(mcpMessages)

    // Both should produce non-zero estimates
    expect(builtinTokens).toBeGreaterThan(0)
    expect(mcpTokens).toBeGreaterThan(0)

    // The tool_result content is identical, so token estimates should be
    // similar (tool_use name differs slightly, so not exactly equal)
    expect(Math.abs(builtinTokens - mcpTokens)).toBeLessThan(50)
  })

  test('microcompactMessages processes MCP tools without error', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')

    const messages: Message[] = [
      assistantWithToolUse('mcp__slack__send_message', 'tool-mcp-2'),
      userWithToolResult('tool-mcp-2', 'Message sent successfully'),
      assistantWithToolUse('mcp__github__create_pull_request', 'tool-mcp-3'),
      userWithToolResult('tool-mcp-3', JSON.stringify({ number: 42, url: 'https://github.com/org/repo/pull/42' })),
    ]

    // Should not throw — MCP tools should be handled gracefully
    const result = await microcompactMessages(messages)
    expect(result).toBeDefined()
    expect(result.messages).toBeDefined()
    expect(result.messages.length).toBe(messages.length)
  })

  test('microcompactMessages processes mixed built-in and MCP tools', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')

    const messages: Message[] = [
      assistantWithToolUse('Read', 'tool-read-1'),
      userWithToolResult('tool-read-1', 'some file content'),
      assistantWithToolUse('mcp__playwright__screenshot', 'tool-mcp-4'),
      userWithToolResult('tool-mcp-4', 'base64-encoded-screenshot-data'.repeat(100)),
      assistantWithToolUse('Bash', 'tool-bash-1'),
      userWithToolResult('tool-bash-1', 'command output'),
    ]

    const result = await microcompactMessages(messages)
    expect(result).toBeDefined()
    expect(result.messages.length).toBe(messages.length)
  })
})

// ============================================================================
// Size-driven stable-stub trigger
// ============================================================================

const mockSizeState = {
  effectiveWindow: 100_000,
  model: 'claude-sonnet-4',
}

const realAutoCompact = { ...(await import('src/agent/compact/autoCompact.js')) }
const realModel = { ...(await import('src/providers/model/model.js')) }

mock.module('./autoCompact.js', () => ({
  ...realAutoCompact,
  getEffectiveContextWindowSize: () => mockSizeState.effectiveWindow,
}))

mock.module('src/providers/model/model.js', () => ({
  ...realModel,
  getMainLoopModel: () => mockSizeState.model,
}))

describe('relief policy — window lane via microcompactMessages', () => {
  const MAIN = 'repl_main_thread' as never
  const savedKill = process.env.CLAUDIN_DISABLE_RELIEF_POLICY
  const savedProfile = process.env.CLAUDIN_CACHE_PROFILE
  const savedClipAll = process.env.CLAUDIN_RELIEF_CLIP_ALL

  beforeEach(async () => {
    const { resetClippedIds } = await import('src/agent/compact/stableStubState.js')
    const { _resetCacheProfileForTesting } = await import('src/agent/cache/cacheProfile.js')
    resetClippedIds()
    mockSizeState.effectiveWindow = 100_000
    mockSizeState.model = 'claude-sonnet-4'
    delete process.env.CLAUDIN_DISABLE_RELIEF_POLICY
    delete process.env.CLAUDIN_RELIEF_CLIP_ALL
    // Pin the profile: `auto` resolves through the machine's active provider.
    process.env.CLAUDIN_CACHE_PROFILE = 'retain'
    _resetCacheProfileForTesting()
  })

  afterEach(async () => {
    const { resetClippedIds } = await import('src/agent/compact/stableStubState.js')
    const { _resetCacheProfileForTesting } = await import('src/agent/cache/cacheProfile.js')
    resetClippedIds()
    if (savedKill === undefined) delete process.env.CLAUDIN_DISABLE_RELIEF_POLICY
    else process.env.CLAUDIN_DISABLE_RELIEF_POLICY = savedKill
    if (savedProfile === undefined) delete process.env.CLAUDIN_CACHE_PROFILE
    else process.env.CLAUDIN_CACHE_PROFILE = savedProfile
    if (savedClipAll === undefined) delete process.env.CLAUDIN_RELIEF_CLIP_ALL
    else process.env.CLAUDIN_RELIEF_CLIP_ALL = savedClipAll
    _resetCacheProfileForTesting()
  })

  // No assistant carries usage here, so tokenCountWithEstimation falls back
  // to the estimate of the (stubbed) history — the same number the policy
  // sees on the first request of a resumed session.
  function buildHeavyHistory(numExchanges: number, perResultChars: number): Message[] {
    const out: Message[] = []
    for (let i = 0; i < numExchanges; i++) {
      out.push(assistantWithToolUse('Read', `toolu_${i}`))
      out.push(userWithToolResult(`toolu_${i}`, 'A'.repeat(perResultChars)))
    }
    return out
  }

  function clippedInOrder(clipped: ReadonlySet<string>, total: number): string[] {
    const ids: string[] = []
    for (let i = 0; i < total; i++) if (clipped.has(`toolu_${i}`)) ids.push(`toolu_${i}`)
    return ids
  }

  /** The same history with REAL usage on its last assistant: the window lane
   * then asks for real tokens, as it does in every live session. */
  function withUsage(messages: Message[], contextTokens: number): Message[] {
    const last = messages.findLast(m => m.type === 'assistant') as Message & {
      message: Record<string, unknown>
    }
    last.message.id = 'msg_real'
    last.message.model = 'claude-opus-5-5'
    last.message.usage = {
      input_tokens: 2,
      cache_read_input_tokens: contextTokens,
      cache_creation_input_tokens: 0,
      output_tokens: 0,
    }
    return messages
  }

  // The next four pin the one-band selection, which `CLAUDIN_RELIEF_CLIP_ALL=0`
  // keeps: by default an event takes every old result, so a band never bounds it.

  // Real usage vs estimated savings: the lane asks for REAL tokens, and tool
  // output tokenizes at ~2.4 chars/token on Opus 4.7+ against the 3.1 of
  // earlier Claude — while both are estimated at 3.5. Selecting in estimate
  // units freed ~3× the request on a 2026-09-29 sub-agent.
  test('with real usage, a denser tokenizer frees the request with fewer clips', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds, resetClippedIds } = await import('src/agent/compact/stableStubState.js')
    process.env.CLAUDIN_RELIEF_CLIP_ALL = '0'
    mockSizeState.effectiveWindow = 40_000
    const clipsFor = async (model: string, usage: boolean): Promise<number> => {
      resetClippedIds()
      mockSizeState.model = model
      const messages = buildHeavyHistory(40, 3_000)
      await microcompactMessages(usage ? withUsage(messages, 32_000) : messages, undefined, MAIN)
      return getClippedIds().size
    }
    const dense = await clipsFor('claude-opus-5-5', true)
    const earlier = await clipsFor('claude-opus-4-6', true)
    expect(dense).toBeGreaterThan(0)
    expect(dense).toBeLessThan(earlier)
    // Before any usage both sides are estimates: the tokenizer does not matter.
    expect(await clipsFor('claude-opus-5-5', false)).toBe(await clipsFor('claude-opus-4-6', false))
  })

  // On Opus 5.5 the clip also drops, server-side, every thinking block after
  // the first clipped result (`drop_block`): the first event counts it.
  test('a first clip on a preserved-thinking model counts the thinking it drops', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds, resetClippedIds } = await import('src/agent/compact/stableStubState.js')
    process.env.CLAUDIN_RELIEF_CLIP_ALL = '0'
    mockSizeState.effectiveWindow = 40_000
    mockSizeState.model = 'claude-opus-5-5'
    const clipsWith = async (
      thinkingPerResponse: number,
      preClipped = 0,
      thinkingBeforeFirstResult = 0,
    ): Promise<number> => {
      resetClippedIds()
      // Two leading exchanges no relief can clip: thinking there sits before
      // the first candidate, so no clip drops it.
      const lead = [0, 1].flatMap(i => [
        assistantWithToolUse('TaskUpdate', `lead_${i}`),
        userWithToolResult(`lead_${i}`, 'ok'),
      ])
      const messages = withUsage([...lead, ...buildHeavyHistory(40, 3_000)], 32_000)
      messages.forEach((m, i) => {
        if (m.type !== 'assistant' || (m.message as { id?: string }).id === 'msg_real') return
        const inner = m.message as Record<string, unknown>
        const thinking = i < lead.length ? thinkingBeforeFirstResult : thinkingPerResponse
        inner.id = `msg_${i}`
        inner.model = 'claude-opus-5-5'
        inner.usage = {
          input_tokens: 2,
          cache_read_input_tokens: 1_000,
          cache_creation_input_tokens: 0,
          output_tokens: thinking,
          output_tokens_details: { thinking_tokens: thinking },
        }
      })
      if (preClipped > 0) addClippedIds(Array.from({ length: preClipped }, (_, i) => `toolu_${i}`))
      await microcompactMessages(messages, undefined, MAIN)
      return getClippedIds().size - preClipped
    }
    const { addClippedIds } = await import('src/agent/compact/stableStubState.js')
    const without = await clipsWith(0)
    const withThinking = await clipsWith(200)
    expect(withThinking).toBeGreaterThan(0)
    expect(withThinking).toBeLessThan(without)
    // Thinking before the first clipped result keeps its prefix: not counted.
    expect(await clipsWith(200, 0, 5_000)).toBe(withThinking)
    // After an earlier clip that thinking is already gone: not counted again.
    expect(await clipsWith(200, 2)).toBe(await clipsWith(0, 2))
  })

  test('below the trigger: no new clipped ids', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    // Tiny conversation, far below 75% of 100k tokens
    const messages = buildHeavyHistory(2, 100)
    await microcompactMessages(messages, undefined, MAIN)
    expect(getClippedIds().size).toBe(0)
  })

  test('no querySource (analysis callers): never mutates the clipped set', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    mockSizeState.effectiveWindow = 20_000
    await microcompactMessages(buildHeavyHistory(20, 5_000))
    expect(getClippedIds().size).toBe(0)
  })

  test('above the trigger: clips OLDEST first, only as much as the band asks, keeps the last 2 turns', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    process.env.CLAUDIN_RELIEF_CLIP_ALL = '0'
    // 20 exchanges × 5k chars ≈ 25-30k estimated tokens against a 40k
    // window: trigger 30k (0.75 × 40k, below the autocompact cap), band
    // min(60k, 30% × 30k) = 9k → target 21k → free a handful of results,
    // each worth ~1.2k minus the retained 2k-char head.
    mockSizeState.effectiveWindow = 40_000
    const messages = buildHeavyHistory(24, 5_000)
    await microcompactMessages(messages, undefined, MAIN)
    const clipped = getClippedIds()
    const ids = clippedInOrder(clipped, 24)
    // A contiguous oldest-first prefix, not everything: the band bounds it.
    expect(ids.length).toBeGreaterThan(0)
    expect(ids.length).toBeLessThan(22)
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => `toolu_${i}`))
    expect(clipped.has('toolu_22')).toBe(false)
    expect(clipped.has('toolu_23')).toBe(false)
  })

  test('by default the same event clips every old result, still not the last 2 turns', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    mockSizeState.effectiveWindow = 40_000
    const messages = buildHeavyHistory(24, 5_000)
    await microcompactMessages(messages, undefined, MAIN)
    const clipped = getClippedIds()
    expect(clippedInOrder(clipped, 24)).toEqual(Array.from({ length: 22 }, (_, i) => `toolu_${i}`))
    expect(clipped.has('toolu_22')).toBe(false)
    expect(clipped.has('toolu_23')).toBe(false)
    // Nothing old is left full, and the stubbed view sits under the trigger.
    await microcompactMessages(messages, undefined, MAIN)
    expect(clipped.size).toBe(22)
  })

  test('a second request in the same state does not clip again (usage is measured over the stubbed view)', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    process.env.CLAUDIN_RELIEF_CLIP_ALL = '0'
    // Same partial-clip setup as above: the first pass leaves clearable
    // results behind, so a second clip would be observable.
    mockSizeState.effectiveWindow = 40_000
    const messages = buildHeavyHistory(24, 5_000)
    await microcompactMessages(messages, undefined, MAIN)
    const after = getClippedIds().size
    expect(after).toBeGreaterThan(0)
    expect(after).toBeLessThan(22)
    await microcompactMessages(messages, undefined, MAIN)
    expect(getClippedIds().size).toBe(after)
  })

  test('candidates already in the clipped set are not counted or re-selected', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { addClippedIds, getClippedIds } = await import('src/agent/compact/stableStubState.js')
    mockSizeState.effectiveWindow = 20_000
    const messages = buildHeavyHistory(20, 5_000)
    // Everything clearable is already clipped → the stubbed view sits under
    // the trigger → no new ids.
    addClippedIds(Array.from({ length: 18 }, (_, i) => `toolu_${i}`))
    const before = getClippedIds().size
    await microcompactMessages(messages, undefined, MAIN)
    expect(getClippedIds().size).toBe(before)
  })

  test('the protected window is never clipped even under pressure', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    // Two huge results, both inside the last 2 user-role messages.
    mockSizeState.effectiveWindow = 5_000
    await microcompactMessages(buildHeavyHistory(2, 20_000), undefined, MAIN)
    expect(getClippedIds().size).toBe(0)
  })

  test('effective window 0: no clipping (degrades gracefully)', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    mockSizeState.effectiveWindow = 0
    await microcompactMessages(buildHeavyHistory(20, 10_000), undefined, MAIN)
    expect(getClippedIds().size).toBe(0)
  })

  test('CLAUDIN_DISABLE_RELIEF_POLICY=1 turns the window lane off', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    process.env.CLAUDIN_DISABLE_RELIEF_POLICY = '1'
    mockSizeState.effectiveWindow = 20_000
    await microcompactMessages(buildHeavyHistory(20, 5_000), undefined, MAIN)
    expect(getClippedIds().size).toBe(0)
  })

  test('the rss lane clips oldest first down to its low water, not everything', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    // Window lane off, so only the retain profile's memory bound can fire:
    // 60 results × 20k chars are well over its 250k high water. Clip-all (on
    // by default) is a window-lane switch: it must not widen this lane.
    process.env.CLAUDIN_DISABLE_RELIEF_POLICY = '1'
    await microcompactMessages(buildHeavyHistory(60, 20_000), undefined, MAIN)
    const ids = clippedInOrder(getClippedIds(), 60)
    expect(ids.length).toBeGreaterThan(0)
    expect(ids.length).toBeLessThan(58)
    expect(ids).toEqual(Array.from({ length: ids.length }, (_, i) => `toolu_${i}`))
  })

  test('resetMicrocompactState clears the clipped set', async () => {
    const { resetMicrocompactState } = await import('src/agent/compact/microCompact.js')
    const { addClippedIds, getClippedIds } = await import('src/agent/compact/stableStubState.js')
    addClippedIds(['toolu_x', 'toolu_y'])
    expect(getClippedIds().size).toBe(2)
    resetMicrocompactState()
    expect(getClippedIds().size).toBe(0)
  })

  // A context whose pool declares Patch's input clearable — what the
  // real ToolUseContext carries via options.tools.
  function contextWithPool(): ToolUseContext {
    return {
      options: { tools: [{ name: 'Patch', clearableInputFields: ['patchText'] }] },
    } as unknown as ToolUseContext
  }

  function applyPatchExchange(id: string, patchChars: number): Message[] {
    return [
      createAssistantMessage({
        content: [
          { type: 'tool_use' as const, id, name: 'Patch', input: { patchText: 'p'.repeat(patchChars) } },
        ],
      }),
      userWithToolResult(id, 'Success. Applied the patch.'),
    ]
  }

  test('above the trigger: clips the INPUT side of old Patch calls, never their one-line result', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds, getClippedInputFields } = await import('src/agent/compact/stableStubState.js')
    const { getCurrentTurnPrefixRewrites, resetCurrentTurn } = await import('src/providers/cache/cacheStatsTracker.js')
    resetCurrentTurn()
    // 12 patches × 20k chars ≈ 60k tokens against a 40k window (trigger 30k).
    mockSizeState.effectiveWindow = 40_000
    const messages: Message[] = []
    for (let i = 0; i < 12; i++) messages.push(...applyPatchExchange(`toolu_${i}`, 20_000))
    messages.push(assistantWithToolUse('Read', 'toolu_tail'), userWithToolResult('toolu_tail', 'tail'))
    await microcompactMessages(messages, contextWithPool(), MAIN)
    const inputs = getClippedInputFields()
    expect(inputs.size).toBeGreaterThan(0)
    expect(inputs.get('toolu_0')).toEqual(['patchText'])
    // The last 10 calls keep their patch: toolu_3..11 and the tail's result
    // are the 10 newest user turns.
    expect(inputs.has('toolu_2')).toBe(true)
    expect(inputs.has('toolu_3')).toBe(false)
    // Input-only ids never enter the result set: that set stubs regardless
    // of size and would trade "Success." for a stub of the same length.
    expect(getClippedIds().size).toBe(0)
    expect(getCurrentTurnPrefixRewrites()).toEqual([
      expect.stringMatching(/^relief clip \(0 tool results \+ \d+ inputs, ~\d+k tokens, window lane\)$/),
    ])
  })

  test('without the pool in the context the same history clips nothing (no field map, results are tiny)', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds, getClippedInputFields } = await import('src/agent/compact/stableStubState.js')
    const messages: Message[] = []
    for (let i = 0; i < 12; i++) messages.push(...applyPatchExchange(`toolu_${i}`, 20_000))
    messages.push(userWithToolResult('toolu_tail', 'tail'))
    await microcompactMessages(messages, undefined, MAIN)
    expect(getClippedInputFields().size).toBe(0)
    expect(getClippedIds().size).toBe(0)
  })

  test('starved: candidates that free under RELIEF_MIN_EVENT_TOKENS add no ids and are reported once', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    const { getCurrentTurnPrefixRewrites, resetCurrentTurn } = await import('src/providers/cache/cacheStatsTracker.js')
    resetCurrentTurn()
    // One old clearable result worth ~200 tokens, then a huge protected
    // tail: usage is far over the 3k trigger (0.75 × 4k) but the only
    // candidate frees ~200 — below the 4k event floor.
    const messages: Message[] = [
      assistantWithToolUse('Read', 'toolu_old'),
      userWithToolResult('toolu_old', 'A'.repeat(800)),
      assistantWithToolUse('Read', 'toolu_big1'),
      userWithToolResult('toolu_big1', 'B'.repeat(40_000)),
      assistantWithToolUse('Read', 'toolu_big2'),
      userWithToolResult('toolu_big2', 'C'.repeat(40_000)),
    ]
    mockSizeState.effectiveWindow = 4_000
    await microcompactMessages(messages, undefined, MAIN)
    await microcompactMessages(messages, undefined, MAIN)
    expect(getClippedIds().size).toBe(0)
    // Two passes, two turns: one label per pass, never one per candidate.
    expect(getCurrentTurnPrefixRewrites()).toEqual([
      expect.stringMatching(/^relief starved \(~\d+k short, window lane\)$/),
      expect.stringMatching(/^relief starved \(~\d+k short, window lane\)$/),
    ])
  })

  // The floor is one band, not a flat 4k: on a 1M window a ~4k clip rewrote
  // a ~800k prefix to free 0.5% of it.
  test('starved: a candidate over 4k but under one band adds no ids and reports the starvation', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    const { getCurrentTurnPrefixRewrites, resetCurrentTurn } = await import('src/providers/cache/cacheStatsTracker.js')
    resetCurrentTurn()
    // 40k window: trigger 30k, band 9k. The one old result frees ~6k (over
    // the old 4k floor), the protected tail keeps usage far over the trigger.
    mockSizeState.effectiveWindow = 40_000
    const messages: Message[] = [
      assistantWithToolUse('Read', 'toolu_old'),
      userWithToolResult('toolu_old', 'A'.repeat(24_000)),
      assistantWithToolUse('Read', 'toolu_big1'),
      userWithToolResult('toolu_big1', 'B'.repeat(80_000)),
      assistantWithToolUse('Read', 'toolu_big2'),
      userWithToolResult('toolu_big2', 'C'.repeat(80_000)),
    ]
    const result = await microcompactMessages(messages, undefined, MAIN)
    expect(getClippedIds().size).toBe(0)
    expect(result.reliefStarved).toBe(true)
    expect(getCurrentTurnPrefixRewrites()).toEqual([
      expect.stringMatching(/^relief starved \(~\d+k short, window lane\)$/),
    ])
  })

  test('starved with nothing clearable at all still reports it; under the trigger it does not', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    // Two huge results, both inside the protected last 2 messages.
    mockSizeState.effectiveWindow = 5_000
    const over = await microcompactMessages(buildHeavyHistory(2, 20_000), undefined, MAIN)
    expect(over.reliefStarved).toBe(true)
    mockSizeState.effectiveWindow = 100_000
    const under = await microcompactMessages(buildHeavyHistory(2, 100), undefined, MAIN)
    expect(under.reliefStarved).toBeUndefined()
  })

  test('a clip that frees one band is not starved', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds } = await import('src/agent/compact/stableStubState.js')
    mockSizeState.effectiveWindow = 40_000
    const result = await microcompactMessages(buildHeavyHistory(24, 5_000), undefined, MAIN)
    expect(getClippedIds().size).toBeGreaterThan(0)
    expect(result.reliefStarved).toBeUndefined()
  })

  test('CLAUDIN_SUBAGENT_RELIEF_TRIGGER caps a sub-agent lane, never the main thread', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds, resetClippedIds } = await import('src/agent/compact/stableStubState.js')
    const saved = process.env.CLAUDIN_SUBAGENT_RELIEF_TRIGGER
    process.env.CLAUDIN_SUBAGENT_RELIEF_TRIGGER = '10000'
    try {
      // ~25-30k estimated tokens under a 100k window: far below its 75k lane.
      const messages = buildHeavyHistory(20, 5_000)
      await microcompactMessages(messages, undefined, MAIN)
      expect(getClippedIds().size).toBe(0)
      resetClippedIds()
      const subagent = { agentId: 'a-1', options: { tools: [] } } as unknown as ToolUseContext
      await microcompactMessages(messages, subagent, 'agent:builtin:Code' as never)
      expect(getClippedIds().size).toBeGreaterThan(0)
    } finally {
      if (saved === undefined) delete process.env.CLAUDIN_SUBAGENT_RELIEF_TRIGGER
      else process.env.CLAUDIN_SUBAGENT_RELIEF_TRIGGER = saved
    }
  })

  // A fork replays the parent's history — same tool_use ids, same registry
  // key — so its clip would stub the PARENT's next request, unannounced.
  test('a fork never clips; the main thread and a fresh sub-agent still do', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds, resetClippedIds } = await import('src/agent/compact/stableStubState.js')
    mockSizeState.effectiveWindow = 40_000
    const messages = buildHeavyHistory(24, 5_000)
    const fork = { agentId: 'f-1', options: { tools: [] } } as unknown as ToolUseContext
    for (const source of ['extract_memories', 'auto_dream', 'speculation', 'agent:builtin:fork']) {
      resetClippedIds()
      await microcompactMessages(messages, fork, source as never)
      expect({ source, clipped: getClippedIds().size }).toEqual({ source, clipped: 0 })
    }
    resetClippedIds()
    await microcompactMessages(messages, undefined, MAIN)
    expect(getClippedIds().size).toBeGreaterThan(0)
    for (const source of ['sdk', 'agent:builtin:Code']) {
      resetClippedIds()
      await microcompactMessages(messages, fork, source as never)
      expect({ source, clipped: getClippedIds().size > 0 }).toEqual({ source, clipped: true })
    }
  })

  // feature() reads false under bun test, so the notify behind it never runs
  // here; the wiring is pinned on the source. A sub-agent's detector state
  // lives under its agentId, so the announcement has to carry it.
  test("the relief clip announces the drop under the agent's own key", async () => {
    const { readFileSync } = await import('fs')
    const source = readFileSync(`${import.meta.dir}/microCompact.ts`, 'utf8')
    expect(source).toContain('notifyCacheDeletion(querySource, toolUseContext?.agentId, reason)')
  })

  // `-p` and the SDK run the main loop as 'sdk': its clipped set is the
  // session's, and a `-p --resume` re-sent it in full without the entry.
  test('a relief clip writes the clipped set to the transcript, in an SDK session too', async () => {
    const { microcompactMessages } = await import('src/agent/compact/microCompact.js')
    const { getClippedIds, resetClippedIds } = await import('src/agent/compact/stableStubState.js')
    const { existsSync, mkdtempSync, readFileSync, rmSync } = await import('fs')
    const { tmpdir } = await import('os')
    const { join } = await import('path')
    const { randomUUID } = await import('crypto')
    const { getSessionId, switchSession } = await import('src/platform/bootstrap/state.js')
    const { resetProjectForTesting, setSessionFileForTesting } = await import('src/sessions/persistence/project.js')
    const { asSessionId } = await import('src/shared/types/ids.js')
    const saved = { node: process.env.NODE_ENV, persist: process.env.TEST_ENABLE_SESSION_PERSISTENCE }
    const originalSession = getSessionId()
    const dir = mkdtempSync(join(tmpdir(), 'relief-clip-state-'))
    try {
      process.env.NODE_ENV = 'test'
      process.env.TEST_ENABLE_SESSION_PERSISTENCE = '1'
      mockSizeState.effectiveWindow = 40_000
      for (const source of [MAIN, 'sdk']) {
        resetProjectForTesting()
        const sid = randomUUID()
        switchSession(asSessionId(sid), dir)
        const path = join(dir, `${sid}.jsonl`)
        setSessionFileForTesting(path)
        resetClippedIds()

        await microcompactMessages(buildHeavyHistory(24, 5_000), undefined, source as never)

        const written = (existsSync(path) ? readFileSync(path, 'utf8') : '')
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line) as { type: string; resultIds?: string[] })
          .filter(entry => entry.type === 'clip-state')
        expect({ source, written: written.at(-1)?.resultIds?.length }).toEqual({
          source,
          written: getClippedIds().size,
        })
      }
    } finally {
      switchSession(originalSession)
      if (saved.node === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = saved.node
      if (saved.persist === undefined) delete process.env.TEST_ENABLE_SESSION_PERSISTENCE
      else process.env.TEST_ENABLE_SESSION_PERSISTENCE = saved.persist
      resetProjectForTesting()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

afterAll(() => {
  mock.module('./autoCompact.js', () => realAutoCompact)
  mock.module('src/providers/model/model.js', () => realModel)
})
