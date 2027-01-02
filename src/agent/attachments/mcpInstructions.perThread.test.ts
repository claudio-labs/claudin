/**
 * mcp_instructions_delta on a sub-agent's thread follows its tool pool.
 *
 * pipeline.ts hands the thread's `mcpClients` and `tools` to
 * getMcpInstructionsDeltaAttachment, which ignored `tools`; runAgent gives a
 * child its parent's clients. So an Explore agent — no `mcp__` tool, no
 * ToolSearch — got every connected server's instructions: 170k (Linux) and
 * 172k (Mac) chars over the 12-13..18 census, a median 11.4k / 7.6k a run.
 *
 * Seam: getAttachments, the whole producer pipeline, over a ToolUseContext
 * (mcpResourceChanged.pipeline.test.ts's idiom).
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'

import { getAttachments } from 'src/agent/attachments/attachments.js'
import { getMcpInstructionsDeltaAttachment } from 'src/agent/attachments/injections.js'
import { compactConversation, partialCompactConversation } from 'src/agent/compact/compact.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import type { Message } from 'src/shared/types/message.js'
import type { ToolUseContext } from 'src/tools/Tool.js'

const saved: Record<string, string | undefined> = {}

beforeAll(() => {
  for (const key of ['CLAUDIN_DISABLE_ATTACHMENTS', 'CLAUDIN_SIMPLE']) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
})

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

// --- servers -----------------------------------------------------------------

const DOCS_TEXT = 'DOCS-INSTRUCTIONS: make the doc first, then fill each section.'
const CRYPTO_TEXT = 'CRYPTO-INSTRUCTIONS: route price questions to get-coin-markets.'
const RESONLY_TEXT = 'RESONLY-INSTRUCTIONS: read the skill resources before answering.'

const server = (name: string, instructions: string, capabilities: Record<string, unknown> = { tools: {} }) => ({
  type: 'connected' as const,
  name,
  instructions,
  capabilities,
  config: { type: 'stdio', command: 'true', args: [], scope: 'user' },
  cleanup: async () => {},
})

/** A name the tool prefix normalizes: tools are `mcp__claude_ai_Docs__*`. */
const DOCS = server('claude.ai Docs', DOCS_TEXT)
const CRYPTO = server('crypto', CRYPTO_TEXT)
/** Resources only: no tool will ever carry its name. */
const RESONLY = server('resonly', RESONLY_TEXT, { resources: {} })

// --- tools ---------------------------------------------------------------------

const builtin = (name: string) => ({ name, isMcp: false })
/** As fetchCapabilities.ts:148 builds an MCP tool: prefixed name + mcpInfo. */
const mcpTool = (serverName: string, prefix: string, toolName: string, extra: Record<string, unknown> = {}) => ({
  name: `mcp__${prefix}__${toolName}`,
  isMcp: true,
  mcpInfo: { serverName, toolName },
  ...extra,
})

const EXPLORE_POOL = ['Glob', 'Grep', 'Read', 'Bash', 'WebFetch', 'WebSearch'].map(builtin)
const TOOL_SEARCH = builtin('ToolSearch')
const CRYPTO_PRICE = mcpTool('crypto', 'crypto', 'get-coin-markets')
const DOCS_READ = mcpTool('claude.ai Docs', 'claude_ai_Docs', 'read')

// --- thread ----------------------------------------------------------------------

type Delta = { type: 'mcp_instructions_delta'; addedNames: string[]; addedBlocks: string[]; removedNames: string[] }

function thread(opts: { agentId?: string; tools: unknown[]; clients: unknown[] }): ToolUseContext {
  return {
    agentId: opts.agentId,
    // A slim sub-agent, as Explore is: keeps the disk-reading producers out.
    ...(opts.agentId ? { omitClaudeMdAttachments: true, omitGitStatusAttachments: true } : {}),
    options: {
      tools: opts.tools,
      mcpClients: opts.clients,
      agentDefinitions: { activeAgents: [] },
      mainLoopModel: 'test-model',
    },
    getAppState: () => ({ toolPermissionContext: {}, mcp: { commands: [] } }),
    setAppState: () => {},
    readFileState: new Map(),
  } as unknown as ToolUseContext
}

async function mcpDeltas(context: ToolUseContext, messages: Message[] = []): Promise<Delta[]> {
  const out = await getAttachments(null, context, null, [], messages)
  return out.filter(a => a.type === 'mcp_instructions_delta') as unknown as Delta[]
}

const announced = (names: string[], blocks: string[]): Message =>
  ({
    type: 'attachment',
    attachment: { type: 'mcp_instructions_delta', addedNames: names, addedBlocks: blocks, removedNames: [] },
  }) as unknown as Message

const BOTH = {
  type: 'mcp_instructions_delta',
  addedNames: ['claude.ai Docs', 'crypto'],
  addedBlocks: [`## claude.ai Docs\n${DOCS_TEXT}`, `## crypto\n${CRYPTO_TEXT}`],
  removedNames: [],
}

// Every connected server instructed at the start, and 33 of the 49 in two weeks of sessions were never used. A server
// whose tools wait for ToolSearch instructs once one of them is loaded or called.
describe('mcp_instructions_delta waits for the first use of a server', () => {
  const savedSearch = process.env.ENABLE_TOOL_SEARCH
  beforeAll(() => {
    process.env.ENABLE_TOOL_SEARCH = 'true'
  })
  afterAll(() => {
    if (savedSearch === undefined) delete process.env.ENABLE_TOOL_SEARCH
    else process.env.ENABLE_TOOL_SEARCH = savedSearch
  })

  const POOL = [...EXPLORE_POOL, TOOL_SEARCH, CRYPTO_PRICE, DOCS_READ]
  const instructing = async (tools: unknown[], messages: Message[] = [], agentId?: string): Promise<string[]> =>
    (await mcpDeltas(thread({ agentId, tools, clients: [DOCS, CRYPTO] }), messages)).flatMap(d => d.addedNames)
  const loaded = (name: string): Message =>
    ({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'tool_reference', tool_name: name }] }] },
    }) as unknown as Message
  const called = (name: string, input: object = {}): Message =>
    ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name, input }] } }) as unknown as Message

  test('nothing at the start, then the server whose tool was loaded or called, on any thread', async () => {
    for (const agentId of [undefined, 'agent-code']) {
      expect(await instructing(POOL, [], agentId)).toEqual([])
      expect(await instructing(POOL, [loaded(CRYPTO_PRICE.name)], agentId)).toEqual(['crypto'])
      expect(await instructing(POOL, [called(DOCS_READ.name)], agentId)).toEqual(['claude.ai Docs'])
    }
  })

  // None of these loads a tool, and a server used only through them never instructed.
  test('reading or listing its resources, mentioning one and running its prompt or skill are a first use too', async () => {
    const mention = { type: 'attachment', attachment: { type: 'mcp_resource', server: 'crypto', uri: 'coin://btc', name: 'btc', content: { contents: [] } } }
    const typed = (name: string) =>
      ({ type: 'user', message: { role: 'user', content: `<command-message>${name}</command-message>\n<command-name>/${name}</command-name>` } }) as unknown as Message
    const uses: Array<[Message, string]> = [
      [called('ReadMcpResourceTool', { server: 'crypto', uri: 'coin://btc' }), 'crypto'],
      [called('ListMcpResourcesTool', { server: 'claude.ai Docs' }), 'claude.ai Docs'],
      [mention as unknown as Message, 'crypto'],
      [typed('mcp__claude_ai_Docs__write'), 'claude.ai Docs'],
      [typed('claude_ai_Docs:outline'), 'claude.ai Docs'],
      [called('Skill', { skill: 'crypto:audit' }), 'crypto'],
    ]
    for (const [use, name] of uses) expect(await instructing(POOL, [use])).toEqual([name])
    // Listing every server's resources is the use of none.
    expect(await instructing(POOL, [called('ListMcpResourcesTool')])).toEqual([])
  })

  // `auto` puts every tool in the prompt while they are few, and then there is no load to wait for.
  test('control: with ENABLE_TOOL_SEARCH=auto nothing waits', async () => {
    process.env.ENABLE_TOOL_SEARCH = 'auto'
    try {
      expect(await instructing(POOL)).toEqual(['claude.ai Docs', 'crypto'])
    } finally {
      process.env.ENABLE_TOOL_SEARCH = 'true'
    }
  })

  test('control: a server with a tool in the prompt from the start instructs at the start', async () => {
    const inPrompt = mcpTool('claude.ai Docs', 'claude_ai_Docs', 'create', { alwaysLoad: true })
    expect(await instructing([...EXPLORE_POOL, TOOL_SEARCH, inPrompt])).toContain('claude.ai Docs')
  })

  test('they outlive a clip on the main thread, and ride the first result of a sub-agent as before', async () => {
    const marks = async (agentId?: string) =>
      (await mcpDeltas(thread({ agentId, tools: POOL, clients: [DOCS] }), [loaded(DOCS_READ.name)])).map(d => 'outlivesClip' in d)
    expect(await marks()).toEqual([true])
    expect(await marks('agent-code')).toEqual([false])
  })

  test('a compaction announces again what the conversation it summarizes was using', () => {
    const announce = (usedIn: Message[]) =>
      getMcpInstructionsDeltaAttachment([DOCS, CRYPTO] as never, POOL as never, 'test-model', [], { usedIn }).flatMap(a => (a as Delta).addedNames)
    expect(announce([loaded(CRYPTO_PRICE.name)])).toEqual(['crypto'])
    expect(announce([called('ReadMcpResourceTool', { server: 'crypto' })])).toEqual(['crypto'])
    // At the next one the use itself is long summarized, and what it brought is not.
    expect(announce([announced(['crypto'], [`## crypto\n${CRYPTO_TEXT}`])])).toEqual(['crypto'])
    expect(announce([])).toEqual([])
  })

  test('both compactions hand over the history they summarize', async () => {
    const real = { ...(await import('src/agent/coordinator/forkedAgent.js')) }
    const runForkedAgent = async () => ({ messages: [createAssistantMessage({ content: 'SUMMARY' })], totalUsage: {} })
    mock.module('src/agent/coordinator/forkedAgent.js', () => ({ ...real, runForkedAgent }))
    try {
      const context = {
        ...thread({ tools: POOL, clients: [DOCS, CRYPTO] }),
        getAppState: () => ({ toolPermissionContext: {}, mcp: { commands: [] }, tasks: {} }),
        abortController: new AbortController(),
      } as unknown as ToolUseContext
      const history = [createUserMessage({ content: 'go' }), createAssistantMessage({ content: 'ok' }), called(CRYPTO_PRICE.name)]
      const params = { forkContextMessages: history } as never
      const whole = await compactConversation(history, context, params, true)
      const fromTheAnswer = await partialCompactConversation(history, 1, context, params)
      for (const { attachments } of [whole, fromTheAnswer]) {
        const deltas = attachments.map(m => m.attachment).filter(a => a.type === 'mcp_instructions_delta')
        expect(deltas.flatMap(a => a.addedNames)).toEqual(['crypto'])
      }
    } finally {
      mock.module('src/agent/coordinator/forkedAgent.js', () => real)
    }
  })

  test('control: a server with resources and no tool instructs at the start, where they can be read', async () => {
    const clients = [DOCS, CRYPTO, RESONLY]
    const names = async (tools: unknown[]) => (await mcpDeltas(thread({ tools, clients }))).flatMap(d => d.addedNames)
    expect(await names([...POOL, builtin('ListMcpResourcesTool')])).toEqual(['resonly'])
    expect(await names(POOL)).toEqual([])
  })

  test('control: with no ToolSearch in the pool nothing waits', async () => {
    expect(await instructing([...EXPLORE_POOL, CRYPTO_PRICE, DOCS_READ])).toEqual(['claude.ai Docs', 'crypto'])
  })

  test('control: what an older transcript announced at the start is neither repeated nor taken back', async () => {
    expect(await mcpDeltas(thread({ tools: POOL, clients: [DOCS, CRYPTO] }), [announced(BOTH.addedNames, BOTH.addedBlocks)])).toEqual([])
  })
})

describe('mcp_instructions_delta follows the thread’s tool pool', () => {
  test('an Explore-like sub-agent (no mcp__ tool, no ToolSearch) gets no MCP instructions', async () => {
    const deltas = await mcpDeltas(thread({ agentId: 'agent-explore', tools: EXPLORE_POOL, clients: [DOCS, CRYPTO] }))
    expect(deltas.flatMap(d => d.addedNames)).toEqual([])
    expect(deltas.flatMap(d => d.addedBlocks).join('\n')).not.toContain('INSTRUCTIONS')
  })

  test('a sub-agent that holds one server’s tools gets that server’s instructions only', async () => {
    const tools = [...EXPLORE_POOL, CRYPTO_PRICE]
    const deltas = await mcpDeltas(thread({ agentId: 'agent-crypto', tools, clients: [DOCS, CRYPTO] }))
    expect(deltas.flatMap(d => d.addedNames)).toEqual(['crypto'])
    expect(deltas.flatMap(d => d.addedBlocks)).toEqual([`## crypto\n${CRYPTO_TEXT}`])
  })

  test('a sub-agent that holds a server’s tool loaded (alwaysLoad) still gets its instructions', async () => {
    const loaded = mcpTool('claude.ai Docs', 'claude_ai_Docs', 'read', { alwaysLoad: true })
    const deltas = await mcpDeltas(thread({ agentId: 'agent-docs', tools: [...EXPLORE_POOL, loaded], clients: [DOCS] }))
    expect(deltas).toEqual([
      { type: 'mcp_instructions_delta', addedNames: ['claude.ai Docs'], addedBlocks: [`## claude.ai Docs\n${DOCS_TEXT}`], removedNames: [] },
    ] as never)
  })

  test('with no ToolSearch the main thread is unchanged byte for byte — every connected server, whatever its pool holds', async () => {
    // Tools may not have arrived yet (servers connect asynchronously), a deny
    // rule may have removed them, and a resources-only server never has any.
    const expected = {
      type: 'mcp_instructions_delta',
      addedNames: ['claude.ai Docs', 'crypto', 'resonly'],
      addedBlocks: [`## claude.ai Docs\n${DOCS_TEXT}`, `## crypto\n${CRYPTO_TEXT}`, `## resonly\n${RESONLY_TEXT}`],
      removedNames: [],
      outlivesClip: true,
    }
    for (const tools of [[], EXPLORE_POOL, [...EXPLORE_POOL, CRYPTO_PRICE, DOCS_READ]]) {
      const deltas = await mcpDeltas(thread({ tools, clients: [DOCS, CRYPTO, RESONLY] }))
      expect(JSON.stringify(deltas)).toBe(JSON.stringify([expected]))
    }
  })

  test('a server announced earlier and still connected is never reported as disconnected', async () => {
    // A fork inherits its parent's history; a thread that cannot reach X must
    // not turn "not for me" into "X has disconnected".
    const history = [announced(BOTH.addedNames, BOTH.addedBlocks)]
    const deltas = await mcpDeltas(thread({ agentId: 'agent-fork', tools: EXPLORE_POOL, clients: [DOCS, CRYPTO] }), history)
    expect(deltas).toEqual([])
  })

  test('a server that really disconnected is still retracted, on any thread', async () => {
    const history = [announced(BOTH.addedNames, BOTH.addedBlocks)]
    for (const agentId of [undefined, 'agent-code']) {
      const tools = [...EXPLORE_POOL, TOOL_SEARCH, DOCS_READ]
      const deltas = await mcpDeltas(thread({ agentId, tools, clients: [DOCS] }), history)
      expect(deltas).toEqual([
        {
          type: 'mcp_instructions_delta',
          addedNames: [],
          addedBlocks: [],
          removedNames: ['crypto'],
          ...(agentId === undefined && { outlivesClip: true }),
        },
      ] as never)
    }
  })

  test('a sub-agent without the MCP resource tools gets no resources-only server’s instructions', async () => {
    const deltas = await mcpDeltas(thread({ agentId: 'agent-explore', tools: EXPLORE_POOL, clients: [RESONLY] }))
    expect(deltas).toEqual([])
  })

  test('a sub-agent holding the MCP resource tools still gets a resources-only server’s instructions', async () => {
    // Not decided by the census: a server with no tools is reachable through
    // ListMcpResources / ReadMcpResource, and its instructions say how.
    const tools = [...EXPLORE_POOL, builtin('ListMcpResourcesTool'), builtin('ReadMcpResourceTool')]
    const deltas = await mcpDeltas(thread({ agentId: 'agent-res', tools, clients: [RESONLY] }))
    expect(deltas.flatMap(d => d.addedNames)).toEqual(['resonly'])
  })
})
