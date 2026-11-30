/**
 * Claudin's Antigravity request against agy's, conversation by conversation.
 *
 * Each fixture is a conversation agy 1.5.20 had (2026-11-29): the envelope it
 * posted for every request and the events it got back. The test has Claudin
 * hold the same conversation: the user's side (prompts, tool results) is taken
 * from agy's requests, the model's side is what Claudin's own converter makes
 * of agy's recorded answer, and each request goes out through
 * performAntigravityRequest to a capturing Code Assist double. What Claudin
 * posts is then compared with what agy posted: envelope and request key order,
 * the labels and ids, the thinking setting, roles, part shapes, where the
 * thought signature sits, and the call ids.
 *
 * Accepted divergences, each asserted below so a change shows up:
 * - agy sends a Gemini functionResponse under role `model`; Claudin under
 *   `user`, as the Gemini API takes it.
 * - agy sends two user turns in a row (the request and its SYSTEM_MESSAGE);
 *   Claudin merges same-role turns, so its history is one entry shorter and
 *   the step in requestId / last_step_index counts one less from there.
 * - `maxOutputTokens` is Claudin's max_tokens, not the catalog maximum.
 * - Tools carry `parametersJsonSchema`, not `parameters`.
 * - The prompt content (system instruction, tool set) is Claudin's.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test'
import claudeFixture from 'src/providers/shims/gemini/antigravity/__fixtures__/claude-multi-turn.json'
import geminiFixture from 'src/providers/shims/gemini/antigravity/__fixtures__/gemini-tool-turn.json'
import { getPromptId, getSessionId, setPromptId } from 'src/platform/bootstrap/state.js'
import type { ResolvedProviderRequest } from 'src/providers/presets/providerConfig.js'
import { performAntigravityRequest } from 'src/providers/shims/gemini/antigravity/backend.js'
import { _resetAntigravityAccountForTesting } from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import {
  _resetAntigravityConversationsForTesting,
  ANTIGRAVITY_BASE_URL,
  antigravitySessionId,
  stableUuid,
} from 'src/providers/shims/gemini/antigravity/identity.js'
import { fakeCodeAssist, sseResponse } from 'src/providers/shims/gemini/antigravity/__testutils__/fakeCodeAssist.js'
import { convertGeminiResponseToAnthropicMessage } from 'src/providers/shims/gemini/stream.js'

type Json = Record<string, any>
type Fixture = { model: string; exchanges: Array<{ request: Json; events: Json[] }> }

const CLAUDIN_SYSTEM = 'You are Claudin.'
const CLAUDIN_MAX_TOKENS = 32000

const savedPromptId = getPromptId()
afterAll(() => {
  setPromptId(savedPromptId)
})
beforeEach(() => {
  _resetAntigravityAccountForTesting()
  _resetAntigravityConversationsForTesting()
})
afterEach(() => {
  _resetAntigravityAccountForTesting()
  _resetAntigravityConversationsForTesting()
})

/** agy's user-side parts as the Anthropic blocks Claudin's history holds. */
function userBlocks(parts: Json[]): Json[] {
  return parts.map(part =>
    part.functionResponse
      ? { type: 'tool_result', tool_use_id: part.functionResponse.id, content: part.functionResponse.response.output }
      : { type: 'text', text: part.text },
  )
}

function isUserSide(content: Json): boolean {
  return content.role === 'user' || content.parts.every((part: Json) => part.functionResponse)
}

/** agy's contents as Claudin lays them out: a function response is the user's, same-role turns merge. */
function normalized(contents: Json[]): Json[] {
  const out: Json[] = []
  for (const content of contents) {
    const role = isUserSide(content) ? 'user' : 'model'
    const last = out.at(-1)
    if (last?.role === role) last.parts = [...last.parts, ...content.parts]
    else out.push({ role, parts: [...content.parts] })
  }
  return out
}

function partShape(part: Json): string {
  return Object.keys(part)
    .map(key => (part[key] && typeof part[key] === 'object' ? `${key}{${Object.keys(part[key]).join(',')}}` : key))
    .join(',')
}

/** Runs the fixture's conversation through Claudin; returns what it posted, request by request. */
async function replay(fixture: Fixture, resolvedModel: string): Promise<Json[]> {
  const { deps, generations } = fakeCodeAssist({ stream: (_body, call) => sseResponse(fixture.exchanges[call]!.events) })
  const first = fixture.exchanges[0]!.request.request
  const tools = first.tools[0].functionDeclarations.map((declaration: Json) => ({
    name: declaration.name,
    description: declaration.description,
    input_schema: declaration.parameters,
  }))
  const request: ResolvedProviderRequest = {
    transport: 'chat_completions',
    requestedModel: resolvedModel,
    resolvedModel,
    baseUrl: ANTIGRAVITY_BASE_URL,
    reasoning: { effort: 'high' },
  }
  const messages: Json[] = []
  let agySeen = 0
  let prompts = 0
  for (const exchange of fixture.exchanges) {
    // The user's side since the model last spoke, from agy's request.
    const added = exchange.request.request.contents.slice(agySeen)
    // A user text part (not only tool results) is a new prompt, a new turn.
    if (added.some((content: Json) => isUserSide(content) && content.parts.some((part: Json) => typeof part.text === 'string'))) {
      setPromptId(`cassette-prompt-${prompts++}`)
    }
    for (const content of added) {
      if (!isUserSide(content)) continue
      const blocks = userBlocks(content.parts)
      const last = messages.at(-1)
      if (last?.role === 'user') last.content.push(...blocks)
      else messages.push({ role: 'user', content: blocks })
    }
    const { response } = await performAntigravityRequest(
      {
        request,
        params: { model: resolvedModel, system: CLAUDIN_SYSTEM, tools, messages: structuredClone(messages), max_tokens: CLAUDIN_MAX_TOKENS, stream: false },
      },
      deps,
    )
    // The model's side: Claudin's converter over agy's recorded answer.
    const reply = convertGeminiResponseToAnthropicMessage((await response.json()) as Json, fixture.model)
    messages.push({ role: 'assistant', content: reply.content })
    agySeen = exchange.request.request.contents.length + 1
  }
  return generations().map(call => JSON.parse(call.body) as Json)
}

const CASES: Array<[string, Fixture, string]> = [
  ['Gemini 4 Hydrogen, one tool turn', geminiFixture as Fixture, 'gemini-4-hydrogen'],
  ['Claude Opus 4.6 on Code Assist, multi-turn with thinking', claudeFixture as Fixture, 'claude-opus-4-6-thinking'],
]

describe.each(CASES)('%s', (_name, fixture, resolvedModel) => {
  let posted: Json[] = []
  let session = ''
  beforeEach(async () => {
    session = getSessionId()
    posted = await replay(fixture, resolvedModel)
  })

  test('one request per agy request, in the same envelope and key order', () => {
    expect(posted).toHaveLength(fixture.exchanges.length)
    fixture.exchanges.forEach(({ request: agy }, i) => {
      const ours = posted[i]!
      expect(Object.keys(ours)).toEqual(Object.keys(agy))
      expect(Object.keys(ours.request)).toEqual(Object.keys(agy.request))
      expect(Object.keys(ours.request.systemInstruction)).toEqual(Object.keys(agy.request.systemInstruction))
      expect(ours.request.systemInstruction.role).toBe('user')
      expect(ours.project).toBe(agy.project)
      expect(ours.model).toBe(agy.model)
      expect(ours.userAgent).toBe(agy.userAgent)
      expect(ours.requestType).toBe(agy.requestType)
    })
  })

  test("the labels: agy's keys, the values its ids give", () => {
    const trajectory = stableUuid(`antigravity-trajectory:${session}`)
    fixture.exchanges.forEach(({ request: agy }, i) => {
      const ours = posted[i]!
      const labels = ours.request.labels
      const agyLabels = agy.request.labels
      expect(Object.keys(labels)).toEqual(Object.keys(agyLabels))
      expect(labels.cascade_id).toBe(session)
      expect(labels.root_cascade_id).toBe(session)
      expect(labels.trajectory_id).toBe(trajectory)
      // The counter suffix runs as agy's does.
      expect(labels.request_id).toBe(`${trajectory}-${i}`)
      expect(labels.request_id.split('-').at(-1)).toBe(agyLabels.request_id.split('-').at(-1))
      expect(labels.last_step_index).toBe(String(ours.request.contents.length - 1))
      for (const key of ['model_enum', 'trajectory_source', 'used_claude', 'used_claude_conservative', 'used_non_gemini_model']) {
        expect([key, labels[key]]).toEqual([key, agyLabels[key]])
      }
      expect(ours.requestId).toMatch(new RegExp(`^agent/${session}/\\d+/${trajectory}/${ours.request.contents.length}$`))
      expect(ours.request.sessionId).toBe(antigravitySessionId(session))
      // agy's own ids have the same shapes.
      expect(agy.requestId).toMatch(new RegExp(`^agent/${agyLabels.cascade_id}/\\d+/${agyLabels.trajectory_id}/${agy.request.contents.length}$`))
      expect(agy.request.sessionId).toMatch(/^-?\d+$/)
    })
  })

  test("the catalog's thinking setting, as agy sent it", () => {
    fixture.exchanges.forEach(({ request: agy }, i) => {
      expect(posted[i]!.request.generationConfig.thinkingConfig).toEqual(agy.request.generationConfig.thinkingConfig)
      expect(Object.keys(posted[i]!.request.generationConfig)).toEqual(Object.keys(agy.request.generationConfig))
    })
  })

  test("roles, part shapes, signatures and call ids: agy's, laid out as Claudin lays a history", () => {
    fixture.exchanges.forEach(({ request: agy }, i) => {
      const ours = posted[i]!.request.contents as Json[]
      const theirs = normalized(agy.request.contents)
      expect(ours.map(content => content.role)).toEqual(theirs.map(content => content.role))
      ours.forEach((content, c) => {
        expect(content.parts.map(partShape)).toEqual(theirs[c]!.parts.map(partShape))
        if (content.role === 'model') {
          // The replayed model turn is byte for byte agy's: thought text,
          // signature on the call, call id and args.
          expect(content.parts).toEqual(theirs[c]!.parts)
        } else {
          content.parts.forEach((part: Json, p: number) => {
            const agyPart = theirs[c]!.parts[p]
            if (part.functionResponse) {
              expect(part.functionResponse.id).toBe(agyPart.functionResponse.id)
              expect(part.functionResponse.name).toBe(agyPart.functionResponse.name)
              expect(part.functionResponse.response).toEqual(agyPart.functionResponse.response)
            } else {
              expect(part).toEqual(agyPart)
            }
          })
        }
      })
    })
  })

  test('the accepted divergences hold as listed', () => {
    fixture.exchanges.forEach(({ request: agy }, i) => {
      const ours = posted[i]!.request
      expect(ours.generationConfig.maxOutputTokens).toBe(CLAUDIN_MAX_TOKENS)
      expect(agy.request.generationConfig.maxOutputTokens).not.toBe(CLAUDIN_MAX_TOKENS)
      expect(Object.keys(ours.tools[0].functionDeclarations[0])).toEqual(['name', 'description', 'parametersJsonSchema'])
      expect(Object.keys(agy.request.tools[0].functionDeclarations[0])).toEqual(['name', 'description', 'parameters'])
      expect(ours.systemInstruction.parts).toEqual([{ text: CLAUDIN_SYSTEM }])
      expect(ours.systemInstruction.parts).not.toEqual(agy.request.systemInstruction.parts)
    })
  })
})

describe('divergences particular to one conversation', () => {
  test('Gemini: agy answers a call under role model, Claudin under user', async () => {
    const posted = await replay(geminiFixture as Fixture, 'gemini-4-hydrogen')
    const agy = geminiFixture.exchanges[1]!.request.request.contents
    expect(agy.map(content => content.role)).toEqual(['user', 'model', 'model'])
    expect(posted[1]!.request.contents.map((content: Json) => content.role)).toEqual(['user', 'model', 'user'])
    // Same count, so the step agrees with agy's.
    expect(posted[1]!.requestId.split('/').at(-1)).toBe(geminiFixture.exchanges[1]!.request.requestId.split('/').at(-1))
  })

  test("Claude: agy's two user turns in a row are one in Claudin's history, one step less from there on", async () => {
    const posted = await replay(claudeFixture as Fixture, 'claude-opus-4-6-thinking')
    const steps = (requestId: string) => Number(requestId.split('/').at(-1))
    expect(claudeFixture.exchanges.map(exchange => steps(exchange.request.requestId))).toEqual([1, 3, 5, 8, 10])
    expect(posted.map(envelope => steps(envelope.requestId))).toEqual([1, 3, 5, 7, 9])
    const merged = posted[3]!.request.contents.at(-1)
    expect(merged.role).toBe('user')
    expect(merged.parts.map((part: Json) => part.text.split('\n')[0])).toEqual([
      '<USER_REQUEST>',
      expect.stringContaining('<SYSTEM_MESSAGE>'),
    ])
  })

  test('Claude: the second turn names the first as last_execution_id, on every request, as agy does', async () => {
    const posted = await replay(claudeFixture as Fixture, 'claude-opus-4-6-thinking')
    const agyIds = claudeFixture.exchanges.map(exchange => exchange.request.request.labels.last_execution_id ?? null)
    const ours = posted.map(envelope => envelope.request.labels.last_execution_id ?? null)
    expect(agyIds.map(id => id !== null)).toEqual([false, false, false, true, true])
    expect(ours.map(id => id !== null)).toEqual([false, false, false, true, true])
    expect(ours[3]).toBe(ours[4])
    expect(ours[3]).toBe(stableUuid('antigravity-execution:cassette-prompt-0'))
  })

  test("Claude: the thought text goes back with agy's signature on the call that followed it", async () => {
    const posted = await replay(claudeFixture as Fixture, 'claude-opus-4-6-thinking')
    expect(posted[1]!.request.contents[1]).toEqual(claudeFixture.exchanges[1]!.request.request.contents[1])
    expect(posted[1]!.request.contents[1].parts.map(partShape)).toEqual(['text,thought', 'functionCall{id,name,args},thoughtSignature'])
    // The call that came without thinking keeps no signature: no synthetic one on Claude.
    expect(posted[2]!.request.contents[3].parts).toEqual([
      { functionCall: { id: 'toolu_vrtx_01HLC6uYZdBq5XjQBJzc6PTL', name: 'read_file', args: { Path: '/work/notes2.txt' } } },
    ])
  })
})
