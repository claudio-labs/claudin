// The Gemini reply converters on their own: which endings are a reply and
// which are an error the stream retry picks up, the way gemini-cli's
// InvalidStreamError sorts them (geminiChat.ts, NO_RESPONSE_TEXT,
// NO_FINISH_REASON, THINKING_ONLY_RESPONSE).

import { describe, expect, test } from 'bun:test'

import {
  convertGeminiResponseToAnthropicMessage,
  geminiStreamToAnthropic,
} from 'src/providers/shims/gemini/stream.js'

const MODEL = 'gemini-3-flash-preview'

function sse(events: unknown[]): Response {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))
}

async function collect(response: Response): Promise<Array<Record<string, any>>> {
  const events: Array<Record<string, any>> = []
  for await (const event of geminiStreamToAnthropic(response, MODEL)) {
    events.push(event as Record<string, any>)
  }
  return events
}

async function failure(response: Response): Promise<{ status?: number; message?: string } | undefined> {
  return collect(response).then(
    () => undefined,
    (error: unknown) => error as { status?: number; message?: string },
  )
}

function stopReasonOf(events: Array<Record<string, any>>): unknown {
  return events.find(event => event.type === 'message_delta')?.delta.stop_reason
}

describe('the stream: replies that are no reply', () => {
  test('STOP with no text and no call is retried (NO_RESPONSE_TEXT)', async () => {
    const error = await failure(
      sse([{ candidates: [{ content: { role: 'model', parts: [{ text: '' }] }, finishReason: 'STOP' }] }]),
    )
    expect(error?.status).toBe(500)
    expect(error?.message).toContain('STOP')
  })

  test('STOP after thoughts only is retried (THINKING_ONLY_RESPONSE)', async () => {
    const error = await failure(
      sse([
        { candidates: [{ content: { parts: [{ text: 'planning', thought: true }] } }] },
        { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
      ]),
    )
    expect(error?.status).toBe(500)
  })

  test('a stream that ends without a finishReason is retried (NO_FINISH_REASON)', async () => {
    const error = await failure(sse([{ candidates: [{ content: { parts: [{ text: 'half a sent' }] } }] }]))
    expect(error?.status).toBe(500)
    expect(error?.message).toContain('finishReason')
  })

  test('an error event inside the stream throws with its status and message', async () => {
    const error = await failure(
      sse([
        { candidates: [{ content: { parts: [{ text: 'a' }] } }] },
        { error: { code: 503, message: 'The model is overloaded.', status: 'UNAVAILABLE' } },
      ]),
    )
    expect(error?.status).toBe(503)
    expect(error?.message).toContain('The model is overloaded.')
  })
})

describe('the stream: replies that are a reply', () => {
  test('STOP with text', async () => {
    expect(stopReasonOf(await collect(sse([{ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }])))).toBe(
      'end_turn',
    )
  })

  test('thoughts, then text, then STOP', async () => {
    const events = await collect(
      sse([
        { candidates: [{ content: { parts: [{ text: 'plan', thought: true }] } }] },
        { candidates: [{ content: { parts: [{ text: 'Done.' }] }, finishReason: 'STOP' }] },
      ]),
    )
    expect(stopReasonOf(events)).toBe('end_turn')
  })

  test('MAX_TOKENS after thoughts only is left to the output-limit recovery', async () => {
    const events = await collect(
      sse([{ candidates: [{ content: { parts: [{ text: 'long plan', thought: true }] }, finishReason: 'MAX_TOKENS' }] }]),
    )
    expect(stopReasonOf(events)).toBe('max_tokens')
  })

  test('an empty SAFETY stop is a refusal, not a retry', async () => {
    expect(stopReasonOf(await collect(sse([{ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }])))).toBe('refusal')
  })

  test('an empty STOP that answers a StructuredOutput call is the expected reply', async () => {
    const events: Array<Record<string, any>> = []
    for await (const event of geminiStreamToAnthropic(
      sse([{ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }]),
      MODEL,
      { answersStructuredOutput: true },
    )) {
      events.push(event as Record<string, any>)
    }
    expect(stopReasonOf(events)).toBe('end_turn')
  })

  test('CLAUDIN_THINKING_ONLY_RETRY=0 accepts a reply that only thought', async () => {
    process.env.CLAUDIN_THINKING_ONLY_RETRY = '0'
    try {
      const events = await collect(
        sse([{ candidates: [{ content: { parts: [{ text: 'plan', thought: true }] }, finishReason: 'STOP' }] }]),
      )
      expect(stopReasonOf(events)).toBe('end_turn')
    } finally {
      delete process.env.CLAUDIN_THINKING_ONLY_RETRY
    }
  })
})

// gemini-cli skips NO_RESPONSE_TEXT and NO_FINISH_REASON when the request was
// a function response (isOriginalFunctionResponse), and NO_FINISH_REASON when
// a tool call arrived (geminiChat.ts:1822-1879); THINKING_ONLY_RESPONSE has no
// such exemption.
describe('the stream: what gemini-cli lets through', () => {
  async function collectAnswering(response: Response): Promise<Array<Record<string, any>>> {
    const events: Array<Record<string, any>> = []
    for await (const event of geminiStreamToAnthropic(response, MODEL, { answersToolResult: true })) {
      events.push(event as Record<string, any>)
    }
    return events
  }

  test('an empty STOP that answers a tool result is the reply', async () => {
    const events = await collectAnswering(sse([{ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }]))
    expect(stopReasonOf(events)).toBe('end_turn')
  })

  test('no finishReason after a tool result is the reply', async () => {
    const events = await collectAnswering(sse([{ candidates: [{ content: { parts: [{ text: 'Done.' }] } }] }]))
    expect(stopReasonOf(events)).toBe('end_turn')
  })

  test('a thought-only STOP that answers a tool result is still retried', async () => {
    const error = await collectAnswering(
      sse([{ candidates: [{ content: { parts: [{ text: 'plan', thought: true }] }, finishReason: 'STOP' }] }]),
    ).then(
      () => undefined,
      (e: unknown) => e as { status?: number },
    )
    expect(error?.status).toBe(500)
  })

  test('no finishReason after a complete call is the call', async () => {
    const events = await collect(
      sse([{ candidates: [{ content: { parts: [{ functionCall: { name: 'Read', args: { file_path: '/a' } } }] } }] }]),
    )
    expect(stopReasonOf(events)).toBe('tool_use')
  })
})

describe('the non-streaming body', () => {
  test('an empty STOP is retried', () => {
    expect(() =>
      convertGeminiResponseToAnthropicMessage({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }, MODEL),
    ).toThrow('STOP')
  })

  test('a body with no candidate at all is retried', () => {
    expect(() => convertGeminiResponseToAnthropicMessage({ usageMetadata: { promptTokenCount: 3 } }, MODEL)).toThrow()
  })

  test('thoughts only, then STOP, is retried', () => {
    expect(() =>
      convertGeminiResponseToAnthropicMessage(
        { candidates: [{ content: { parts: [{ text: 'plan', thought: true }] }, finishReason: 'STOP' }] },
        MODEL,
      ),
    ).toThrow()
  })

  test('an empty STOP that answers a StructuredOutput call is the expected reply', () => {
    const message = convertGeminiResponseToAnthropicMessage(
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
      MODEL,
      { answersStructuredOutput: true },
    )
    expect(message).toMatchObject({ content: [], stop_reason: 'end_turn' })
  })
})
