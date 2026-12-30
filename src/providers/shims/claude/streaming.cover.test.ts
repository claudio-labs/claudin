// Cover for claude/streaming.ts, written ahead of its split into
// streamParams / streamIdleWatchdog / lspDefer / streamUsage siblings. Pins
// what queryModel does with a stream that succeeds: every SSE event re-yielded,
// one assistant message per completed block, the message_delta write-back,
// the usage it bills, the request it builds (paramsFromContext: thinking,
// temperature, betas, effort, structured output, fast mode, cache-diagnosis,
// tool search and the LSP defer latch), and what it leaves behind (the main
// chain's request id, the keep-alive). Failure paths — retries, the
// streaming retry, the non-streaming fallback, the idle watchdog and user
// aborts — are in streaming.failures.cover.test.ts.
//
// Everything goes through the exported entry points (queryModel,
// queryModelWithStreaming, and the usage helpers through the claude.ts
// barrel), never through internals, so the split can move code freely. The
// network boundary is __testutils__/fakeAnthropicStream.ts: a fake client
// behind getCachedAnthropicClient that answers with the SDK's own Stream.
//
// Not reachable here: the `feature()`-gated blocks (TRANSCRIPT_CLASSIFIER's
// AFK header, PROMPT_CACHE_BREAK_DETECTION's recordings, CONNECTOR_TEXT
// deltas) — every flag reads false under bun test; the Bedrock
// inference-profile lookup, which would call AWS; and the global-cache push
// of the prompt-caching-scope beta, which getMergedBetas has always made
// already. queryModelWithStreaming is driven once, with the VCR's fixture
// root in a temp dir: under NODE_ENV=test it records cassettes, and without
// CLAUDIN_TEST_FIXTURES_ROOT it would write them into the repo.
import { describe, expect, spyOn, test } from 'bun:test'
import { _isArmedForTesting } from 'src/agent/cache/anthropic/keepAlive.js'
import { runWithAgentContext } from 'src/agent/coordinator/agentContext.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import {
  getFastModeHeaderLatched,
  getIsInteractive,
  getLastMainRequestId,
  getThinkingClearLatched,
  getTotalCostUSD,
  isLspDeferLatched,
  setIsInteractive,
  setLastApiCompletionTimestamp,
} from 'src/platform/bootstrap/state.js'
import * as lspManager from 'src/platform/lsp/manager.js'
import { accumulateUsage, cleanupStream, updateUsage } from 'src/providers/shims/claude.js'
import { queryModel, queryModelWithStreaming } from 'src/providers/shims/claude/streaming.js'
import { calculateUSDCost } from 'src/providers/usage/modelCost.js'
import { getFastModeUnavailableReason } from 'src/providers/fastMode.js'
import { getGlobalConfig, saveGlobalConfig } from 'src/platform/config/config.js'
import { setActiveProviderProfile } from 'src/providers/presets/providerProfiles.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import { clearBetasCaches } from 'src/providers/transport/betas.js'
import {
  CACHE_DIAGNOSIS_BETA_HEADER,
  CONTEXT_1M_BETA_HEADER,
  EXTENDED_CACHE_TTL_BETA_HEADER,
  FAST_MODE_BETA_HEADER,
  STRUCTURED_OUTPUTS_BETA_HEADER,
  THINKING_DISPLAY_UPDATES_BETA_HEADER,
  TOOL_SEARCH_BETA_HEADER_1P,
  TOOL_SEARCH_BETA_HEADER_3P,
} from 'src/shared/constants/betas.js'
import { EMPTY_USAGE, type NonNullableUsage } from 'src/providers/transport/logging.js'
import type { Message } from 'src/shared/types/message.js'
import type { Tool, Tools } from 'src/tools/Tool.js'
import { ToolSearchTool } from 'src/tools/ToolSearchTool/ToolSearchTool.js'
import {
  COVER_MODEL,
  SYSTEM,
  assistants,
  blockDelta,
  blockStart,
  blockStop,
  clientRequests,
  createCalls,
  drive,
  harnessTempDir,
  messageDelta,
  messageStart,
  messageStop,
  pinProvider,
  queryOptions,
  script,
  sentParams,
  streamControllers,
  streamEventTypes,
  streamOf,
  textBlock,
  textReply,
  useStreamingHarness,
  userTurn,
  type Run,
} from 'src/providers/shims/claude/__testutils__/fakeAnthropicStream.js'
import type { Options } from 'src/providers/shims/claude/types.js'
import type { ThinkingConfig } from 'src/agent/context/thinking.js'

useStreamingHarness()

const DISABLED: ThinkingConfig = { type: 'disabled' }
const CACHE_ANNOTATIONS_RE = /^\[CACHE-ANNOTATIONS\] system\[\d\]:ttl=1h/
const MAX_TOKENS_RE = /exceeded the 64000 output token maximum/
const CONTEXT_WINDOW_RE = /reached its context window limit/
const USAGE_POLICY_RE = /violate our Usage Policy/
const UUID_RE = /^[0-9a-f-]{36}$/
const DEFERRED_LIST_RE = /^<available-deferred-tools>\nmcp__streaming_cover__lookup\n<\/available-deferred-tools>$/

function run(
  options: Partial<Options> = {},
  extra: { messages?: Message[]; thinking?: ThinkingConfig; tools?: Tools; signal?: AbortSignal } = {},
): Promise<Run> {
  return drive(
    queryModel(
      extra.messages ?? userTurn(),
      SYSTEM,
      extra.thinking ?? DISABLED,
      extra.tools ?? [],
      extra.signal ?? new AbortController().signal,
      queryOptions(options),
    ),
  )
}

function text(run: Run, i = 0): string {
  const block = assistants(run)[i]?.message.content[0]
  return block?.type === 'text' ? block.text : `<no text block at ${i}>`
}

function betas(i = 0): string[] {
  return (sentParams(i).betas as string[] | undefined) ?? []
}

function toolNames(i = 0): string[] {
  return (sentParams(i).tools as { name: string }[]).map(t => t.name)
}

function sentTool(name: string, i = 0): Record<string, unknown> | undefined {
  return (sentParams(i).tools as Record<string, unknown>[]).find(t => t.name === name)
}

// A deferrable MCP tool and an LSP-backed tool, built on a real tool so every
// field toolToAPISchema and the renderer read is there.
const mcpTool: Tool = {
  ...ToolSearchTool,
  name: 'mcp__streaming_cover__lookup',
  isMcp: true,
  prompt: async () => 'Look a record up.',
}
const lspTool: Tool = {
  ...ToolSearchTool,
  name: 'StreamingCoverLsp',
  isLsp: true,
  prompt: async () => 'Ask the language server.',
}

describe('queryModel — a reply that streams through', () => {
  test('every SSE event is re-yielded in order, ttftMs only on message_start', async () => {
    script(streamOf(textReply('hi'), { requestId: 'req_1' }))
    const r = await run()

    expect(r.error).toBeUndefined()
    expect(streamEventTypes(r)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ])
    const withTtft = r.yielded.filter(y => y.type === 'stream_event' && 'ttftMs' in y)
    expect(withTtft).toHaveLength(1)
    expect((withTtft[0] as { event: { type: string } }).event.type).toBe('message_start')
  })

  test('a block becomes one assistant message, built from the deltas and not the start text', async () => {
    script(streamOf([messageStart(), ...textBlock(0, 'Hel', 'lo'), messageDelta('end_turn'), messageStop()], { requestId: 'req_2' }))
    const r = await run()

    const msgs = assistants(r)
    expect(msgs).toHaveLength(1)
    expect(text(r)).toBe('Hello')
    expect(msgs[0]!.requestId).toBe('req_2')
    expect(msgs[0]!.message.id).toBe('msg_cover')
    // The assistant message is yielded at content_block_stop, just before that
    // event is re-yielded and before message_delta.
    const order = r.yielded.map(y => (y.type === 'stream_event' ? (y.event as { type: string }).type : y.type))
    expect(order.indexOf('assistant')).toBe(order.indexOf('content_block_stop') - 1)
    expect(order.indexOf('assistant')).toBeLessThan(order.indexOf('message_delta'))
  })

  test('no request id on the stream leaves requestId unset', async () => {
    script(streamOf(textReply('x')))
    const r = await run()
    expect(assistants(r)[0]!.requestId).toBeUndefined()
  })

  test('message_delta writes the final usage and stop_reason onto the last message', async () => {
    script(
      streamOf([
        messageStart({ usage: { input_tokens: 120, cache_creation_input_tokens: 30, cache_read_input_tokens: 400, output_tokens: 1 } }),
        ...textBlock(0, 'a'),
        ...textBlock(1, 'b'),
        // A delta reports 0 for the input fields: they keep message_start's values.
        messageDelta('end_turn', {
          input_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          output_tokens: 77,
          output_tokens_details: { thinking_tokens: 11 },
          server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
          cache_creation: { ephemeral_1h_input_tokens: 30, ephemeral_5m_input_tokens: 0 },
        }),
        messageStop(),
      ]),
    )
    const r = await run()

    const [first, last] = assistants(r)
    // Only the LAST message is written back; the first keeps message_start's.
    expect(first!.message.stop_reason).toBeNull()
    expect(first!.message.usage.output_tokens).toBe(1)
    expect(last!.message.stop_reason).toBe('end_turn')
    expect(last!.message.usage).toMatchObject({
      input_tokens: 120,
      cache_creation_input_tokens: 30,
      cache_read_input_tokens: 400,
      output_tokens: 77,
      output_tokens_details: { thinking_tokens: 11 },
      server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
      cache_creation: { ephemeral_1h_input_tokens: 30, ephemeral_5m_input_tokens: 0 },
      fallback_credit: null,
    })
  })

  test('server-side context edits on message_delta land on the last message', async () => {
    const applied = {
      applied_edits: [{ type: 'clear_tool_uses_20250919', cleared_tool_uses: 3, cleared_input_tokens: 9000 }],
    }
    script(streamOf([messageStart(), ...textBlock(0, 'ok'), messageDelta('end_turn', {}, { extra: { context_management: applied } }), messageStop()]))
    const r = await run()
    expect(assistants(r)[0]!.message.context_management).toEqual(applied)
  })

  test('the usage on message_delta is billed to the session once', async () => {
    const before = getTotalCostUSD()
    script(streamOf(textReply('bill me', { usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }, deltaUsage: { output_tokens: 500 } })))
    const r = await run()
    const billed = getTotalCostUSD() - before
    expect(billed).toBeGreaterThan(0)
    expect(billed).toBeCloseTo(calculateUSDCost(COVER_MODEL, assistants(r)[0]!.message.usage as never), 10)
  })

  test('thinking accumulates its text and signature; tool_use its input JSON', async () => {
    script(
      streamOf([
        messageStart(),
        blockStart(0, { type: 'thinking', thinking: 'ignored', signature: 'ignored' }),
        blockDelta(0, { type: 'thinking_delta', thinking: 'Let me ' }),
        blockDelta(0, { type: 'thinking_delta', thinking: 'think.' }),
        blockDelta(0, { type: 'signature_delta', signature: 'sig-abc' }),
        blockStop(0),
        blockStart(1, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: {} }),
        blockDelta(1, { type: 'input_json_delta', partial_json: '{"file_path":' }),
        blockDelta(1, { type: 'input_json_delta', partial_json: '"/tmp/a.ts"}' }),
        blockStop(1),
        messageDelta('tool_use'),
        messageStop(),
      ]),
    )
    const r = await run()

    const [thinking, toolUse] = assistants(r).map(m => m.message.content[0])
    expect(thinking).toEqual({ type: 'thinking', thinking: 'Let me think.', signature: 'sig-abc' })
    expect(toolUse).toMatchObject({ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/tmp/a.ts' } })
    expect(assistants(r)[1]!.message.stop_reason).toBe('tool_use')
  })

  test('a thinking block whose signature never arrives keeps an empty signature', async () => {
    script(
      streamOf([
        messageStart(),
        blockStart(0, { type: 'thinking', thinking: '' }),
        blockDelta(0, { type: 'thinking_delta', thinking: 'hmm' }),
        blockStop(0),
        ...textBlock(1, 'answer'),
        messageDelta('end_turn'),
        messageStop(),
      ]),
    )
    const r = await run()
    expect(assistants(r)[0]!.message.content[0]).toEqual({ type: 'thinking', thinking: 'hmm', signature: '' })
  })

  test('server_tool_use accumulates input too; other block types pass through as sent', async () => {
    script(
      streamOf([
        messageStart(),
        blockStart(0, { type: 'server_tool_use', id: 'srvtoolu_1', name: 'advisor', input: {} }),
        blockDelta(0, { type: 'input_json_delta', partial_json: '{}' }),
        blockStop(0),
        blockStart(1, { type: 'advisor_tool_result', tool_use_id: 'srvtoolu_1', content: { type: 'advisor_result', text: 'advice' } }),
        blockStop(1),
        blockStart(2, { type: 'redacted_thinking', data: 'opaque' }),
        blockStop(2),
        ...textBlock(3, 'done'),
        messageDelta('end_turn'),
        messageStop(),
      ]),
    )
    const r = await run()
    const blocks = assistants(r).map(m => m.message.content[0] as unknown as Record<string, unknown>)
    expect(blocks.map(b => b.type)).toEqual(['server_tool_use', 'advisor_tool_result', 'redacted_thinking', 'text'])
    expect(blocks[0]).toMatchObject({ id: 'srvtoolu_1', name: 'advisor' })
    expect(blocks[1]).toMatchObject({ tool_use_id: 'srvtoolu_1' })
    expect(blocks[2]).toEqual({ type: 'redacted_thinking', data: 'opaque' })
  })

  test('a citations_delta is ignored', async () => {
    script(
      streamOf([
        messageStart(),
        blockStart(0, { type: 'text', text: '', citations: null }),
        blockDelta(0, { type: 'text_delta', text: 'cited' }),
        blockDelta(0, { type: 'citations_delta', citation: { type: 'char_location', cited_text: 'x' } }),
        blockStop(0),
        messageDelta('end_turn'),
        messageStop(),
      ]),
    )
    const r = await run()
    expect(text(r)).toBe('cited')
  })
})

describe('queryModel — stop reasons that become messages', () => {
  test('max_tokens yields an API error naming the max_tokens that was sent', async () => {
    script(streamOf(textReply('cut', { stopReason: 'max_tokens' })))
    const r = await run()
    const msgs = assistants(r)
    expect(msgs).toHaveLength(2)
    expect(msgs[1]!.isApiErrorMessage).toBe(true)
    expect(msgs[1]!.error).toBe('max_output_tokens')
    expect(text(r, 1)).toMatch(MAX_TOKENS_RE)
  })

  test('model_context_window_exceeded reuses the max_output_tokens recovery', async () => {
    script(streamOf(textReply('cut', { stopReason: 'model_context_window_exceeded' })))
    const r = await run()
    const msgs = assistants(r)
    expect(msgs).toHaveLength(2)
    expect(msgs[1]!.error).toBe('max_output_tokens')
    expect(text(r, 1)).toMatch(CONTEXT_WINDOW_RE)
  })

  test('refusal yields the usage-policy message, with the reason the API gave', async () => {
    script(streamOf([messageStart(), ...textBlock(0, 'no'), messageDelta('refusal', {}, { delta: { stop_details: { type: 'refusal', category: 'cyber', explanation: 'flagged' } } }), messageStop()]))
    const r = await run()
    const msgs = assistants(r)
    expect(msgs).toHaveLength(2)
    expect(text(r, 1)).toMatch(USAGE_POLICY_RE)
    expect(text(r, 1)).toContain('Reason from provider: flagged')
  })

  test('end_turn yields nothing beyond the blocks', async () => {
    script(streamOf(textReply('fine')))
    const r = await run()
    expect(assistants(r)).toHaveLength(1)
  })
})

describe('queryModel — what it leaves behind', () => {
  test('the main thread records its request id as the chain head', async () => {
    script(streamOf(textReply('x'), { requestId: 'req_main_head' }))
    await run({ querySource: 'repl_main_thread' })
    expect(getLastMainRequestId()).toBe('req_main_head')

    script(streamOf(textReply('x'), { requestId: 'req_sdk_head' }))
    await run({ querySource: 'sdk' })
    expect(getLastMainRequestId()).toBe('req_sdk_head')
  })

  test('a subagent source, or the main source inside an agent context, does not', async () => {
    script(streamOf(textReply('x'), { requestId: 'req_before' }))
    await run({ querySource: 'repl_main_thread' })

    script(streamOf(textReply('x'), { requestId: 'req_subagent' }))
    await run({ querySource: 'agent:custom', agentId: 'agent-cover-1' as never })
    expect(getLastMainRequestId()).toBe('req_before')

    script(streamOf(textReply('x'), { requestId: 'req_backgrounded' }))
    await runWithAgentContext({ agentId: 'bg-1', agentType: 'subagent' }, () => run({ querySource: 'repl_main_thread' }))
    expect(getLastMainRequestId()).toBe('req_before')
  })

  test('an agentic request on the 5m tier arms the keep-alive under its agent id', async () => {
    script(streamOf(textReply('x')))
    await run({ querySource: 'agent:custom', agentId: 'agent-keepalive' as never })
    expect(_isArmedForTesting('agent-keepalive')).toBe(true)
  })

  test('no keep-alive for the 1h main thread, a non-agentic source, or with CLAUDIN_CACHE_KEEPALIVE=0', async () => {
    script(streamOf(textReply('x')))
    await run({ querySource: 'repl_main_thread' })
    expect(_isArmedForTesting('main')).toBe(false)

    script(streamOf(textReply('x')))
    await run({ querySource: 'web_search_tool', agentId: 'agent-side' as never })
    expect(_isArmedForTesting('agent-side')).toBe(false)

    process.env.CLAUDIN_CACHE_KEEPALIVE = '0'
    script(streamOf(textReply('x')))
    await run({ querySource: 'agent:custom', agentId: 'agent-off' as never })
    expect(_isArmedForTesting('agent-off')).toBe(false)
  })

  test('the client is asked for without SDK retries, for the model, source and fetch override', async () => {
    const fetchOverride = (async () => new Response(null)) as unknown as typeof fetch
    script(streamOf(textReply('x')))
    await run({ fetchOverride, querySource: 'sdk' })
    expect(clientRequests).toHaveLength(1)
    expect(clientRequests[0]).toMatchObject({ maxRetries: 0, model: COVER_MODEL, source: 'sdk' })
    expect(clientRequests[0]!.fetchOverride).toBe(fetchOverride)
  })

  test('first-party requests carry an x-client-request-id; a proxy base URL does not', async () => {
    script(streamOf(textReply('x')))
    await run()
    expect(createCalls[0]!.options.headers?.['x-client-request-id']).toMatch(UUID_RE)

    pinProvider('proxy')
    script(streamOf(textReply('x')))
    await run()
    expect(createCalls[1]!.options.headers).toBeUndefined()
    expect(createCalls[1]!.options.signal).toBeInstanceOf(AbortSignal)
  })
})

describe('paramsFromContext — the request it sends', () => {
  test('thinking off: no thinking, temperature 1 or the override, streaming body', async () => {
    script(streamOf(textReply('x')), streamOf(textReply('x')))
    await run()
    await run({ temperatureOverride: 0.2 })
    expect(sentParams(0)).toMatchObject({ model: COVER_MODEL, stream: true, temperature: 1, max_tokens: 64000 })
    expect(sentParams(0).thinking).toBeUndefined()
    expect(sentParams(1).temperature).toBe(0.2)
  })

  test('system before messages in the body, system blocks after the attribution header', async () => {
    script(streamOf(textReply('x')))
    await run()
    const keys = Object.keys(sentParams())
    expect(keys.indexOf('system')).toBeLessThan(keys.indexOf('messages'))
    const system = sentParams().system as { text: string }[]
    expect(system.at(-1)!.text).toBe('You are the cover harness.')
    expect(system[0]!.text.startsWith('x-anthropic-billing-header:')).toBe(true)
  })

  test('adaptive thinking on a model that supports it, with no temperature', async () => {
    script(streamOf(textReply('x')))
    await run({}, { thinking: { type: 'adaptive' } })
    expect(sentParams().thinking).toMatchObject({ type: 'adaptive' })
    expect(sentParams().temperature).toBeUndefined()
  })

  test('budget thinking when adaptive is opted out, capped below max_tokens', async () => {
    process.env.CLAUDIN_ENABLE_ADAPTIVE_THINKING = '0'
    script(streamOf(textReply('x')), streamOf(textReply('x')))
    await run({ maxOutputTokensOverride: 5000 }, { thinking: { type: 'enabled', budgetTokens: 3000 } })
    await run({ maxOutputTokensOverride: 2000 }, { thinking: { type: 'enabled', budgetTokens: 3000 } })
    expect(sentParams(0).thinking).toMatchObject({ type: 'enabled', budget_tokens: 3000 })
    expect(sentParams(0).max_tokens).toBe(5000)
    expect(sentParams(1).thinking).toMatchObject({ type: 'enabled', budget_tokens: 1999 })
  })

  test('budget thinking with no explicit budget takes it from /effort', async () => {
    process.env.CLAUDIN_ENABLE_ADAPTIVE_THINKING = '0'
    script(streamOf(textReply('x')))
    await run({ effortValue: 'low' }, { thinking: { type: 'enabled' } as ThinkingConfig })
    const thinking = sentParams().thinking as { type: string; budget_tokens: number }
    expect(thinking.type).toBe('enabled')
    expect(thinking.budget_tokens).toBeGreaterThan(0)
    expect(thinking.budget_tokens).toBeLessThan(64000)
  })

  test('CLAUDIN_DISABLE_THINKING turns a thinking config off and brings temperature back', async () => {
    process.env.CLAUDIN_DISABLE_THINKING = '1'
    script(streamOf(textReply('x')))
    await run({}, { thinking: { type: 'adaptive' } })
    expect(sentParams().thinking).toBeUndefined()
    expect(sentParams().temperature).toBe(1)
  })

  test('outputFormat goes into output_config with the structured-outputs beta', async () => {
    const format = { type: 'json_schema', schema: { type: 'object', properties: {} } }
    script(streamOf(textReply('x')))
    await run({ outputFormat: format as never })
    expect((sentParams().output_config as Record<string, unknown>).format).toEqual(format)
    expect(betas()).toContain(STRUCTURED_OUTPUTS_BETA_HEADER)
  })

  test('effort rides output_config; effortValue itself never reaches the native wire', async () => {
    script(streamOf(textReply('x')))
    await run({ effortValue: 'high' })
    expect(sentParams().output_config).toMatchObject({ effort: 'high' })
    expect('effortValue' in sentParams()).toBe(false)
  })

  test('toolChoice and extra tool schemas pass through', async () => {
    const extra = { name: 'web_search', type: 'web_search_20250305' }
    script(streamOf(textReply('x')))
    await run({ toolChoice: { type: 'auto' }, extraToolSchemas: [extra as never] })
    expect(sentParams().tool_choice).toEqual({ type: 'auto' })
    expect(sentParams().tools).toEqual([extra])
  })

  test('cache-diagnosis names the previous response, agentic queries only', async () => {
    const earlier = createAssistantMessage({ content: 'earlier' })
    earlier.message.id = 'msg_previous_turn'
    const history = [createUserMessage({ content: 'first' }), earlier, createUserMessage({ content: 'second' })]
    script(streamOf(textReply('x')), streamOf(textReply('x')))
    await run({}, { messages: history })
    await run({ querySource: 'web_search_tool' }, { messages: history })
    expect(sentParams(0).diagnostics).toEqual({ previous_message_id: 'msg_previous_turn' })
    expect(betas(0)).toContain(CACHE_DIAGNOSIS_BETA_HEADER)
    expect(betas(1)).not.toContain(CACHE_DIAGNOSIS_BETA_HEADER)
    expect(sentParams(1).diagnostics).toBeUndefined()
  })

  test('prompt caching off sends no cache_control on the system prompt', async () => {
    script(streamOf(textReply('x')))
    await run({ enablePromptCaching: false })
    const system = sentParams().system as Record<string, unknown>[]
    expect(system.some(b => 'cache_control' in b)).toBe(false)
  })

  test('fast mode on a supported model sends speed=fast and latches the header', async () => {
    // Fast mode is not offered to a non-interactive (SDK) session.
    const wasInteractive = getIsInteractive()
    setIsInteractive(true)
    try {
      // Precondition, so a fast-mode org state left by another suite reads
      // as that and not as a streaming.ts change.
      expect(getFastModeUnavailableReason()).toBeNull()
      script(streamOf(textReply('x')), streamOf(textReply('x')))
      await run({ fastMode: true })
      expect(sentParams(0).speed).toBe('fast')
      expect(betas(0)).toContain(FAST_MODE_BETA_HEADER)
      expect(getFastModeHeaderLatched()).toBe(true)

      // Latched: the header stays when fast mode is off, the speed does not.
      await run({ fastMode: false })
      expect(sentParams(1).speed).toBeUndefined()
      expect(betas(1)).toContain(FAST_MODE_BETA_HEADER)
    } finally {
      setIsInteractive(wasInteractive)
    }
  })

  test('no fast mode in a non-interactive session', async () => {
    script(streamOf(textReply('x')))
    await run({ fastMode: true })
    expect(sentParams().speed).toBeUndefined()
    expect(getFastModeHeaderLatched()).not.toBe(true)
  })

  test('an agentic query after an hour idle latches thinking-clear', async () => {
    setLastApiCompletionTimestamp(Date.now() - 2 * 60 * 60 * 1000)
    script(streamOf(textReply('x')))
    await run({ querySource: 'web_search_tool' })
    expect(getThinkingClearLatched()).not.toBe(true)

    script(streamOf(textReply('x')))
    setLastApiCompletionTimestamp(Date.now() - 2 * 60 * 60 * 1000)
    await run({ querySource: 'repl_main_thread' })
    expect(getThinkingClearLatched()).toBe(true)
  })

  test('a forced "updates" thinking display sends its beta with it', async () => {
    process.env.CLAUDIN_THINKING_DISPLAY = 'updates'
    script(streamOf(textReply('x')))
    await run({}, { thinking: { type: 'adaptive' } })
    expect(sentParams().thinking).toMatchObject({ type: 'adaptive', display: 'updates' })
    expect(betas()).toContain(THINKING_DISPLAY_UPDATES_BETA_HEADER)
  })

  test('any other display goes out without the updates beta', async () => {
    process.env.CLAUDIN_THINKING_DISPLAY = 'summarized'
    script(streamOf(textReply('x')))
    await run({}, { thinking: { type: 'adaptive' } })
    expect(sentParams().thinking).toMatchObject({ type: 'adaptive', display: 'summarized' })
    expect(betas()).not.toContain(THINKING_DISPLAY_UPDATES_BETA_HEADER)
  })

  test('the 1h cache tier sends the extended-TTL beta; a subagent on the 5m tier does not', async () => {
    script(streamOf(textReply('x')), streamOf(textReply('x')))
    await run({ querySource: 'repl_main_thread' })
    await run({ querySource: 'agent:custom', agentId: 'agent-5m' as never })
    expect(betas(0)).toContain(EXTENDED_CACHE_TTL_BETA_HEADER)
    expect(betas(1)).not.toContain(EXTENDED_CACHE_TTL_BETA_HEADER)
  })

  test('the Sonnet 1M experiment, latched at query start, adds the 1M context beta', async () => {
    const sonnet = 'claude-sonnet-4-6'
    script(streamOf(textReply('x')), streamOf(textReply('x')))
    await run({ model: sonnet })
    expect(betas(0)).not.toContain(CONTEXT_1M_BETA_HEADER)

    saveGlobalConfig(c => ({ ...c, clientDataCache: { ...getGlobalConfig().clientDataCache, coral_reef_sonnet: 'true' } }))
    await run({ model: sonnet })
    expect(betas(1)).toContain(CONTEXT_1M_BETA_HEADER)
  })

  test('on Bedrock the betas the body carries go into anthropic_beta, tool search included', async () => {
    pinProvider('bedrock')
    script(streamOf(textReply('x')))
    await run({}, { tools: [ToolSearchTool, mcpTool], thinking: { type: 'adaptive' } })
    expect(betas()).not.toContain(TOOL_SEARCH_BETA_HEADER_3P)
    expect(betas()).not.toContain(EXTENDED_CACHE_TTL_BETA_HEADER)
    expect(sentParams().anthropic_beta).toContain(TOOL_SEARCH_BETA_HEADER_3P)
    expect(sentTool(mcpTool.name)!.defer_loading).toBe(true)
    // No first-party request id off the first-party API.
    expect(createCalls[0]!.options.headers).toBeUndefined()
  })

  test('a /provider switch in the same process sends the new provider\'s betas', async () => {
    // What a process that starts on Bedrock sends.
    pinProvider('bedrock')
    script(streamOf(textReply('x')), streamOf(textReply('x')), streamOf(textReply('x')))
    await run()
    // A process on the first-party API that also has the Bedrock profile...
    const bedrockProfile = getGlobalConfig().providerProfiles![0]!
    saveGlobalConfig(c => ({
      ...c,
      providerProfiles: [
        { id: 'p-switch-anthropic', name: 'Switch anthropic', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: COVER_MODEL },
        bedrockProfile,
      ],
      activeProviderProfileId: 'p-switch-anthropic',
    }))
    clearBetasCaches()
    invalidateActiveProviderCache()
    await run()
    expect(betas(1)).not.toEqual(betas(0))
    // ...switched to it the way /provider does: one config save, nothing else.
    expect(setActiveProviderProfile(bedrockProfile.id)).not.toBeNull()
    await run()
    expect(betas(2)).toEqual(betas(0))
  })

  test('CLAUDIN_DUMP_CACHE_ANNOTATIONS=1 writes where every cache_control landed', async () => {
    process.env.CLAUDIN_DUMP_CACHE_ANNOTATIONS = '1'
    const lines: string[] = []
    const write = spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      lines.push(String(chunk))
      return true
    }) as typeof process.stderr.write)
    try {
      script(streamOf(textReply('x')))
      await run({ extraToolSchemas: [{ name: 'cached_tool', type: 'custom', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral', ttl: '1h' } } as never] })
    } finally {
      write.mockRestore()
    }
    const dump = lines.find(l => l.startsWith('[CACHE-ANNOTATIONS]'))
    expect(dump).toBeDefined()
    expect(dump).toMatch(CACHE_ANNOTATIONS_RE)
    expect(dump).toContain('tool:cached_tool:ttl=1h')
    expect(dump).toContain('msg[0].block[0](text):ttl=1h')
  })
})

describe('tool search and the LSP defer latch', () => {
  test('without ToolSearch in the pool, every tool is sent inline', async () => {
    script(streamOf(textReply('x')))
    await run({}, { tools: [mcpTool] })
    expect(toolNames()).toEqual([mcpTool.name])
    expect(sentTool(mcpTool.name)!.defer_loading).toBeUndefined()
  })

  test('with ToolSearch, an MCP tool is sent deferred and the tool-search beta goes out', async () => {
    script(streamOf(textReply('x')))
    await run({}, { tools: [ToolSearchTool, mcpTool] })
    expect(toolNames()).toEqual(['ToolSearch', mcpTool.name])
    expect(sentTool(mcpTool.name)!.defer_loading).toBe(true)
    expect(sentTool('ToolSearch')!.defer_loading).toBeUndefined()
    expect(betas()).toContain(TOOL_SEARCH_BETA_HEADER_1P)
  })

  test('nothing to defer and no pending MCP server: ToolSearch is dropped', async () => {
    script(streamOf(textReply('x')), streamOf(textReply('x')))
    await run({}, { tools: [ToolSearchTool] })
    expect(toolNames(0)).toEqual([])
    await run({ hasPendingMcpServers: true }, { tools: [ToolSearchTool] })
    expect(toolNames(1)).toEqual(['ToolSearch'])
  })

  test('with the delta announcement off, the deferred names are prepended as a meta message', async () => {
    process.env.CLAUDIN_DEFERRED_TOOLS_DELTA = '0'
    script(streamOf(textReply('x')))
    await run({}, { tools: [ToolSearchTool, mcpTool] })
    // Prepended after rendering: its own user turn, content left a string.
    const [first, second] = sentParams().messages as { role: string; content: unknown }[]
    expect(first!.role).toBe('user')
    expect(first!.content).toMatch(DEFERRED_LIST_RE)
    expect(second!.content).toEqual([expect.objectContaining({ type: 'text', text: 'hello' })])
  })

  test('the legacy discovered-only mode sends a deferred tool once a tool_reference found it', async () => {
    process.env.CLAUDIN_DEFERRED_TOOLS_DISCOVERED_ONLY = '1'
    script(streamOf(textReply('x')), streamOf(textReply('x')))
    await run({}, { tools: [ToolSearchTool, mcpTool] })
    expect(toolNames(0)).toEqual(['ToolSearch'])

    const search = createAssistantMessage({
      content: [{ type: 'tool_use', id: 'toolu_search', name: 'ToolSearch', input: { query: 'lookup' } }] as never,
    })
    const found = createUserMessage({
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'toolu_search',
          content: [{ type: 'tool_reference', tool_name: mcpTool.name }],
        },
      ] as never,
    })
    await run({}, { tools: [ToolSearchTool, mcpTool], messages: [...userTurn(), search, found] })
    expect(toolNames(1)).toEqual(['ToolSearch', mcpTool.name])
  })

  test('an LSP tool is deferred while the LSP has not started, and stays deferred once it has', async () => {
    script(streamOf(textReply('x')), streamOf(textReply('x')))
    // The manager's state is process-wide, and an earlier suite in a full run
    // can leave it started: pin "not started" for the first request.
    const notStarted = spyOn(lspManager, 'getInitializationStatus').mockReturnValue({ status: 'not-started' })
    try {
      await run({}, { tools: [ToolSearchTool, mcpTool, lspTool] })
    } finally {
      notStarted.mockRestore()
    }
    expect(sentTool(lspTool.name)!.defer_loading).toBe(true)
    expect(isLspDeferLatched(lspTool.name)).toBe(true)

    const status = spyOn(lspManager, 'getInitializationStatus').mockReturnValue({ status: 'success' })
    try {
      await run({}, { tools: [ToolSearchTool, mcpTool, lspTool] })
    } finally {
      status.mockRestore()
    }
    expect(sentTool(lspTool.name, 1)!.defer_loading).toBe(true)
  })

  test('an LSP that is ready before the first request is never deferred nor latched', async () => {
    const status = spyOn(lspManager, 'getInitializationStatus').mockReturnValue({ status: 'success' })
    try {
      script(streamOf(textReply('x')))
      await run({}, { tools: [ToolSearchTool, mcpTool, lspTool] })
    } finally {
      status.mockRestore()
    }
    expect(sentTool(lspTool.name)!.defer_loading).toBeUndefined()
    expect(isLspDeferLatched(lspTool.name)).toBe(false)
  })

  test('a pending LSP defers too', async () => {
    const status = spyOn(lspManager, 'getInitializationStatus').mockReturnValue({ status: 'pending' })
    try {
      script(streamOf(textReply('x')))
      await run({}, { tools: [ToolSearchTool, mcpTool, lspTool] })
    } finally {
      status.mockRestore()
    }
    expect(sentTool(lspTool.name)!.defer_loading).toBe(true)
  })

  test('a non-LSP tool never consults the LSP', async () => {
    const status = spyOn(lspManager, 'getInitializationStatus')
    try {
      script(streamOf(textReply('x')))
      await run({}, { tools: [ToolSearchTool, mcpTool] })
      expect(status).not.toHaveBeenCalled()
    } finally {
      status.mockRestore()
    }
  })
})

describe('queryModelWithStreaming', () => {
  test('routes through the VCR: the first call records, an identical one replays without a request', async () => {
    process.env.CLAUDIN_TEST_FIXTURES_ROOT = harnessTempDir()
    process.env.VCR_RECORD = '1'
    const go = () =>
      drive(
        queryModelWithStreaming({
          messages: userTurn('vcr cover turn'),
          systemPrompt: SYSTEM,
          thinkingConfig: DISABLED,
          tools: [],
          signal: new AbortController().signal,
          options: queryOptions(),
        }),
      )
    script(streamOf(textReply('recorded')))
    const first = await go()
    expect(text(first)).toBe('recorded')
    expect(createCalls).toHaveLength(1)

    const second = await go()
    expect(text(second)).toBe('recorded')
    expect(createCalls).toHaveLength(1)
  })
})

describe('cleanupStream (claude.ts barrel)', () => {
  type CleanupArg = Parameters<typeof cleanupStream>[0]
  const streamWith = (controller: { signal: { aborted: boolean }; abort: () => void }): CleanupArg =>
    ({ controller }) as unknown as CleanupArg

  test('no stream is a no-op', () => {
    expect(() => cleanupStream(undefined)).not.toThrow()
  })

  test('aborts a live stream through its controller', () => {
    const controller = new AbortController()
    cleanupStream(streamWith(controller))
    expect(controller.signal.aborted).toBe(true)
  })

  test('leaves an already-aborted controller alone', () => {
    let calls = 0
    cleanupStream(streamWith({ signal: { aborted: true }, abort: () => calls++ }))
    expect(calls).toBe(0)
  })

  test('a controller that throws on abort is swallowed', () => {
    const throwing = {
      signal: { aborted: false },
      abort: () => {
        throw new Error('already closed')
      },
    }
    expect(() => cleanupStream(streamWith(throwing))).not.toThrow()
  })

  test('queryModel aborts the stream it consumed once it is done', async () => {
    script(streamOf(textReply('x')))
    await run()
    expect(streamControllers).toHaveLength(1)
    expect(streamControllers[0]!.signal.aborted).toBe(true)
  })
})

describe('usage helpers (claude.ts barrel)', () => {
  const full = (n: number): NonNullableUsage => ({
    ...EMPTY_USAGE,
    input_tokens: n,
    cache_creation_input_tokens: n,
    cache_read_input_tokens: n,
    output_tokens: n,
    output_tokens_details: { thinking_tokens: n },
    server_tool_use: { web_search_requests: n, web_fetch_requests: n },
    cache_creation: { ephemeral_1h_input_tokens: n, ephemeral_5m_input_tokens: n },
    service_tier: 'standard',
    inference_geo: `geo-${n}`,
    iterations: [],
    speed: 'standard',
  })

  test('updateUsage without a part returns a copy', () => {
    const u = full(5)
    const out = updateUsage(u, undefined)
    expect(out).toEqual(u)
    expect(out).not.toBe(u)
  })

  test('updateUsage keeps the input fields unless the part sends a positive value', () => {
    const out = updateUsage(full(5), {
      input_tokens: 0,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: 9,
      output_tokens: 7,
      server_tool_use: null,
    } as never)
    expect(out.input_tokens).toBe(5)
    expect(out.cache_creation_input_tokens).toBe(5)
    expect(out.cache_read_input_tokens).toBe(9)
    expect(out.output_tokens).toBe(7)
    expect(out.server_tool_use).toEqual({ web_search_requests: 5, web_fetch_requests: 5 })
    expect(out.output_tokens_details).toEqual({ thinking_tokens: 5 })
  })

  test('updateUsage takes the nested fields the part carries, and never its tier or geo', () => {
    const out = updateUsage(full(5), {
      input_tokens: 50,
      cache_creation_input_tokens: 60,
      cache_read_input_tokens: 70,
      output_tokens: null,
      output_tokens_details: { thinking_tokens: 8 },
      server_tool_use: { web_search_requests: 1, web_fetch_requests: 2 },
      cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 4 },
      iterations: [{ type: 'compaction' }],
      speed: 'fast',
      service_tier: 'priority',
      inference_geo: 'elsewhere',
    } as never)
    expect(out).toMatchObject({
      input_tokens: 50,
      cache_creation_input_tokens: 60,
      cache_read_input_tokens: 70,
      output_tokens: 5,
      output_tokens_details: { thinking_tokens: 8 },
      server_tool_use: { web_search_requests: 1, web_fetch_requests: 2 },
      cache_creation: { ephemeral_1h_input_tokens: 3, ephemeral_5m_input_tokens: 4 },
      iterations: [{ type: 'compaction' }],
      speed: 'fast',
      service_tier: 'standard',
      inference_geo: 'geo-5',
    })
  })

  test('accumulateUsage sums the counters and keeps the most recent tier, geo, iterations, speed', () => {
    const recent = { ...full(2), service_tier: 'priority', inference_geo: 'eu', speed: 'fast' } as NonNullableUsage
    const out = accumulateUsage(full(3), recent)
    expect(out).toEqual({
      input_tokens: 5,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 5,
      output_tokens: 5,
      output_tokens_details: { thinking_tokens: 5 },
      server_tool_use: { web_search_requests: 5, web_fetch_requests: 5 },
      service_tier: 'priority',
      cache_creation: { ephemeral_1h_input_tokens: 5, ephemeral_5m_input_tokens: 5 },
      inference_geo: 'eu',
      iterations: [],
      speed: 'fast',
    } as NonNullableUsage)
  })
})
