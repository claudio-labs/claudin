/**
 * Cover suite for startPendingToolUseSummary (pendingToolUseSummary.ts): the
 * summary a finished tool batch starts, which the loop yields one iteration
 * later. The switch is the real one — CLAUDIN_EMIT_TOOL_USE_SUMMARIES read by
 * buildQueryConfig — and the only stub is the model boundary,
 * generateToolUseSummary, which would call Haiku.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import { createAttachmentMessage } from 'src/agent/attachments/attachments.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { buildQueryConfig } from 'src/agent/query/config.js'
import { startPendingToolUseSummary } from 'src/agent/query/pendingToolUseSummary.js'
import * as generator from 'src/agent/toolUseSummary/toolUseSummaryGenerator.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  UserMessage,
} from 'src/shared/types/message.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

const EMIT_ENV = 'CLAUDIN_EMIT_TOOL_USE_SUMMARIES'
let savedEmit: string | undefined
const spies: Array<{ mockRestore: () => void }> = []

beforeEach(() => {
  savedEmit = process.env[EMIT_ENV]
  process.env[EMIT_ENV] = '1'
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  if (savedEmit === undefined) delete process.env[EMIT_ENV]
  else process.env[EMIT_ENV] = savedEmit
})

type GenerateParams = generator.GenerateToolUseSummaryParams

/** Stubs the Haiku call; returns the params of every call it received. */
function stubModel(answer: (params: GenerateParams) => Promise<string | null>): GenerateParams[] {
  const calls: GenerateParams[] = []
  const spy = spyOn(generator, 'generateToolUseSummary').mockImplementation(params => {
    calls.push(params)
    return answer(params)
  })
  spies.push(spy)
  return calls
}

function contextWith(opts: { agentId?: string; aborted?: boolean } = {}): ToolUseContext {
  const abortController = new AbortController()
  if (opts.aborted) abortController.abort()
  return { abortController, agentId: opts.agentId } as unknown as ToolUseContext
}

function toolUse(id: string, name: string, input: Record<string, unknown> = {}): ToolUseBlock {
  return { type: 'tool_use', id, name, input } as ToolUseBlock
}

function textBlock(text: string): BetaContentBlock {
  return { type: 'text', text, citations: null }
}

function assistantWith(...blocks: BetaContentBlock[]): AssistantMessage {
  return createAssistantMessage({ content: blocks })
}

/** A user message carrying one tool_result per [id, content] pair (no content when undefined). */
function resultsFor(...pairs: Array<[string, string | undefined]>): UserMessage {
  return createUserMessage({
    content: pairs.map(([id, content]) =>
      content === undefined
        ? { type: 'tool_result' as const, tool_use_id: id }
        : { type: 'tool_result' as const, tool_use_id: id, content },
    ),
  })
}

function start(
  over: {
    toolUseBlocks?: ToolUseBlock[]
    assistantMessages?: AssistantMessage[]
    toolResults?: (UserMessage | AttachmentMessage)[]
    toolUseContext?: ToolUseContext
  } = {},
) {
  return startPendingToolUseSummary({
    config: buildQueryConfig(),
    toolUseBlocks: over.toolUseBlocks ?? [toolUse('toolu_1', 'Read', { file_path: 'a.ts' })],
    assistantMessages: over.assistantMessages ?? [],
    toolResults: over.toolResults ?? [],
    toolUseContext: over.toolUseContext ?? contextWith(),
  })
}

describe('whether a summary is started', () => {
  test('switch off: nothing is started and the model is not called', () => {
    delete process.env[EMIT_ENV]
    const calls = stubModel(async () => 'unused')
    expect(start()).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  test('switch on, main thread, tools ran: the model is asked once', async () => {
    const calls = stubModel(async () => 'Read a.ts')
    const pending = start()
    expect(pending).toBeInstanceOf(Promise)
    await pending
    expect(calls).toHaveLength(1)
  })

  test('no tool_use in the batch: nothing is started', () => {
    const calls = stubModel(async () => 'unused')
    expect(start({ toolUseBlocks: [] })).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  test('the turn was aborted: nothing is started', () => {
    const calls = stubModel(async () => 'unused')
    expect(start({ toolUseContext: contextWith({ aborted: true }) })).toBeUndefined()
    expect(calls).toHaveLength(0)
  })

  test('a subagent never starts one', () => {
    const calls = stubModel(async () => 'unused')
    expect(start({ toolUseContext: contextWith({ agentId: 'agent-1' }) })).toBeUndefined()
    expect(calls).toHaveLength(0)
  })
})

describe('the request the model gets', () => {
  test('each tool_use, in batch order, with its own result found across messages', async () => {
    const calls = stubModel(async () => null)
    await start({
      toolUseBlocks: [
        toolUse('toolu_1', 'Read', { file_path: 'a.ts' }),
        toolUse('toolu_2', 'Grep', { pattern: 'x' }),
      ],
      // Results arrive in the other order, one message each.
      toolResults: [resultsFor(['toolu_2', 'grep out']), resultsFor(['toolu_1', 'read out'])],
    })
    expect(calls[0]!.tools).toEqual([
      { name: 'Read', input: { file_path: 'a.ts' }, output: 'read out' },
      { name: 'Grep', input: { pattern: 'x' }, output: 'grep out' },
    ])
  })

  test('two results in one message: each tool_use takes its own block', async () => {
    const calls = stubModel(async () => null)
    await start({
      toolUseBlocks: [toolUse('toolu_1', 'Read'), toolUse('toolu_2', 'Grep')],
      toolResults: [resultsFor(['toolu_2', 'grep out'], ['toolu_1', 'read out'])],
    })
    expect(calls[0]!.tools.map(t => t.output)).toEqual(['read out', 'grep out'])
  })

  test('a tool_use with no result, or a result with no content, reports output null', async () => {
    const calls = stubModel(async () => null)
    await start({
      toolUseBlocks: [toolUse('toolu_1', 'Read'), toolUse('toolu_2', 'Grep')],
      toolResults: [resultsFor(['toolu_2', undefined])],
    })
    expect(calls[0]!.tools.map(t => t.output)).toEqual([null, null])
  })

  test('attachments and plain-text user messages are passed over, not taken as results', async () => {
    const calls = stubModel(async () => null)
    await start({
      toolResults: [
        createAttachmentMessage({ type: 'diagnostics', files: [], isNew: true }),
        createUserMessage({ content: 'toolu_1 said hello' }),
        resultsFor(['toolu_1', 'read out']),
      ],
    })
    expect(calls[0]!.tools[0]!.output).toBe('read out')
  })

  test('the context line is the last text block of the last assistant message', async () => {
    const calls = stubModel(async () => null)
    await start({
      assistantMessages: [
        assistantWith(textBlock('an earlier message')),
        assistantWith(textBlock('first'), textBlock('second')),
      ],
    })
    expect(calls[0]!.lastAssistantText).toBe('second')
  })

  test('the last assistant message has no text: no context line, even if an earlier one did', async () => {
    const calls = stubModel(async () => null)
    await start({
      assistantMessages: [
        assistantWith(textBlock('an earlier message')),
        assistantWith(toolUse('toolu_1', 'Read') as unknown as BetaContentBlock),
      ],
    })
    expect(calls[0]!.lastAssistantText).toBeUndefined()
  })

  test('no assistant message: no context line', async () => {
    const calls = stubModel(async () => null)
    await start({ assistantMessages: [] })
    expect(calls[0]!.lastAssistantText).toBeUndefined()
  })

  test("the request rides the turn's abort signal", async () => {
    const calls = stubModel(async () => null)
    const toolUseContext = contextWith()
    await start({ toolUseContext })
    expect(calls[0]!.signal).toBe(toolUseContext.abortController.signal)
  })
})

describe('what the pending summary resolves to', () => {
  test('a label becomes a tool_use_summary message naming every tool_use of the batch', async () => {
    stubModel(async () => 'Read a.ts, grepped x')
    const message = await start({
      toolUseBlocks: [toolUse('toolu_1', 'Read'), toolUse('toolu_2', 'Grep')],
    })
    expect(message).toMatchObject({
      type: 'tool_use_summary',
      summary: 'Read a.ts, grepped x',
      precedingToolUseIds: ['toolu_1', 'toolu_2'],
    })
    expect(typeof message?.uuid).toBe('string')
  })

  test('no label from the model resolves to null', async () => {
    stubModel(async () => null)
    expect(await start()).toBeNull()
  })

  test('an empty label resolves to null', async () => {
    stubModel(async () => '')
    expect(await start()).toBeNull()
  })

  test('a failed model call resolves to null instead of rejecting', async () => {
    stubModel(async () => {
      throw new Error('haiku unreachable')
    })
    expect(await start()).toBeNull()
  })
})
