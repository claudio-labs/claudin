import { describe, expect, test } from 'bun:test'
import {
  buildGeminiRequestBody,
  convertMessagesToGeminiContents,
} from 'src/providers/shims/gemini/request.js'

const PNG = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBOR' } }
const inline = { inlineData: { mimeType: 'image/png', data: 'iVBOR' } }

function screenshotHistory() {
  return [
    { role: 'user', content: 'look' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Screenshot', input: {}, signature: 's' }] },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'here' }, PNG] }],
    },
  ]
}

describe('convertMessagesToGeminiContents', () => {
  test('Gemini 3: an image in a tool result travels inside the response', () => {
    expect(convertMessagesToGeminiContents(screenshotHistory(), 'gemini-3-flash-preview')[2]).toEqual({
      role: 'user',
      parts: [{ functionResponse: { id: 'c1', name: 'Screenshot', response: { output: 'here' }, parts: [inline] } }],
    })
  })

  test('earlier models: next to the response', () => {
    expect(convertMessagesToGeminiContents(screenshotHistory(), 'gemini-2.5-pro')[2]).toEqual({
      role: 'user',
      parts: [{ functionResponse: { id: 'c1', name: 'Screenshot', response: { output: 'here' } } }, inline],
    })
  })

  test('user media: base64 images and PDFs inline, URLs as file data, text documents as text', () => {
    const [content] = convertMessagesToGeminiContents(
      [
        {
          role: 'user',
          content: [
            PNG,
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBER' } },
            { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
            { type: 'document', source: { type: 'text', data: 'plain' } },
            { type: 'text', text: '' },
          ],
        },
      ],
      'gemini-3-flash-preview',
    )
    expect(content!.parts).toEqual([
      inline,
      { inlineData: { mimeType: 'application/pdf', data: 'JVBER' } },
      { fileData: { fileUri: 'https://example.com/a.png' } },
      { text: 'plain' },
    ])
  })

  test('a block with no source Gemini can carry (Files API id, none at all) is left out, not sent empty', () => {
    const contents = convertMessagesToGeminiContents(
      [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'file', file_id: 'file_1' } },
            { type: 'document' },
            { type: 'text', text: 'see above' },
          ],
        },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: {}, signature: 's' }] },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'c1',
              content: [{ type: 'text', text: 'out' }, { type: 'image', source: { type: 'file', file_id: 'file_2' } }],
            },
          ],
        },
      ],
      'gemini-3-flash-preview',
    )
    expect(contents[0]!.parts).toEqual([{ text: 'see above' }])
    expect(contents[2]!.parts).toEqual([{ functionResponse: { id: 'c1', name: 'Read', response: { output: 'out' } } }])
  })

  test('a turn that thought and answered in text: the thought signature rides the first text part', () => {
    const contents = convertMessagesToGeminiContents(
      [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 'sig-t' },
            { type: 'text', text: 'Hello' },
            { type: 'text', text: 'again' },
          ],
        },
      ],
      'gemini-3-flash-preview',
    )
    expect(contents[1]).toEqual({ role: 'model', parts: [{ text: 'Hello', thoughtSignature: 'sig-t' }, { text: 'again' }] })
  })

  test('a call keeps the signature an OpenAI-compatible session stored in extra_content', () => {
    const contents = convertMessagesToGeminiContents(
      [
        { role: 'user', content: 'go' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'c1', name: 'Bash', input: {}, extra_content: { google: { thought_signature: 'sig-compat' } } },
          ],
        },
      ],
      'gemini-3-flash-preview',
    )
    expect(contents[1]!.parts[0]).toMatchObject({ thoughtSignature: 'sig-compat' })
  })

  test('a turn left empty is skipped and its neighbours merge; internal messages are read too', () => {
    const contents = convertMessagesToGeminiContents(
      [
        { role: 'user', content: 'one' },
        { role: 'assistant', content: [{ type: 'redacted_thinking', data: 'x' }] },
        { message: { role: 'user', content: 'two' } },
      ],
      'gemini-3-flash-preview',
    )
    expect(contents).toEqual([{ role: 'user', parts: [{ text: 'one' }, { text: 'two' }] }])
  })

  test('a result for a call the history does not hold goes out as "unknown"', () => {
    const contents = convertMessagesToGeminiContents(
      [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gone', content: 'x' }] }],
      'gemini-3-flash-preview',
    )
    expect(contents[0]!.parts[0]).toEqual({ functionResponse: { id: 'gone', name: 'unknown', response: { output: 'x' } } })
  })
})

describe('buildGeminiRequestBody', () => {
  const base = { model: 'gemini-2.5-flash', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 }
  const tools = [
    { name: 'Read', description: 'r', input_schema: { type: 'object', properties: {} } },
    { type: 'web_search_20250305', name: 'web_search' },
  ]

  test('server tools are dropped; tool_choice maps to functionCallingConfig', () => {
    const body = buildGeminiRequestBody(
      { ...base, tools, tool_choice: { type: 'tool', name: 'Read' } },
      { model: 'gemini-2.5-flash', baseUrl: undefined, effort: 'low' },
    )
    expect(body.tools).toEqual([{ functionDeclarations: [{ name: 'Read', description: 'r', parametersJsonSchema: { type: 'object', properties: {} } }] }])
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['Read'] } })
  })

  test.each([
    ['auto', { functionCallingConfig: { mode: 'AUTO' } }],
    ['any', { functionCallingConfig: { mode: 'ANY' } }],
    ['none', { functionCallingConfig: { mode: 'NONE' } }],
  ])('tool_choice %s', (type, expected) => {
    const body = buildGeminiRequestBody({ ...base, tools, tool_choice: { type } }, { model: 'gemini-2.5-flash', baseUrl: undefined, effort: undefined })
    expect(body.toolConfig).toEqual(expected)
  })

  test('no tools: no tools and no toolConfig', () => {
    const body = buildGeminiRequestBody({ ...base, tool_choice: { type: 'auto' } }, { model: 'gemini-2.5-flash', baseUrl: undefined, effort: undefined })
    expect(body.tools).toBeUndefined()
    expect(body.toolConfig).toBeUndefined()
  })

  test('sampling and the effort reach generationConfig; disabled thinking turns summaries off', () => {
    expect(
      buildGeminiRequestBody(
        { ...base, temperature: 0.2, top_p: 0.9 },
        { model: 'gemini-2.5-flash', baseUrl: undefined, effort: 'low' },
      ).generationConfig,
    ).toEqual({ maxOutputTokens: 100, temperature: 0.2, topP: 0.9, thinkingConfig: { thinkingBudget: 1024, includeThoughts: true } })
    expect(
      buildGeminiRequestBody(
        { ...base, thinking: { type: 'disabled' } },
        { model: 'gemini-2.5-flash', baseUrl: undefined, effort: 'high' },
      ).generationConfig,
    ).toEqual({ maxOutputTokens: 100, thinkingConfig: { thinkingBudget: 0, includeThoughts: false } })
  })
})

// Claude on Antigravity (antigravity/backend.ts) takes its thinking back the
// way agy sends it.
describe('convertMessagesToGeminiContents with thoughtsInHistory', () => {
  const ask = { role: 'user', content: 'go' }

  test('the thought as a thought part, its signature on the first call; no synthetic signature on a later call', () => {
    const contents = convertMessagesToGeminiContents(
      [
        ask,
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Read the first.', signature: 'SIG_3' },
            { type: 'tool_use', id: 'c1', name: 'Read', input: { p: 'a' } },
            { type: 'tool_use', id: 'c2', name: 'Read', input: { p: 'b' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'x' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c3', name: 'Read', input: {} }] },
      ],
      'claude-opus-4-6-thinking',
      true,
    )
    expect(contents[1]).toEqual({
      role: 'model',
      parts: [
        { text: 'Read the first.', thought: true },
        { functionCall: { id: 'c1', name: 'Read', args: { p: 'a' } }, thoughtSignature: 'SIG_3' },
        { functionCall: { id: 'c2', name: 'Read', args: { p: 'b' } } },
      ],
    })
    expect(contents[3]).toEqual({ role: 'model', parts: [{ functionCall: { id: 'c3', name: 'Read', args: {} } }] })
  })

  test('a call that carries its own signature keeps it', () => {
    const contents = convertMessagesToGeminiContents(
      [
        ask,
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 't', signature: 'from-thinking' },
            { type: 'tool_use', id: 'c1', name: 'Read', input: {}, signature: 'own' },
          ],
        },
      ],
      'claude-sonnet-4-6',
      true,
    )
    expect(contents[1]!.parts[1]).toMatchObject({ thoughtSignature: 'own' })
  })

  test('a turn that thought and answered in text: the signature rides the thought itself', () => {
    const contents = convertMessagesToGeminiContents(
      [ask, { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 'S' }, { type: 'text', text: 'Hello' }] }],
      'claude-opus-4-6-thinking',
      true,
    )
    expect(contents[1]!.parts).toEqual([{ text: 'hmm', thought: true, thoughtSignature: 'S' }, { text: 'Hello' }])
  })

  // Pinned, not designed: with two thoughts in one turn, only the first
  // signature is kept, and it goes on the first call, or on the LAST thought
  // when there is none. agy's captures never had a second thought in a turn.
  test('two thoughts: the first signature only, on the first call or else on the last thought', () => {
    const twoThoughts = [
      { type: 'thinking', thinking: 'one', signature: 'S1' },
      { type: 'text', text: 'mid' },
      { type: 'thinking', thinking: 'two', signature: 'S2' },
    ]
    const noCall = convertMessagesToGeminiContents([ask, { role: 'assistant', content: twoThoughts }], 'claude-opus-4-6-thinking', true)
    expect(noCall[1]!.parts).toEqual([
      { text: 'one', thought: true },
      { text: 'mid' },
      { text: 'two', thought: true, thoughtSignature: 'S1' },
    ])
    const withCall = convertMessagesToGeminiContents(
      [ask, { role: 'assistant', content: [...twoThoughts, { type: 'tool_use', id: 'c', name: 'Read', input: {} }] }],
      'claude-opus-4-6-thinking',
      true,
    )
    expect(withCall[1]!.parts.at(-1)).toEqual({ functionCall: { id: 'c', name: 'Read', args: {} }, thoughtSignature: 'S1' })
    expect(withCall[1]!.parts[2]).toEqual({ text: 'two', thought: true })
  })

  test('an empty thought sends no part; its signature still reaches the call, and is dropped without one', () => {
    const withCall = convertMessagesToGeminiContents(
      [ask, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'S' }, { type: 'tool_use', id: 'c', name: 'Read', input: {} }] }],
      'claude-opus-4-6-thinking',
      true,
    )
    expect(withCall[1]!.parts).toEqual([{ functionCall: { id: 'c', name: 'Read', args: {} }, thoughtSignature: 'S' }])
    const alone = convertMessagesToGeminiContents(
      [ask, { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'S' }, { type: 'text', text: 'Hi' }] }],
      'claude-opus-4-6-thinking',
      true,
    )
    expect(alone[1]!.parts).toEqual([{ text: 'Hi' }])
  })

  test('a thought without a signature goes as it is', () => {
    const contents = convertMessagesToGeminiContents(
      [ask, { role: 'assistant', content: [{ type: 'thinking', thinking: 'plain' }, { type: 'tool_use', id: 'c', name: 'R', input: {} }] }],
      'claude-opus-4-6-thinking',
      true,
    )
    expect(contents[1]!.parts).toEqual([{ text: 'plain', thought: true }, { functionCall: { id: 'c', name: 'R', args: {} } }])
  })

  test('off by default: the same history keeps the Gemini rules', () => {
    const history = [ask, { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 'S' }, { type: 'tool_use', id: 'c', name: 'R', input: {} }] }]
    expect(convertMessagesToGeminiContents(history, 'gemini-3-flash-preview')[1]!.parts).toEqual([
      { functionCall: { id: 'c', name: 'R', args: {} }, thoughtSignature: 'skip_thought_signature_validator' },
    ])
  })

  test('buildGeminiRequestBody hands the option through', () => {
    const params = {
      model: 'claude-opus-4-6-thinking',
      messages: [ask, { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 'S' }, { type: 'text', text: 'a' }] }],
      max_tokens: 10,
    }
    const on = buildGeminiRequestBody(params, { model: 'claude-opus-4-6-thinking', baseUrl: undefined, effort: undefined, thoughtsInHistory: true })
    const off = buildGeminiRequestBody(params, { model: 'claude-opus-4-6-thinking', baseUrl: undefined, effort: undefined })
    expect((on.contents as Array<{ parts: unknown[] }>)[1]!.parts[0]).toEqual({ text: 't', thought: true, thoughtSignature: 'S' })
    expect((off.contents as Array<{ parts: unknown[] }>)[1]!.parts).toEqual([{ text: 'a', thoughtSignature: 'S' }])
  })
})
