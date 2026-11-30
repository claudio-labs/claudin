// The native Gemini transport end to end through the shim client: what goes on
// the wire, and what comes back as Anthropic events. Same harness as the
// openaiShim suites, so the active profile comes from the CLAUDIN_USE_GEMINI /
// GEMINI_* envs.

import { describe, expect, test } from 'bun:test'

import { extractRateLimitInfo, isQuotaExhaustedError } from 'src/providers/rateLimitInfo.js'
import {
  createOpenAIShimClient,
  makeSseResponse,
  useShimHarness,
  type FetchType,
  type OpenAIShimClient,
} from 'src/providers/shims/openaiShim/__testutils__/shimHarness.js'

useShimHarness()

const NATIVE_BASE = 'https://generativelanguage.googleapis.com/v1beta'

type Captured = { url: string; headers: Record<string, string>; body: Record<string, any> }

function useGemini(baseUrl = NATIVE_BASE, model = 'gemini-3-flash-preview'): void {
  process.env.CLAUDIN_USE_GEMINI = '1'
  process.env.GEMINI_BASE_URL = baseUrl
  process.env.GEMINI_MODEL = model
  process.env.GEMINI_API_KEY = 'gemini-test-key'
}

function captureFetch(respond: () => Response): Captured[] {
  const calls: Captured[] = []
  globalThis.fetch = (async (input, init) => {
    calls.push({
      url: String(input),
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : {},
    })
    return respond()
  }) as FetchType
  return calls
}

function sse(chunks: unknown[]): Response {
  return makeSseResponse(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`))
}

async function collect(stream: AsyncIterable<Record<string, unknown>>): Promise<Record<string, unknown>[]> {
  const events: Record<string, unknown>[] = []
  for await (const event of stream) events.push(event)
  return events
}

const client = () => createOpenAIShimClient({}) as OpenAIShimClient

describe('the native Gemini request', () => {
  test('streams from models/{m}:streamGenerateContent with the API key header', async () => {
    useGemini()
    const calls = captureFetch(() => sse([{ candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] }]))

    const response = await client().beta.messages.create({
      model: 'gemini-3-flash-preview',
      system: 'be brief',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [
        {
          name: 'Read',
          description: 'read a file',
          input_schema: {
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: { file_path: { type: 'string' } },
            required: ['file_path'],
          },
        },
      ],
      max_tokens: 1024,
      stream: true,
    }).withResponse()
    await collect(response.data)

    expect(calls).toHaveLength(1)
    const [call] = calls
    expect(call!.url).toBe(`${NATIVE_BASE}/models/gemini-3-flash-preview:streamGenerateContent?alt=sse`)
    expect(call!.headers['x-goog-api-key']).toBe('gemini-test-key')
    expect(call!.headers.Authorization).toBeUndefined()
    expect(call!.body).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
      systemInstruction: { parts: [{ text: 'be brief' }] },
      tools: [
        {
          functionDeclarations: [
            {
              name: 'Read',
              description: 'read a file',
              parametersJsonSchema: {
                type: 'object',
                properties: { file_path: { type: 'string' } },
                required: ['file_path'],
              },
            },
          ],
        },
      ],
      generationConfig: {
        maxOutputTokens: 1024,
        thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true },
      },
    })
  })

  test('replays history: signatures on calls, no thinking text, responses under the call name', async () => {
    useGemini()
    const calls = captureFetch(() => sse([{ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }]))

    const response = await client().beta.messages.create({
      model: 'gemini-3-flash-preview',
      messages: [
        { role: 'user', content: 'read two files' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'I should read both.', signature: 'sig-thought' },
            { type: 'tool_use', id: 'call_a', name: 'Read', input: { file_path: '/a' }, signature: 'sig-a' },
            { type: 'tool_use', id: 'call_b', name: 'Read', input: { file_path: '/b' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_a', content: 'A' },
            { type: 'tool_result', tool_use_id: 'call_b', content: [{ type: 'text', text: 'boom' }], is_error: true },
          ],
        },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_c', name: 'Read', input: { file_path: '/c' } }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_c', content: 'C' }] },
      ],
      max_tokens: 64,
      stream: true,
    }).withResponse()
    await collect(response.data)

    expect(calls[0]!.body.contents).toEqual([
      { role: 'user', parts: [{ text: 'read two files' }] },
      {
        role: 'model',
        parts: [
          { functionCall: { id: 'call_a', name: 'Read', args: { file_path: '/a' } }, thoughtSignature: 'sig-a' },
          { functionCall: { id: 'call_b', name: 'Read', args: { file_path: '/b' } } },
        ],
      },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'call_a', name: 'Read', response: { output: 'A' } } },
          { functionResponse: { id: 'call_b', name: 'Read', response: { error: 'boom' } } },
        ],
      },
      {
        role: 'model',
        parts: [
          {
            functionCall: { id: 'call_c', name: 'Read', args: { file_path: '/c' } },
            thoughtSignature: 'skip_thought_signature_validator',
          },
        ],
      },
      { role: 'user', parts: [{ functionResponse: { id: 'call_c', name: 'Read', response: { output: 'C' } } }] },
    ])
  })

  test('a profile on the OpenAI-compatible endpoint keeps Chat Completions', async () => {
    useGemini('https://generativelanguage.googleapis.com/v1beta/openai')
    const calls = captureFetch(
      () =>
        new Response(
          JSON.stringify({
            id: 'chatcmpl-1',
            model: 'gemini-3-flash-preview',
            choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
    )
    await client().beta.messages.create({
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 64,
      stream: false,
    })
    expect(calls[0]!.url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
  })

  // The compat surface lives under /openai, so a profile stored with the
  // native URL must not post to /v1beta/chat/completions.
  test('CLAUDIN_GEMINI_NATIVE=0 sends a native profile to the OpenAI-compatible endpoint', async () => {
    useGemini()
    process.env.CLAUDIN_GEMINI_NATIVE = '0'
    try {
      const calls = captureFetch(
        () =>
          new Response(
            JSON.stringify({
              id: 'chatcmpl-1',
              model: 'gemini-3-flash-preview',
              choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            }),
            { headers: { 'Content-Type': 'application/json' } },
          ),
      )
      await client().beta.messages.create({
        model: 'gemini-3-flash-preview',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 64,
        stream: false,
      })
      expect(calls[0]!.url).toBe(`${NATIVE_BASE}/openai/chat/completions`)
    } finally {
      delete process.env.CLAUDIN_GEMINI_NATIVE
    }
  })

  test('an HTTP error becomes an APIError with the status and the body', async () => {
    useGemini()
    captureFetch(
      () =>
        new Response(JSON.stringify({ error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } }), {
          status: 429,
        }),
    )
    const error = await client()
      .beta.messages.create({
        model: 'gemini-3-flash-preview',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 64,
        stream: false,
      })
      .catch((e: unknown) => e)
    expect((error as { status?: number }).status).toBe(429)
    expect(String((error as Error).message)).toContain('Resource exhausted')
  })
})

describe('the native Gemini reply', () => {
  test('thoughts, text and a call stream as Anthropic blocks, with signatures and usage', async () => {
    useGemini()
    captureFetch(() =>
      sse([
        { candidates: [{ content: { role: 'model', parts: [{ text: '**Planning**', thought: true }] } }] },
        { candidates: [{ content: { role: 'model', parts: [{ text: 'Reading it.', thoughtSignature: 'sig-1' }] } }] },
        {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ functionCall: { name: 'Read', args: { file_path: '/x' } }, thoughtSignature: 'sig-2' }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: 1000,
            cachedContentTokenCount: 800,
            candidatesTokenCount: 20,
            thoughtsTokenCount: 30,
          },
        },
      ]),
    )

    const response = await client().beta.messages.create({
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'read /x' }],
      max_tokens: 64,
      stream: true,
    }).withResponse()
    const events = await collect(response.data)

    const toolStart = events.find(
      e => e.type === 'content_block_start' && (e.content_block as { type: string }).type === 'tool_use',
    )!
    expect(events.map(e => e.type === 'content_block_delta' ? (e.delta as { type: string }).type : e.type)).toEqual([
      'message_start',
      'content_block_start',
      'thinking_delta',
      'signature_delta',
      'content_block_stop',
      'content_block_start',
      'text_delta',
      'content_block_stop',
      'content_block_start',
      'input_json_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ])
    expect(events[3]).toMatchObject({ delta: { type: 'signature_delta', signature: 'sig-1' } })
    expect(toolStart.content_block).toMatchObject({ type: 'tool_use', name: 'Read', signature: 'sig-2' })
    expect(events.at(-2)).toEqual({
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { input_tokens: 200, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 800 },
    })
  })

  test('an empty MALFORMED_FUNCTION_CALL reply is an error the stream retry picks up', async () => {
    useGemini()
    captureFetch(() => sse([{ candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL' }] }]))
    const response = await client().beta.messages.create({
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'go' }],
      max_tokens: 64,
      stream: true,
    }).withResponse()
    const error = await collect(response.data).catch((e: unknown) => e)
    expect((error as { status?: number }).status).toBe(500)
    expect(String((error as Error).message)).toContain('MALFORMED_FUNCTION_CALL')
  })

  test('a thought part that carries its own signature signs the thinking block it opened', async () => {
    useGemini()
    captureFetch(() =>
      sse([
        { candidates: [{ content: { parts: [{ text: 'plan', thought: true, thoughtSignature: 'sig-own' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'Answer.' }] }, finishReason: 'STOP' }] },
      ]),
    )
    const response = await client().beta.messages.create({
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'go' }],
      max_tokens: 64,
      stream: true,
    }).withResponse()
    const deltas = (await collect(response.data))
      .filter(e => e.type === 'content_block_delta')
      .map((e): Record<string, unknown> => ({ index: e.index, ...(e.delta as Record<string, unknown>) }))
    expect(deltas).toEqual([
      { index: 0, type: 'thinking_delta', thinking: 'plan' },
      { index: 0, type: 'signature_delta', signature: 'sig-own' },
      { index: 1, type: 'text_delta', text: 'Answer.' },
    ])
  })

  test('the non-streaming body converts to one Anthropic message', async () => {
    useGemini()
    const calls = captureFetch(
      () =>
        new Response(
          JSON.stringify({
            responseId: 'resp-1',
            modelVersion: 'gemini-3-flash-preview',
            candidates: [
              {
                content: {
                  parts: [
                    { text: 'think', thought: true },
                    { text: 'Done.', thoughtSignature: 'sig-t' },
                  ],
                },
                finishReason: 'MAX_TOKENS',
              },
            ],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
    )
    const message = await client().beta.messages.create({
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'go' }],
      max_tokens: 64,
      stream: false,
    })
    expect(calls[0]!.url).toBe(`${NATIVE_BASE}/models/gemini-3-flash-preview:generateContent`)
    expect(message).toEqual({
      id: 'resp-1',
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'think', signature: 'sig-t' },
        { type: 'text', text: 'Done.' },
      ],
      model: 'gemini-3-flash-preview',
      stop_reason: 'max_tokens',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    })
  })

  // The fallback after a failed stream must keep what the next request replays:
  // Gemini's call id and the call's thought signature.
  test('the non-streaming body: calls become tool_use with their id, args and signature', async () => {
    useGemini()
    captureFetch(
      () =>
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: 'first', thought: true },
                    { functionCall: { id: 'call_1', name: 'Read', args: { file_path: '/a' } }, thoughtSignature: 'sig-c' },
                    { text: 'again', thought: true },
                    { functionCall: { name: 'Glob' } },
                  ],
                },
                finishReason: 'STOP',
              },
            ],
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
    )
    const message = (await client().beta.messages.create({
      model: 'gemini-3-flash-preview',
      messages: [{ role: 'user', content: 'go' }],
      max_tokens: 64,
      stream: false,
    })) as { content: Array<Record<string, unknown>>; stop_reason: string; model: string }

    expect(message.stop_reason).toBe('tool_use')
    expect(message.model).toBe('gemini-3-flash-preview')
    // A thought after a call opens a new thinking block instead of extending the first.
    expect(message.content.slice(0, 3)).toEqual([
      { type: 'thinking', thinking: 'first', signature: '' },
      { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: '/a' }, signature: 'sig-c' },
      { type: 'thinking', thinking: 'again', signature: '' },
    ])
    // No id from Gemini: one is made up; no args: an empty input; no signature: none.
    expect(message.content[3]).toEqual({ type: 'tool_use', id: expect.stringMatching(/^toolu_gemini_/), name: 'Glob', input: {} })
    expect(message.content).toHaveLength(4)
  })

  test('a blocked prompt is a 400 with the reason', async () => {
    useGemini()
    captureFetch(
      () =>
        new Response(JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }), {
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    const error = await client()
      .beta.messages.create({
        model: 'gemini-3-flash-preview',
        messages: [{ role: 'user', content: 'go' }],
        max_tokens: 64,
        stream: false,
      })
      .catch((e: unknown) => e)
    expect((error as { status?: number }).status).toBe(400)
    expect(String((error as Error).message)).toContain('SAFETY')
  })
})

// gemini-cli retries an empty reply with a nudge at the end of the request
// (geminiChat.ts applyRetryNudge). Here the retry is streaming.ts asking the
// client again with the same messages; each test uses its own prompt, since
// what is pending is keyed by the request's contents.
describe('retrying an empty Gemini reply', () => {
  const EMPTY_NUDGE =
    '[System: You previously returned an empty response with no text or thoughts. Please ensure you provide your final answer or call a tool now.]'
  const THINKING_NUDGE =
    '[System: You previously generated thoughts but failed to provide a final user-facing response. Please ensure you provide your final answer or call a tool now.]'
  const EMPTY_STOP = () => sse([{ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }])
  const THOUGHT_STOP = () =>
    sse([{ candidates: [{ content: { parts: [{ text: 'plan', thought: true }] }, finishReason: 'STOP' }] }])
  const TEXT_STOP = () => sse([{ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }])

  function captureSequence(replies: Array<() => Response>): Captured[] {
    let next = 0
    return captureFetch(() => replies[Math.min(next++, replies.length - 1)]!())
  }

  async function ask(messages: unknown[], stream = true, system?: string): Promise<unknown> {
    if (!stream) {
      return client()
        .beta.messages.create({ model: 'gemini-3-flash-preview', messages, max_tokens: 32, stream: false })
        .then(() => undefined, (e: unknown) => e)
    }
    const response = await client()
      .beta.messages.create({ model: 'gemini-3-flash-preview', ...(system && { system }), messages, max_tokens: 64, stream: true })
      .withResponse()
    return collect(response.data).then(() => undefined, (e: unknown) => e)
  }

  const lastParts = (call: Captured) => call.body.contents.at(-1).parts

  const TOOL_ROUND = [
    { role: 'user', content: 'read it' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_n', name: 'Read', input: { file_path: '/n' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_n', content: 'N' }] },
  ]

  test('the retry ends with the nudge; the request after a real reply does not', async () => {
    useGemini()
    const messages = [{ role: 'user', content: 'empty-then-ok' }]
    const calls = captureSequence([EMPTY_STOP, TEXT_STOP, TEXT_STOP])

    expect(await ask(messages)).toMatchObject({ status: 500 })
    expect(await ask(messages)).toBeUndefined()
    await ask(messages)

    expect(lastParts(calls[0]!)).toEqual([{ text: 'empty-then-ok' }])
    expect(lastParts(calls[1]!)).toEqual([{ text: 'empty-then-ok' }, { text: `\n${EMPTY_NUDGE}` }])
    expect(lastParts(calls[2]!)).toEqual([{ text: 'empty-then-ok' }])
  })

  test('a reply that only thought gets the thinking nudge', async () => {
    useGemini()
    const messages = [{ role: 'user', content: 'thought-only' }]
    const calls = captureSequence([THOUGHT_STOP, TEXT_STOP])

    expect(await ask(messages)).toMatchObject({ status: 500 })
    await ask(messages)
    expect(lastParts(calls[1]!).at(-1)).toEqual({ text: `\n${THINKING_NUDGE}` })
  })

  test('the non-streaming fallback carries the nudge too', async () => {
    useGemini()
    const messages = [{ role: 'user', content: 'empty-then-fallback' }]
    const calls = captureSequence([
      EMPTY_STOP,
      () =>
        new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }), {
          headers: { 'Content-Type': 'application/json' },
        }),
    ])

    await ask(messages)
    expect(await ask(messages, false)).toBeUndefined()
    expect(calls[1]!.url).toEndWith(':generateContent')
    expect(lastParts(calls[1]!).at(-1)).toEqual({ text: `\n${EMPTY_NUDGE}` })
  })

  test('after a tool result the thinking nudge follows the function response in the same turn', async () => {
    useGemini()
    const calls = captureSequence([THOUGHT_STOP, TEXT_STOP])

    expect(await ask(TOOL_ROUND)).toMatchObject({ status: 500 })
    await ask(TOOL_ROUND)
    expect(calls[1]!.body.contents.at(-1)).toEqual({
      role: 'user',
      parts: [
        { functionResponse: { id: 'call_n', name: 'Read', response: { output: 'N' } } },
        { text: `\n${THINKING_NUDGE}` },
      ],
    })
  })

  // gemini-cli takes an empty answer to a function response as the reply
  // (isOriginalFunctionResponse); main ended the turn the same way.
  test('an empty reply to a tool result ends the turn', async () => {
    useGemini()
    const calls = captureSequence([EMPTY_STOP, TEXT_STOP])
    const toolRound = [...TOOL_ROUND.slice(0, 2), { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_n', content: 'N2' }] }]

    expect(await ask(toolRound)).toBeUndefined()
    await ask(toolRound)
    expect(calls[1]!.body.contents.at(-1).parts).toEqual([
      { functionResponse: { id: 'call_n', name: 'Read', response: { output: 'N2' } } },
    ])
  })

  // gemini-cli gives up after four attempts (MID_STREAM_RETRY_OPTIONS); the
  // fourth empty reply here is the reply, the way main ended the turn.
  test('the fourth empty reply to the same request is the reply', async () => {
    useGemini()
    const messages = [{ role: 'user', content: 'empty-four-times' }]
    const calls = captureSequence([EMPTY_STOP, EMPTY_STOP, EMPTY_STOP, EMPTY_STOP, EMPTY_STOP, TEXT_STOP])

    for (let attempt = 1; attempt <= 3; attempt++) {
      expect(await ask(messages)).toMatchObject({ status: 500 })
    }
    expect(await ask(messages)).toBeUndefined()
    expect(calls.map(call => lastParts(call).length)).toEqual([1, 2, 2, 2])

    // Settled: the same request starts over, without a nudge.
    expect(await ask(messages)).toMatchObject({ status: 500 })
    expect(lastParts(calls[4]!)).toEqual([{ text: 'empty-four-times' }])
    await ask(messages)
  })

  test('another system prompt with the same contents does not inherit the nudge', async () => {
    useGemini()
    const messages = [{ role: 'user', content: 'same-contents' }]
    const calls = captureSequence([EMPTY_STOP, TEXT_STOP, TEXT_STOP])

    expect(await ask(messages, true, 'You are agent A')).toMatchObject({ status: 500 })
    await ask(messages, true, 'You are agent B')
    await ask(messages, true, 'You are agent A')
    expect(lastParts(calls[1]!)).toEqual([{ text: 'same-contents' }])
    expect(lastParts(calls[2]!).at(-1)).toEqual({ text: `\n${EMPTY_NUDGE}` })
  })

  // useShimHarness clears and restores the switch (MANAGED_ENV).
  test('CLAUDIN_GEMINI_RETRY_NUDGE=0 retries the same request', async () => {
    useGemini()
    process.env.CLAUDIN_GEMINI_RETRY_NUDGE = '0'
    const messages = [{ role: 'user', content: 'no-nudge' }]
    const calls = captureSequence([EMPTY_STOP, TEXT_STOP])
    expect(await ask(messages)).toMatchObject({ status: 500 })
    await ask(messages)
    expect(lastParts(calls[1]!)).toEqual([{ text: 'no-nudge' }])
  })

  const JSON_REPLY = (parts: unknown[]) => () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }] }), {
      headers: { 'Content-Type': 'application/json' },
    })

  test('a non-streaming answer clears the nudge, like a streamed one', async () => {
    useGemini()
    const messages = [{ role: 'user', content: 'fallback-then-clean' }]
    const calls = captureSequence([JSON_REPLY([]), JSON_REPLY([{ text: 'ok' }]), JSON_REPLY([{ text: 'ok' }])])

    expect(await ask(messages, false)).toMatchObject({ status: 500 })
    expect(await ask(messages, false)).toBeUndefined()
    await ask(messages, false)
    expect(lastParts(calls[1]!).at(-1)).toEqual({ text: `\n${EMPTY_NUDGE}` })
    expect(lastParts(calls[2]!)).toEqual([{ text: 'fallback-then-clean' }])
  })

  test('a non-streaming thought-only answer to StructuredOutput is the answer', async () => {
    useGemini()
    captureSequence([JSON_REPLY([{ text: 'plan', thought: true }])])
    const error = await ask(
      [
        { role: 'user', content: 'json please' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'call_so2', name: 'StructuredOutput', input: { ok: true } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_so2', content: 'ok' }] },
      ],
      false,
    )
    expect(error).toBeUndefined()
  })

  test('a thought-only reply to a StructuredOutput result is the answer, not a retry', async () => {
    useGemini()
    captureSequence([THOUGHT_STOP])
    const error = await ask([
      { role: 'user', content: 'answer in json' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_so', name: 'StructuredOutput', input: { ok: true } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_so', content: 'Structured output provided successfully' }] },
    ])
    expect(error).toBeUndefined()
  })
})

describe("the native Gemini 429, as withRetry reads it", () => {
  test('a per-minute free-tier quota is a window, not spent billing', async () => {
    useGemini()
    captureFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 429,
              message:
                'You exceeded your current quota, please check your plan and billing details.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 2\nPlease retry in 56.185908122s.',
              status: 'RESOURCE_EXHAUSTED',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                  violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '2' }],
                },
                { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '56s' },
              ],
            },
          }),
          { status: 429 },
        ),
    )
    const error = await client()
      .beta.messages.create({
        model: 'gemini-3-flash-preview',
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 64,
        stream: false,
      })
      .catch((e: unknown) => e)
    const now = Date.now()
    expect(isQuotaExhaustedError(error)).toBe(false)
    expect(extractRateLimitInfo(error, now)).toMatchObject({ kind: 'window', resetsAtMs: now + 56_000 })
  })
})
