import { describe, expect, test } from 'bun:test'
import claudeFixture from 'src/providers/shims/gemini/antigravity/__fixtures__/claude-multi-turn.json'
import geminiFixture from 'src/providers/shims/gemini/antigravity/__fixtures__/gemini-tool-turn.json'
import {
  agyJson,
  collapseAntigravityStream,
  unwrapAntigravityEvent,
  unwrapAntigravityStream,
  wrapAntigravityRequest,
} from 'src/providers/shims/gemini/antigravity/envelope.js'

type Json = Record<string, any>

/** Every object's key list, depth first, with the path that reached it. */
function keyOrders(value: unknown, path = '$', out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((item, i) => keyOrders(item, `${path}[${i}]`, out))
  else if (value && typeof value === 'object') {
    out.push(`${path}: ${Object.keys(value).join(',')}`)
    for (const [key, child] of Object.entries(value)) keyOrders(child, `${path}.${key}`, out)
  }
  return out
}

/** The same object with every key list sorted, so only agyJson's ordering decides. */
function shuffled(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shuffled)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .reverse()
        .map(key => [key, shuffled((value as Json)[key])]),
    )
  }
  return value
}

const AGY_REQUESTS: Array<[string, Json]> = [
  ...geminiFixture.exchanges.map((exchange, i) => [`gemini #${i}`, exchange.request] as [string, Json]),
  ...claudeFixture.exchanges.map((exchange, i) => [`claude #${i}`, exchange.request] as [string, Json]),
]

// The schemas inside functionDeclarations and the tool outputs are Google's
// Struct / Schema maps, whose keys protojson sorts; the request around them is
// in proto order, which is what the fixtures carry.
function outsideSchemas(line: string): boolean {
  return !line.includes('.parameters') && !line.includes('.response') && !line.includes('.args')
}

describe('agyJson', () => {
  test('`, ` between members, none after the colon, plain JSON otherwise', () => {
    expect(agyJson({ b: [1, 'x', null, true], a: { y: 1, x: 2 } })).toBe('{"a":{"x":2, "y":1}, "b":[1, "x", null, true]}')
    expect(JSON.parse(agyJson({ b: [1, 'x'], a: { y: 1 } }))).toEqual({ b: [1, 'x'], a: { y: 1 } })
    expect(agyJson('a "quote"')).toBe('"a \\"quote\\""')
    expect(agyJson(undefined)).toBe('null')
    expect(agyJson([])).toBe('[]')
    expect(agyJson({})).toBe('{}')
  })

  test('an undefined member is left out, as JSON.stringify does', () => {
    expect(agyJson({ a: 1, b: undefined })).toBe('{"a":1}')
  })

  test.each(AGY_REQUESTS)("%s: the envelope's key order is agy's, whatever order it was built in", (_name, request) => {
    const written = JSON.parse(agyJson(shuffled(request))) as Json
    expect(keyOrders(written).filter(outsideSchemas)).toEqual(keyOrders(request).filter(outsideSchemas))
    expect(written).toEqual(request)
  })

  test('the fields agy orders, spelled out', () => {
    const request = claudeFixture.exchanges[4]!.request as Json
    const written = JSON.parse(agyJson(shuffled(request))) as Json
    expect(Object.keys(written)).toEqual(['project', 'requestId', 'request', 'model', 'userAgent', 'requestType'])
    expect(Object.keys(written.request)).toEqual(['contents', 'systemInstruction', 'tools', 'labels', 'generationConfig', 'sessionId'])
    expect(Object.keys(written.request.systemInstruction)).toEqual(['role', 'parts'])
    expect(Object.keys(written.request.contents[1])).toEqual(['role', 'parts'])
    expect(Object.keys(written.request.contents[1].parts[0])).toEqual(['text', 'thought'])
    expect(Object.keys(written.request.contents[1].parts[1])).toEqual(['functionCall', 'thoughtSignature'])
    expect(Object.keys(written.request.contents[1].parts[1].functionCall)).toEqual(['id', 'name', 'args'])
    expect(Object.keys(written.request.contents[2].parts[0].functionResponse)).toEqual(['id', 'name', 'response'])
    expect(Object.keys(written.request.tools[0].functionDeclarations[0])).toEqual(['name', 'description', 'parameters'])
    expect(Object.keys(written.request.generationConfig)).toEqual(['maxOutputTokens', 'thinkingConfig'])
    expect(Object.keys(written.request.generationConfig.thinkingConfig)).toEqual(['includeThoughts', 'thinkingBudget'])
    // Labels have no proto order: sorted, as agy sends them.
    expect(Object.keys(written.request.labels)).toEqual(Object.keys(request.request.labels))
    expect(Object.keys(written.request.labels)).toEqual([...Object.keys(request.request.labels)].sort())
  })

  test('fields of a known object that agy has no order for come after the known ones, sorted', () => {
    expect(agyJson({ request: { zeta: 1, contents: [], alpha: 2, sessionId: '1' } })).toBe(
      '{"request":{"contents":[], "sessionId":"1", "alpha":2, "zeta":1}}',
    )
    expect(agyJson({ generationConfig: { topP: 1, temperature: 0, maxOutputTokens: 5, thinkingConfig: { thinkingLevel: 'HIGH', includeThoughts: true } } })).toBe(
      '{"generationConfig":{"maxOutputTokens":5, "temperature":0, "topP":1, "thinkingConfig":{"includeThoughts":true, "thinkingLevel":"HIGH"}}}',
    )
  })

  test("a free-form value is sorted at every depth, though its keys are proto field names", () => {
    // Proto order would put tools before labels and text before functionCall.
    const call = { functionCall: { name: 'Write', id: 'c1', args: { request: { tools: 1, labels: 2 }, parts: [{ text: 'a', functionCall: 'b' }] } } }
    expect(agyJson(call, 'parts')).toBe(
      '{"functionCall":{"id":"c1", "name":"Write", "args":{"parts":[{"functionCall":"b", "text":"a"}], "request":{"labels":2, "tools":1}}}}',
    )
    const schema = { functionDeclarations: [{ parametersJsonSchema: { type: 'object', properties: { request: { tools: 1, labels: 2 } } }, name: 'T' }] }
    expect(agyJson(schema)).toBe(
      '{"functionDeclarations":[{"name":"T", "parametersJsonSchema":{"properties":{"request":{"labels":2, "tools":1}}, "type":"object"}}]}',
    )
  })

  test('functionCallingConfig in proto order: mode, then the allowed names', () => {
    expect(agyJson({ toolConfig: { functionCallingConfig: { allowedFunctionNames: ['Read'], mode: 'ANY' } } })).toBe(
      '{"toolConfig":{"functionCallingConfig":{"mode":"ANY", "allowedFunctionNames":["Read"]}}}',
    )
  })
})

describe('wrapAntigravityRequest', () => {
  const body = {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    systemInstruction: { parts: [{ text: 'sys' }] },
    tools: [{ functionDeclarations: [] }],
    generationConfig: { maxOutputTokens: 10 },
  }
  const ids = { project: 'aicode-consumers', model: 'gemini-4-hydrogen-high', requestId: 'agent/c/1/t/1', sessionId: '-42', labels: { cascade_id: 'c' } }

  test('the body under request with labels and sessionId; systemInstruction with role user', () => {
    const envelope = wrapAntigravityRequest({ body, ...ids })
    expect(envelope).toEqual({
      project: 'aicode-consumers',
      requestId: 'agent/c/1/t/1',
      request: {
        contents: body.contents,
        systemInstruction: { role: 'user', parts: [{ text: 'sys' }] },
        tools: body.tools,
        generationConfig: body.generationConfig,
        labels: { cascade_id: 'c' },
        sessionId: '-42',
      },
      model: 'gemini-4-hydrogen-high',
      userAgent: 'antigravity',
      requestType: 'agent',
    })
  })

  test('no system prompt: no systemInstruction', () => {
    const { systemInstruction: _drop, ...rest } = body
    expect(wrapAntigravityRequest({ body: rest, ...ids }).request).not.toHaveProperty('systemInstruction')
  })
})

describe('unwrapAntigravityEvent', () => {
  test('the inner response; anything else as it came', () => {
    expect(unwrapAntigravityEvent('{"response":{"candidates":[]},"traceId":"t"}')).toBe('{"candidates":[]}')
    expect(unwrapAntigravityEvent('{"candidates":[]}')).toBe('{"candidates":[]}')
    expect(unwrapAntigravityEvent('{"response":null}')).toBe('{"response":null}')
    expect(unwrapAntigravityEvent('{"response":"text"}')).toBe('{"response":"text"}')
    expect(unwrapAntigravityEvent('null')).toBe('null')
    expect(unwrapAntigravityEvent('not json')).toBe('not json')
  })
})

function chunked(chunks: string[], init: ResponseInit = {}): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    }),
    { status: 200, ...init },
  )
}

function sseOf(events: unknown[], eol = '\r\n'): string {
  return events.map(event => `data: ${JSON.stringify(event)}${eol}${eol}`).join('')
}

describe('unwrapAntigravityStream', () => {
  test('events split across chunks, CRLF, one character at a time', async () => {
    const raw = sseOf(geminiFixture.exchanges[1]!.events)
    const response = unwrapAntigravityStream(
      chunked([...raw], { headers: { 'content-type': 'application/json', 'content-length': String(raw.length), 'x-keep': 'v' } }),
    )
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(response.headers.get('content-length')).toBeNull()
    expect(response.headers.get('x-keep')).toBe('v')
    expect(await response.text()).toBe(
      geminiFixture.exchanges[1]!.events.map(event => `data: ${JSON.stringify(event.response)}\n\n`).join(''),
    )
  })

  test('a multi-byte character split between chunks stays whole', async () => {
    const bytes = new TextEncoder().encode('data: {"response":{"t":"é"}}\n\n')
    const cut = bytes.indexOf(0xc3) + 1
    const response = unwrapAntigravityStream(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.slice(0, cut))
            controller.enqueue(bytes.slice(cut))
            controller.close()
          },
        }),
      ),
    )
    expect(await response.text()).toBe('data: {"t":"é"}\n\n')
  })

  test('a non-envelope event passes through; comments and empty events are dropped; a last event without a blank line is read', async () => {
    const response = unwrapAntigravityStream(
      chunked([': keep-alive\n\n', 'data: {"error":{"code":500}}\n\n', '\n\n', 'event: x\ndata: {"response":', '{"a":1}}']),
    )
    expect(await response.text()).toBe('data: {"error":{"code":500}}\n\ndata: {"a":1}\n\n')
  })

  test('a multi-line data field is joined with newlines', async () => {
    const response = unwrapAntigravityStream(chunked(['data: {"response":\ndata: {"a":1}}\n\n']))
    expect(await response.text()).toBe('data: {"a":1}\n\n')
  })

  test('status and statusText are kept; a bodyless response is returned as it is', async () => {
    const response = unwrapAntigravityStream(chunked(['data: {}\n\n'], { status: 299, statusText: 'Odd' }))
    expect([response.status, response.statusText]).toEqual([299, 'Odd'])
    const empty = new Response(null, { status: 204 })
    expect(unwrapAntigravityStream(empty)).toBe(empty)
  })
})

describe('collapseAntigravityStream', () => {
  async function collapse(events: unknown[], eol?: string): Promise<Json> {
    const response = await collapseAntigravityStream(chunked([sseOf(events, eol)], { headers: { 'content-type': 'text/event-stream' } }))
    expect(response.headers.get('content-type')).toBe('application/json')
    return (await response.json()) as Json
  }

  test("Claude's streamed thought: one thought part with its signature, then the call; empty texts dropped", async () => {
    const collapsed = await collapse(claudeFixture.exchanges[0]!.events)
    expect(collapsed.candidates).toEqual([
      {
        content: {
          role: 'model',
          parts: [
            {
              thought: true,
              text: 'The user wants me to read two files sequentially. Let me start with the first one.',
              thoughtSignature: 'SIG_3',
            },
            { functionCall: { name: 'read_file', args: { Path: '/work/notes.txt' }, id: 'toolu_vrtx_01VMmoanXpYMaBYFVzNyzPp6' } },
          ],
        },
        finishReason: 'STOP',
      },
    ])
    const last = claudeFixture.exchanges[0]!.events.at(-1)!.response
    expect(collapsed.usageMetadata).toEqual(last.usageMetadata)
    expect(collapsed.modelVersion).toBe('claude-opus-4-6-thinking')
    expect(collapsed.responseId).toBe(last.responseId)
  })

  test("Gemini's call keeps its signature; a trailing signature lands on the text before it", async () => {
    expect((await collapse(geminiFixture.exchanges[0]!.events)).candidates[0].content.parts).toEqual([
      { thoughtSignature: 'SIG_1', functionCall: { name: 'read_file', args: { Path: '/work/notes.txt' }, id: 'call_1444183923858310351' } },
    ])
    const answer = await collapse(geminiFixture.exchanges[1]!.events, '\n')
    expect(answer.candidates[0].content.parts).toEqual([{ text: 'pineapple', thoughtSignature: 'SIG_2' }])
    expect(answer.usageMetadata.cachedContentTokenCount).toBe(9165)
  })

  test('adjacent texts merge per thought-ness; a signature-only empty text after a call is kept', async () => {
    const part = (parts: Json[], extra: Json = {}) => ({ response: { candidates: [{ content: { role: 'model', parts }, ...extra }] } })
    const collapsed = await collapse([
      part([{ text: 'a', thought: true }]),
      part([{ text: 'b', thought: true }]),
      part([{ text: 'c' }]),
      part([{ text: 'd' }]),
      part([{ functionCall: { id: '1', name: 'f', args: {} } }]),
      part([{ text: '', thoughtSignature: 'S' }]),
      part([{ text: '' }]),
    ])
    expect(collapsed.candidates[0].content.parts).toEqual([
      { text: 'ab', thought: true },
      { text: 'cd' },
      { functionCall: { id: '1', name: 'f', args: {} } },
      { text: '', thoughtSignature: 'S' },
    ])
    expect(collapsed.candidates[0]).not.toHaveProperty('finishReason')
    expect(collapsed).not.toHaveProperty('usageMetadata')
  })

  test('the last finishReason and usage seen win; unparseable and empty events are skipped', async () => {
    const response = await collapseAntigravityStream(
      chunked([
        'data: {"response":{"candidates":[{"content":{"parts":[{"text":"x"}]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"totalTokenCount":1}}}\n\n',
        'data: not json\n\n',
        ': comment\n\n',
        'data: {"response":{"usageMetadata":{"totalTokenCount":2}}}\n\n',
      ]),
    )
    const collapsed = (await response.json()) as Json
    expect(collapsed.candidates).toEqual([{ content: { role: 'model', parts: [{ text: 'x' }] }, finishReason: 'MAX_TOKENS' }])
    expect(collapsed.usageMetadata).toEqual({ totalTokenCount: 2 })
  })

  test('an empty stream is one empty candidate', async () => {
    const collapsed = (await (await collapseAntigravityStream(new Response(''))).json()) as Json
    expect(collapsed).toEqual({ candidates: [{ content: { role: 'model', parts: [] } }] })
  })
})
