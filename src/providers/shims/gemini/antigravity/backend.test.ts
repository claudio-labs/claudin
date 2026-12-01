import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { APIError } from '@anthropic-ai/sdk'
import { getSessionId } from 'src/platform/bootstrap/state.js'
import { resetGlobalConfigForTests, saveGlobalConfig } from 'src/platform/config/config.js'
import { invalidateActiveProviderCache } from 'src/providers/presets/activeProvider.js'
import type { ResolvedProviderRequest } from 'src/providers/presets/providerConfig.js'
import { performAntigravityRequest } from 'src/providers/shims/gemini/antigravity/backend.js'
import {
  AntigravityRefusedError,
  _resetAntigravityAccountForTesting,
} from 'src/providers/shims/gemini/antigravity/codeAssist.js'
import {
  _resetAntigravityConversationsForTesting,
  ANTIGRAVITY_BASE_URL,
  antigravitySessionId,
  antigravityUserAgent,
  stableUuid,
} from 'src/providers/shims/gemini/antigravity/identity.js'
import { fakeCodeAssist, sseResponse } from 'src/providers/shims/gemini/antigravity/__testutils__/fakeCodeAssist.js'
import { geminiRequestKey } from 'src/providers/shims/gemini/retryNudge.js'

type Json = Record<string, any>

beforeEach(() => {
  _resetAntigravityAccountForTesting()
  _resetAntigravityConversationsForTesting()
})
afterEach(() => {
  _resetAntigravityAccountForTesting()
  _resetAntigravityConversationsForTesting()
})

function requestFor(model: string, effort?: string): ResolvedProviderRequest {
  return {
    transport: 'chat_completions',
    requestedModel: model,
    resolvedModel: model,
    baseUrl: ANTIGRAVITY_BASE_URL,
    ...(effort && { reasoning: { effort: effort as never } }),
  }
}

const params = (extra: Json = {}) => ({
  model: 'gemini-4-hydrogen',
  system: 'Be brief.',
  messages: [{ role: 'user', content: 'hi' }],
  max_tokens: 1000,
  stream: true,
  ...extra,
})

describe('performAntigravityRequest: what it posts', () => {
  test("the agy envelope on streamGenerateContent?alt=sse, with agy's User-Agent and the login's token", async () => {
    const { deps, calls, generations } = fakeCodeAssist({ token: 'ya29.tok' })
    await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params() }, deps)

    // The account loads first, as agy does at startup.
    expect(calls.slice(0, 2).map(call => call.method)).toEqual(['loadCodeAssist', 'fetchAvailableModels'])
    const [sent] = generations()
    expect(sent!.request.url).toBe(`${ANTIGRAVITY_BASE_URL}:streamGenerateContent?alt=sse`)
    expect(sent!.request.method).toBe('POST')
    expect(sent!.request.userAgent).toBe(antigravityUserAgent())
    expect(sent!.request.authorization).toBe('Bearer ya29.tok')
    // protojson: `, ` between members.
    expect(sent!.body.startsWith('{"project":"aicode-consumers", "requestId":"agent/')).toBe(true)

    const envelope = JSON.parse(sent!.body) as Json
    const session = getSessionId()
    const trajectory = stableUuid(`antigravity-trajectory:${session}`)
    expect(Object.keys(envelope)).toEqual(['project', 'requestId', 'request', 'model', 'userAgent', 'requestType'])
    expect(envelope).toMatchObject({ project: 'aicode-consumers', model: 'gemini-4-hydrogen-high', userAgent: 'antigravity', requestType: 'agent' })
    expect(envelope.requestId).toMatch(new RegExp(`^agent/${session}/\\d+/${trajectory}/1$`))
    expect(Object.keys(envelope.request)).toEqual(['contents', 'systemInstruction', 'labels', 'generationConfig', 'sessionId'])
    expect(envelope.request.sessionId).toBe(antigravitySessionId(session))
    expect(envelope.request.systemInstruction).toEqual({ role: 'user', parts: [{ text: 'Be brief.' }] })
    expect(envelope.request.contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }])
    expect(envelope.request.labels).toEqual({
      cascade_id: session,
      last_step_index: '0',
      model_enum: 'MODEL_PLACEHOLDER_M525',
      request_id: `${trajectory}-0`,
      root_cascade_id: session,
      trajectory_id: trajectory,
      trajectory_source: 'CORTEX_TRAJECTORY_SOURCE_CLI',
      used_claude: 'false',
      used_claude_conservative: 'false',
      used_non_gemini_model: 'false',
    })
    // The catalog's thinking setting, not the Gemini table's.
    expect(envelope.request.generationConfig).toEqual({ maxOutputTokens: 1000, thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' } })
  })

  test.each([
    ['low', 'gemini-4-hydrogen-low', { includeThoughts: true, thinkingLevel: 'LOW' }],
    ['medium', 'gemini-4-hydrogen-medium', { includeThoughts: true, thinkingLevel: 'MEDIUM' }],
    ['xhigh', 'gemini-4-hydrogen-xhigh', { includeThoughts: true, thinkingLevel: 100 }],
    ['max', 'gemini-4-hydrogen-xhigh', { includeThoughts: true, thinkingLevel: 100 }],
  ])('effort %s sends the %s variant with its thinking setting', async (effort, variant, thinking) => {
    const { deps, generations } = fakeCodeAssist()
    await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen', effort), params: params() }, deps)
    const envelope = JSON.parse(generations()[0]!.body) as Json
    expect(envelope.model).toBe(variant)
    expect(envelope.request.generationConfig.thinkingConfig).toEqual(thinking)
  })

  test('thinking off: thoughts off, the setting kept', async () => {
    const { deps, generations } = fakeCodeAssist()
    await performAntigravityRequest(
      { request: requestFor('gemini-4-hydrogen', 'low'), params: params({ thinking: { type: 'disabled' } }) },
      deps,
    )
    expect(JSON.parse(generations()[0]!.body).request.generationConfig.thinkingConfig).toEqual({ includeThoughts: false, thinkingLevel: 'LOW' })
  })

  test('a catalog model with no thinking setting sends no thinkingConfig', async () => {
    const { deps, generations } = fakeCodeAssist()
    // The account load happens first; then the catalog has a model with neither field.
    await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params() }, deps)
    const { setAntigravityCatalog, getAntigravityCatalog } = await import('src/providers/shims/gemini/antigravity/catalog.js')
    const catalog = getAntigravityCatalog()!
    const models = new Map(catalog.models)
    models.set('plain', { id: 'plain', displayName: 'Plain', family: 'gemini' })
    setAntigravityCatalog({ ...catalog, models })
    await performAntigravityRequest({ request: requestFor('plain', 'high'), params: params({ model: 'plain' }) }, deps)
    expect(JSON.parse(generations()[1]!.body).request.generationConfig).toEqual({ maxOutputTokens: 1000 })
  })

  test("a model the account's list no longer has goes as the list's default, at the session effort", async () => {
    const { deps, generations } = fakeCodeAssist()
    await performAntigravityRequest({ request: requestFor('gemini-9-unknown', 'low'), params: params({ model: 'gemini-9-unknown' }) }, deps)
    const envelope = JSON.parse(generations()[0]!.body) as Json
    expect(envelope.model).toBe('gemini-4-hydrogen-low')
    expect(envelope.request.labels.model_enum).toBe('MODEL_PLACEHOLDER_M527')
    expect(envelope.request.labels.used_claude).toBe('false')
    expect(envelope.request.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'LOW' })
  })

  test('with no default in the list, an unknown id goes by its own name; a Claude one still counts as Claude', async () => {
    const { deps, generations } = fakeCodeAssist({ catalog: { defaultAgentModelId: undefined } })
    await performAntigravityRequest({ request: requestFor('gemini-9-unknown', 'low'), params: params({ model: 'gemini-9-unknown' }) }, deps)
    await performAntigravityRequest({ request: requestFor('claude-x-9'), params: params({ model: 'claude-x-9' }) }, deps)
    const [unknown, claude] = generations().map(call => JSON.parse(call.body) as Json)
    expect(unknown!.model).toBe('gemini-9-unknown')
    expect(unknown!.request.labels).not.toHaveProperty('model_enum')
    expect(unknown!.request.generationConfig.thinkingConfig).toBeDefined()
    expect(claude!.request.labels.used_claude).toBe('true')
  })

  test('Claude: the thought goes back as text, its signature on the first call; no synthetic signature', async () => {
    const { deps, generations } = fakeCodeAssist()
    const history = [
      { role: 'user', content: 'read both' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Reading the first.', signature: 'SIG_3' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { path: 'a' } },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'mango' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_2', name: 'Read', input: { path: 'b' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_2', content: 'kiwi' }] },
    ]
    await performAntigravityRequest(
      { request: requestFor('claude-opus-4-6-thinking', 'high'), params: params({ model: 'claude-opus-4-6-thinking', messages: history }) },
      deps,
    )
    const envelope = JSON.parse(generations()[0]!.body) as Json
    expect(envelope.request.contents[1]).toEqual({
      role: 'model',
      parts: [
        { text: 'Reading the first.', thought: true },
        { functionCall: { id: 'toolu_1', name: 'Read', args: { path: 'a' } }, thoughtSignature: 'SIG_3' },
      ],
    })
    expect(envelope.request.contents[3]).toEqual({ role: 'model', parts: [{ functionCall: { id: 'toolu_2', name: 'Read', args: { path: 'b' } } }] })
    expect(envelope.request.generationConfig.thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 1024 })
    expect(envelope.request.labels).toMatchObject({ model_enum: 'MODEL_PLACEHOLDER_M26', used_claude: 'true', last_step_index: '4' })
    expect(envelope.requestId.endsWith('/5')).toBe(true)
  })

  test('Gemini keeps its own history rules: no thought text, a synthetic signature on an unsigned call', async () => {
    const { deps, generations } = fakeCodeAssist()
    const history = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hidden', signature: 'S' },
          { type: 'tool_use', id: 'c1', name: 'Read', input: {} },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'x' }] },
    ]
    await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params({ messages: history }) }, deps)
    expect(JSON.parse(generations()[0]!.body).request.contents[1].parts).toEqual([
      { functionCall: { id: 'c1', name: 'Read', args: {} }, thoughtSignature: 'skip_thought_signature_validator' },
    ])
  })

  test('the account loads once per process; later requests count on the same conversation', async () => {
    const { deps, calls, generations } = fakeCodeAssist()
    await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params() }, deps)
    await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params() }, deps)
    expect(calls.filter(call => call.method === 'loadCodeAssist')).toHaveLength(1)
    const [first, second] = generations().map(call => JSON.parse(call.body) as Json)
    expect(first!.request.sessionId).toBe(second!.request.sessionId)
    expect(first!.request.labels.request_id.endsWith('-0')).toBe(true)
    expect(second!.request.labels.request_id.endsWith('-1')).toBe(true)
  })
})

describe("performAntigravityRequest: the session's effort on the first request", () => {
  afterEach(() => {
    resetGlobalConfigForTests()
    invalidateActiveProviderCache()
  })

  // The shim resolves the effort before this request loads the catalog, so on
  // a process's first request a family's xhigh arrives as high.
  test("the session's xhigh reaches the xhigh variant though the shim sent high", async () => {
    saveGlobalConfig(current => ({
      ...current,
      providerProfiles: [
        { id: 'ag', name: 'Google Antigravity', provider: 'gemini', baseUrl: ANTIGRAVITY_BASE_URL, model: 'gemini-4-hydrogen', apiKey: '' },
      ],
      activeProviderProfileId: 'ag',
    }))
    invalidateActiveProviderCache()
    const { deps, generations } = fakeCodeAssist()
    await performAntigravityRequest(
      { request: requestFor('gemini-4-hydrogen', 'high'), params: params({ effortValue: 'xhigh' }) },
      deps,
    )
    expect(JSON.parse(generations()[0]!.body).model).toBe('gemini-4-hydrogen-xhigh')
  })
})

describe('performAntigravityRequest: what it hands back', () => {
  const events = [
    { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }] }, traceId: 't', metadata: {} },
    {
      response: { candidates: [{ content: { role: 'model', parts: [{ text: 'lo', thoughtSignature: 'S' }] }, finishReason: 'STOP' }], usageMetadata: { totalTokenCount: 3 } },
      traceId: 't',
      metadata: {},
    },
  ]

  test('a stream: the events without their envelope, and the request key of the body', async () => {
    const { deps, generations } = fakeCodeAssist({ stream: () => sseResponse(events) })
    const { response, requestKey } = await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params() }, deps)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(await response.text()).toBe(events.map(event => `data: ${JSON.stringify(event.response)}\n\n`).join(''))
    const sent = (JSON.parse(generations()[0]!.body) as Json).request
    const { labels: _labels, sessionId: _session, systemInstruction, ...rest } = sent
    const { role: _role, ...system } = systemInstruction
    expect(requestKey).toBe(geminiRequestKey({ ...rest, systemInstruction: system }))
  })

  test('not streaming: still asked for a stream, handed back as one response', async () => {
    const { deps, generations } = fakeCodeAssist({ stream: () => sseResponse(events) })
    const { response } = await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params({ stream: false }) }, deps)
    expect(generations()[0]!.request.url.endsWith(':streamGenerateContent?alt=sse')).toBe(true)
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(await response.json()).toEqual({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Hello', thoughtSignature: 'S' }] }, finishReason: 'STOP' }],
      usageMetadata: { totalTokenCount: 3 },
    })
  })

  test('a bare 429 while the model has quota is a final refusal, not an APIError for the retry layer', async () => {
    const { deps } = fakeCodeAssist({
      stream: () =>
        Response.json(
          { error: { code: 429, message: 'Resource has been exhausted (e.g. check quota).', status: 'RESOURCE_EXHAUSTED' } },
          { status: 429 },
        ),
    })
    const error = (await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params() }, deps).catch(
      (e: unknown) => e,
    )) as Error
    // The fixture's hydrogen models carry 89% of their window left.
    expect(error).toBeInstanceOf(AntigravityRefusedError)
    expect(error).not.toBeInstanceOf(APIError)
    expect(error.message).toContain('gemini-4-hydrogen-high still has 89% of its quota')
  })

  test('an error answer that names a limit is an APIError with the status and the body', async () => {
    const { deps } = fakeCodeAssist({
      stream: () =>
        Response.json(
          {
            error: {
              code: 429,
              message: 'You have exhausted your capacity on this model. Resets in 0s.',
              status: 'RESOURCE_EXHAUSTED',
              details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED' }],
            },
          },
          { status: 429 },
        ),
    })
    const error = (await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params() }, deps).catch(
      (e: unknown) => e,
    )) as APIError
    expect(error).toBeInstanceOf(APIError)
    expect(error.status).toBe(429)
    // A JSON body is kept as the error object (Google's quota rules read its
    // shape), and APIError then writes its message from it, not from ours.
    expect(error.error).toEqual({
      error: {
        code: 429,
        message: 'You have exhausted your capacity on this model. Resets in 0s.',
        status: 'RESOURCE_EXHAUSTED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED' }],
      },
    })
    expect(error.message).toContain('429')
    expect(error.message).toContain('exhausted your capacity')
  })

  test("a 403 TOS_VIOLATION names Google's suspension", async () => {
    const body = JSON.stringify({
      error: { code: 403, message: 'This service has been disabled in this account for violation of Terms of Service.', status: 'PERMISSION_DENIED', details: [{ reason: 'TOS_VIOLATION' }] },
    })
    const { deps } = fakeCodeAssist({ stream: () => new Response(body, { status: 403 }) })
    const error = (await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params() }, deps).catch(
      (e: unknown) => e,
    )) as APIError
    expect(error).toBeInstanceOf(APIError)
    expect(error.status).toBe(403)
    expect(error.message).toContain('Google suspended Antigravity for this account')
    expect(error.message).toContain('violation of Terms of Service')
  })

  test('a 403 without the ToS reason is a plain API error', async () => {
    const { deps } = fakeCodeAssist({ stream: () => new Response('forbidden', { status: 403 }) })
    const error = (await performAntigravityRequest({ request: requestFor('gemini-4-hydrogen'), params: params() }, deps).catch(
      (e: unknown) => e,
    )) as APIError
    expect(error.message).toContain('Antigravity API error 403: forbidden')
  })
})
