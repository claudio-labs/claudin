/**
 * A tool_use whose streamed input is not valid JSON.
 *
 * streaming.ts accumulates `input_json_delta.partial_json` into a string, and
 * normalizeContentFromAPI parses it at content_block_stop. A string that does
 * not parse — a response cut by the output limit mid-argument is the usual
 * one — became `{}`: the call then failed on the schema ("The required
 * parameter `commands` is missing", about an input the model did send), and a
 * tool with no required parameter simply ran with nothing.
 *
 * Harness: the real query loop with a model that builds each tool_use the way
 * streaming.ts does — the raw accumulated string through
 * normalizeContentFromAPI. Only the model is fake (loopHarness.ts's idiom).
 */
import { randomUUID } from 'crypto'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'

import { createUserMessage } from 'src/agent/messages/messages.js'
import { normalizeContentFromAPI } from 'src/agent/messages/normalize.js'
import { query } from 'src/agent/query.js'
import type { QueryDeps } from 'src/agent/query/deps.js'
import { asSystemPrompt } from 'src/agent/systemPromptType.js'
import { createFileStateCacheWithSizeLimit } from 'src/shared/fs/fileStateCache.js'
import type { AssistantMessage, Message } from 'src/shared/types/message.js'
import { getDefaultAppState } from 'src/terminal/state/AppStateStore.js'
import {
  buildTool,
  type Tool,
  type Tools,
  type ToolUseContext,
} from 'src/tools/Tool.js'

const MODEL = 'claude-opus-5-5'

/** A tool that records every input it was actually run with. */
function recordingTool(name: string, inputSchema: unknown): { tool: Tool; calls: unknown[] } {
  const calls: unknown[] = []
  const tool = buildTool({
    name,
    inputSchema,
    maxResultSizeChars: 1_000_000,
    async description() {
      return `${name} (stub)`
    },
    async prompt() {
      return `${name} (stub)`
    },
    isConcurrencySafe: () => false,
    isReadOnly: () => true,
    mapToolResultToToolResultBlockParam(data: unknown, toolUseId: string) {
      return { type: 'tool_result' as const, tool_use_id: toolUseId, content: data as never }
    },
    renderToolUseMessage: () => null,
    async call(input: unknown) {
      calls.push(input)
      return { data: `${name} ran` }
    },
  } as never) as unknown as Tool
  return { tool, calls }
}

function makeContext(tools: Tools): ToolUseContext {
  const appState = getDefaultAppState()
  return {
    options: {
      tools,
      commands: [],
      mainLoopModel: MODEL,
      thinkingConfig: { type: 'adaptive' },
      mcpClients: [],
      mcpResources: {},
      isNonInteractiveSession: false,
      agentDefinitions: { activeAgents: [], allAgents: [] },
      debug: false,
      verbose: false,
      theme: 'dark',
    },
    getAppState: () => appState,
    setAppState: () => {},
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(100),
    messages: [],
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
    nestedMemoryAttachmentTriggers: new Set<string>(),
    loadedNestedMemoryPaths: new Set<string>(),
    dynamicSkillDirTriggers: new Set<string>(),
  } as unknown as ToolUseContext
}

type Streamed = {
  name: string
  /** The tool_use id; a fresh one when left out. */
  id?: string
  /** What streaming.ts holds in `contentBlock.input` at content_block_stop: a string; an object on the non-streaming fallback. */
  input: string | Record<string, unknown>
  stopReason?: 'tool_use' | 'max_tokens'
}

type Outcome = {
  /** The tool_result the model receives for the call. */
  result: { content: string; is_error: boolean }
  /** The `input` of the tool_use as the next request re-sends it. */
  resentInput: unknown
}

/** One turn: the model emits one tool_use, the loop answers it, the model says done. */
async function runCall(streamed: Streamed, toolList: Tool[]): Promise<Outcome> {
  const tools = toolList as Tools
  const context = makeContext(tools)
  const requests: Message[][] = []
  const toolUseId = streamed.id ?? `toolu_json_${randomUUID().slice(0, 8)}`

  const callModel = async function* (
    args: Parameters<QueryDeps['callModel']>[0],
  ): AsyncGenerator<AssistantMessage> {
    requests.push([...args.messages])
    const first = requests.length === 1
    const id = `msg_json_${requests.length}`
    // streaming.ts:1132-1139 — the accumulated block through normalizeContentFromAPI.
    const content = first
      ? normalizeContentFromAPI(
          [{ type: 'tool_use', id: toolUseId, name: streamed.name, input: streamed.input }] as never,
          tools,
        )
      : [{ type: 'text', text: 'done' }]
    yield {
      type: 'assistant',
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
      requestId: id,
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model: MODEL,
        content,
        stop_reason: first ? (streamed.stopReason ?? 'tool_use') : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    } as unknown as AssistantMessage
  }

  const deps: QueryDeps = {
    callModel: callModel as unknown as QueryDeps['callModel'],
    microcompact: (async (messages: Message[]) => ({ messages })) as never,
    autocompact: (async () => ({ compactionResult: undefined })) as never,
    uuid: randomUUID,
  }

  const yielded: Message[] = []
  for await (const event of query({
    messages: [createUserMessage({ content: 'run it' })],
    systemPrompt: asSystemPrompt(['You are a test agent.']),
    userContext: {},
    systemContext: {},
    canUseTool: (async (_tool: unknown, input: unknown) => ({ behavior: 'allow', updatedInput: input })) as never,
    toolUseContext: context,
    querySource: 'repl_main_thread',
    deps,
  })) {
    yielded.push(event as Message)
  }

  type Block = { type: string; tool_use_id?: string; id?: string; content?: unknown; is_error?: boolean; input?: unknown }
  const blocksOf = (m: Message): Block[] => {
    const content = (m as { message?: { content?: unknown } }).message?.content
    return Array.isArray(content) ? (content as Block[]) : []
  }
  const all = yielded.flatMap(blocksOf)
  const toolResult = all.find(b => b.type === 'tool_result' && b.tool_use_id === toolUseId)
  if (!toolResult) throw new Error('scenario did not run: no tool_result for the call')
  const text =
    typeof toolResult.content === 'string'
      ? toolResult.content
      : (toolResult.content as Array<{ text?: string }>).map(b => b.text ?? '').join('\n')
  // What the second request carries for the tool_use (history as the loop holds it).
  const resent = (requests[1] ?? []).flatMap(blocksOf).find(b => b.type === 'tool_use' && b.id === toolUseId)
  return { result: { content: text, is_error: toolResult.is_error === true }, resentInput: resent?.input }
}

/** Git-like: one required parameter. */
const batch = () => recordingTool('Batch', z.strictObject({ commands: z.array(z.string()) }))
/** TaskList-like: nothing required. */
const ping = () => recordingTool('Ping', z.strictObject({ note: z.string().optional() }))

/** Cut mid-string, the way a response that hits the output limit ends. */
const TRUNCATED = '{"commands": ["git status", "git diff --stat", "git log --oneline -5 -- src/agent/messa'
const SAYS_INVALID_JSON_RE = /not (?:valid|well-formed|parseable) JSON|invalid JSON|malformed JSON|could not be parsed|unparse?able|JSON Parse error/i

describe('a tool_use whose streamed input is not valid JSON', () => {
  test('the text that did not parse is its own block’s: a later call with the same id runs', async () => {
    // Kept in a module map by tool_use id, the text of a block normalized and
    // never run (an aborted turn, a test's fixture) answered the next call
    // that reused the id (review of 2026-12-19).
    const { tool, calls } = batch()
    normalizeContentFromAPI([{ type: 'tool_use', id: 'toolu_reused', name: 'Batch', input: TRUNCATED }] as never, [tool] as Tools)
    const { result } = await runCall({ name: 'Batch', id: 'toolu_reused', input: '{"commands": ["git status"]}' }, [tool])
    expect(result.is_error).toBe(false)
    expect(calls).toEqual([{ commands: ['git status'] }])
  })

  test('the tool_result says the input was not valid JSON, not that a parameter is missing', async () => {
    const { tool, calls } = batch()
    const { result } = await runCall({ name: 'Batch', input: TRUNCATED }, [tool])
    expect(calls).toEqual([])
    expect(result.is_error).toBe(true)
    expect(result.content).not.toContain('The required parameter `commands` is missing')
    expect(result.content).toMatch(SAYS_INVALID_JSON_RE)
  })

  test('a tool with no required parameter is not run with `{}`', async () => {
    const { tool, calls } = ping()
    const { result } = await runCall({ name: 'Ping', input: '{"note": "remember to che' }, [tool])
    expect(calls).toEqual([])
    expect(result.is_error).toBe(true)
    expect(result.content).toMatch(SAYS_INVALID_JSON_RE)
  })

  test('it shows where the input broke, and names the output limit when the response ended on it', async () => {
    const { tool } = batch()
    const { result } = await runCall({ name: 'Batch', input: TRUNCATED, stopReason: 'max_tokens' }, [tool])
    // Where: the end of what arrived, a position, or the parser's own words.
    expect(result.content).toMatch(/src\/agent\/messa|unterminated|unexpected (?:end|eof)|position \d+|\b\d+ char/i)
    // Why, probably: the response was cut.
    expect(result.content).toMatch(/output (?:token )?(?:limit|maximum)|max_tokens|cut (?:off|short)|truncated/i)
  })

  test('a valid JSON string runs the tool with the parsed input', async () => {
    const { tool, calls } = batch()
    const { result, resentInput } = await runCall({ name: 'Batch', input: '{"commands": ["git status"]}' }, [tool])
    expect(calls).toEqual([{ commands: ['git status'] }])
    expect(result).toEqual({ content: 'Batch ran', is_error: false })
    expect(resentInput).toEqual({ commands: ['git status'] })
  })

  test('an empty input string is a call with no arguments, and still runs', async () => {
    // The API streams no input_json_delta at all for `{}`: '' must stay an empty object.
    const { tool, calls } = ping()
    const { result } = await runCall({ name: 'Ping', input: '' }, [tool])
    expect(calls).toEqual([{}])
    expect(result).toEqual({ content: 'Ping ran', is_error: false })
  })

  test('valid JSON that lacks a required parameter keeps the schema error', async () => {
    const { tool, calls } = batch()
    const { result } = await runCall({ name: 'Batch', input: '{}' }, [tool])
    expect(calls).toEqual([])
    expect(result.is_error).toBe(true)
    expect(result.content).toContain('The required parameter `commands` is missing')
    expect(result.content).not.toMatch(SAYS_INVALID_JSON_RE)
  })

  test('an object input (the non-streaming fallback) is unchanged', async () => {
    const { tool, calls } = batch()
    const { result } = await runCall({ name: 'Batch', input: { commands: ['git log'] } }, [tool])
    expect(calls).toEqual([{ commands: ['git log'] }])
    expect(result.is_error).toBe(false)
  })

  test('the tool_use re-sent after an unparseable input still carries an object', async () => {
    // The API rejects a tool_use whose `input` is not an object; whatever the
    // fix records, the history keeps an object there.
    const { tool } = batch()
    const { resentInput } = await runCall({ name: 'Batch', input: TRUNCATED }, [tool])
    expect(resentInput !== null && typeof resentInput === 'object' && !Array.isArray(resentInput)).toBe(true)
  })
})
