/**
 * The prompt a turn goes out with, rendered by the REPL's and the SDK
 * engine's own assembly (promptInputs.ts). Each render reads the builders
 * afresh: that is what lets the loop render the turn's prompt again after a
 * compaction cleared their memos.
 */
import { describe, expect, test } from 'bun:test'

import {
  type PromptReaders,
  renderReplPromptInputs,
  renderSdkPromptInputs,
} from 'src/agent/promptInputs.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { Tools } from 'src/tools/Tool.js'

type Calls = { systemPrompt: number; systemContext: number; parts: unknown[] }

/** Builders that answer from the test's own values, counting what was read. */
function readers(overrides: { date?: () => string; memory?: string | null } = {}): {
  readers: PromptReaders
  calls: Calls
} {
  const calls: Calls = { systemPrompt: 0, systemContext: 0, parts: [] }
  const date = overrides.date ?? (() => 'Today is day 1.')
  return {
    calls,
    readers: {
      getSystemPrompt: (async () => {
        calls.systemPrompt++
        return ['default prompt']
      }) as unknown as PromptReaders['getSystemPrompt'],
      getUserContext: (async () => ({ currentDate: date() })) as unknown as PromptReaders['getUserContext'],
      getSystemContext: (async () => {
        calls.systemContext++
        return { gitStatus: 'clean' }
      }) as unknown as PromptReaders['getSystemContext'],
      fetchSystemPromptParts: (async (args: { customSystemPrompt: string | undefined }) => {
        calls.parts.push(args)
        return {
          defaultSystemPrompt: args.customSystemPrompt === undefined ? ['default prompt'] : [],
          userContext: { currentDate: date() },
          systemContext: args.customSystemPrompt === undefined ? { gitStatus: 'clean' } : {},
        }
      }) as unknown as PromptReaders['fetchSystemPromptParts'],
      memoryMechanicsPrompt: async () => overrides.memory ?? null,
    },
  }
}

const SOURCES = {
  tools: [] as unknown as Tools,
  mainLoopModel: 'claude-opus-5-5',
  additionalWorkingDirectories: [],
  mcpClients: [],
}
const REPL = {
  ...SOURCES,
  mainThreadAgentDefinition: undefined,
  toolUseContext: { options: {} } as never,
  customSystemPrompt: undefined,
  appendSystemPrompt: undefined,
}

describe('renderReplPromptInputs — the REPL’s turn', () => {
  test('the default prompt, the user context and the system context', async () => {
    const { readers: r } = readers()
    expect(await renderReplPromptInputs(REPL, r)).toEqual({
      systemPrompt: ['default prompt'] as never,
      userContext: { currentDate: 'Today is day 1.' },
      systemContext: { gitStatus: 'clean' },
    })
  })

  test('a custom prompt replaces the default and keeps the system context; the appended text comes last', async () => {
    const { readers: r, calls } = readers()
    const inputs = await renderReplPromptInputs({ ...REPL, customSystemPrompt: 'custom', appendSystemPrompt: 'appended' }, r)
    expect([...inputs.systemPrompt]).toEqual(['custom', 'appended'])
    expect(inputs.systemContext).toEqual({ gitStatus: 'clean' })
    expect(calls.systemContext).toBe(1)
  })

  test('a main-thread agent’s prompt replaces the default', async () => {
    const agent = { source: 'userSettings', getSystemPrompt: () => 'agent prompt' } as unknown as AgentDefinition
    const { readers: r } = readers()
    const inputs = await renderReplPromptInputs({ ...REPL, mainThreadAgentDefinition: agent }, r)
    expect([...inputs.systemPrompt]).toEqual(['agent prompt'])
  })

  test('each render reads the builders again: a date that moved is in the second', async () => {
    let day = 1
    const { readers: r } = readers({ date: () => `Today is day ${day}.` })
    const first = await renderReplPromptInputs(REPL, r)
    day = 2
    const second = await renderReplPromptInputs(REPL, r)
    expect([first.userContext.currentDate, second.userContext.currentDate]).toEqual(['Today is day 1.', 'Today is day 2.'])
  })
})

describe('renderSdkPromptInputs — the SDK engine’s turn', () => {
  const SDK = { ...SOURCES, customSystemPrompt: undefined, appendSystemPrompt: undefined }

  test('the default prompt and both contexts, through fetchSystemPromptParts', async () => {
    const { readers: r, calls } = readers()
    expect(await renderSdkPromptInputs(SDK, r)).toEqual({
      systemPrompt: ['default prompt'] as never,
      userContext: { currentDate: 'Today is day 1.' },
      systemContext: { gitStatus: 'clean' },
    })
    expect(calls.parts).toEqual([{ ...SOURCES, customSystemPrompt: undefined }])
  })

  test('a custom prompt skips the default and the system context', async () => {
    const { readers: r } = readers()
    const inputs = await renderSdkPromptInputs({ ...SDK, customSystemPrompt: 'custom', appendSystemPrompt: 'appended' }, r)
    expect([...inputs.systemPrompt]).toEqual(['custom', 'appended'])
    expect(inputs.systemContext).toEqual({})
  })

  test('with a custom prompt and a memory directory wired, the memory-mechanics prompt sits before the appended text', async () => {
    const { readers: r } = readers({ memory: 'how to use memory' })
    const inputs = await renderSdkPromptInputs({ ...SDK, customSystemPrompt: 'custom', appendSystemPrompt: 'appended' }, r)
    expect([...inputs.systemPrompt]).toEqual(['custom', 'how to use memory', 'appended'])
  })

  test('without a custom prompt the memory-mechanics prompt is not asked for', async () => {
    const { readers: r } = readers({ memory: 'how to use memory' })
    const inputs = await renderSdkPromptInputs(SDK, r)
    expect([...inputs.systemPrompt]).toEqual(['default prompt'])
  })
})
