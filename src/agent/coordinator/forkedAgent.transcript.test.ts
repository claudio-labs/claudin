/**
 * What runForkedAgent leaves on disk. A fork wrote its parent's whole history
 * again ahead of its own entries: five compactions of real sessions took
 * 162 MB, and /usage added every response in them up a second time.
 */
import { describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { dirname } from 'node:path'

// AgentTool first: agentToolUtils <-> AgentTool form an init cycle (see
// agentToolUtils.test.ts).
import 'src/tools/AgentTool/AgentTool.js'
import {
  allowAll,
  installScriptedModel,
  makeParentContext,
  readSidechain,
  useRunAgentHarness,
} from 'src/tools/AgentTool/__testutils__/runAgentHarness.js'
import { runForkedAgent } from 'src/agent/coordinator/forkedAgent.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'
import { asSystemPrompt } from 'src/agent/systemPromptType.js'
import { getAgentTranscript } from 'src/sessions/resume/subagents.js'
import { flushSessionStorage, getAgentTranscriptPath } from 'src/sessions/sessionStorage.js'
import { type AgentId, asAgentId } from 'src/shared/types/ids.js'
import type { Message } from 'src/shared/types/message.js'

useRunAgentHarness()

/** Runs a one-answer fork over `context` and returns the id it recorded under. */
async function fork(context: Message[], prompt: Message): Promise<{ agentId: AgentId; sent: unknown[] }> {
  const model = installScriptedModel([{ text: 'the summary' }], [])
  await runForkedAgent({
    promptMessages: [prompt],
    cacheSafeParams: {
      systemPrompt: asSystemPrompt(['system']),
      userContext: {},
      systemContext: {},
      toolUseContext: makeParentContext([]),
      forkContextMessages: context,
    },
    canUseTool: allowAll,
    querySource: 'compact',
    forkLabel: 'compact',
    maxTurns: 1,
  })
  await flushSessionStorage()
  const [file] = await readdir(dirname(getAgentTranscriptPath(asAgentId('any'))))
  const agentId = asAgentId(file!.slice('agent-'.length, -'.jsonl'.length))
  return { agentId, sent: model.requests[0]!.messages }
}

describe('the transcript of a fork', () => {
  test('holds what the fork adds, chained to the last message it forked from', async () => {
    const context = [
      createUserMessage({ content: 'first task' }),
      createAssistantMessage({ content: 'first answer' }),
      createUserMessage({ content: 'second task' }),
    ]
    const prompt = createUserMessage({ content: 'summarize' })

    const { agentId, sent } = await fork(context, prompt)

    const entries = await readSidechain(agentId)
    expect(entries[0]).toMatchObject({ uuid: prompt.uuid, parentUuid: context.at(-1)!.uuid })
    // One entry per content block of the answer, each chained to the one before.
    expect(entries.slice(1).map(entry => entry.type)).toEqual(['assistant', 'assistant'])
    expect(entries.slice(1).map(entry => entry.parentUuid)).toEqual(entries.slice(0, -1).map(entry => entry.uuid))
    // The model still gets the history; only the disk goes without it.
    expect(JSON.stringify(sent)).toContain('first answer')
    const readBack = await getAgentTranscript(agentId)
    expect(readBack?.messages.map(message => message.uuid as string)).toEqual(entries.map(entry => entry.uuid!))
  })

  test('starts a chain of its own when there is nothing to fork from', async () => {
    const prompt = createUserMessage({ content: 'summarize' })

    const { agentId } = await fork([], prompt)

    const entries = await readSidechain(agentId)
    expect(entries[0]).toMatchObject({ uuid: prompt.uuid, parentUuid: null })
  })
})
