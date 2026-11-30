import { beforeEach, describe, expect, test } from 'bun:test'

import type { GeminiContent } from 'src/providers/shims/gemini/request.js'
import {
  _resetRetryNudgesForTesting,
  clearEmptyReply,
  geminiRequestKey,
  retryEmptyReply,
  withRetryNudge,
} from 'src/providers/shims/gemini/retryNudge.js'

const CONTENTS: GeminiContent[] = [{ role: 'user', parts: [{ text: 'go' }] }]
const isNudged = (contents: GeminiContent[]) => JSON.stringify(contents).includes('[System: You previously')

// The registry is process-wide; another file's requests may have left entries.
beforeEach(() => _resetRetryNudgesForTesting())

describe('the retry registry', () => {
  test('three retries, then the fourth reply is taken as it came', () => {
    const key = 'four-attempts'
    expect([1, 2, 3, 4].map(() => retryEmptyReply(key, 'empty'))).toEqual([true, true, true, false])
    expect(isNudged(withRetryNudge(CONTENTS, key))).toBe(false)
  })

  test('the oldest of 33 pending requests is dropped', () => {
    const keys = Array.from({ length: 33 }, (_, i) => `pending-${i}`)
    for (const key of keys) retryEmptyReply(key, 'empty')
    expect(isNudged(withRetryNudge(CONTENTS, keys[0]!))).toBe(false)
    expect(isNudged(withRetryNudge(CONTENTS, keys[1]!))).toBe(true)
    expect(isNudged(withRetryNudge(CONTENTS, keys[32]!))).toBe(true)
    for (const key of keys) clearEmptyReply(key)
  })

  test('a request retried again moves to the newest end', () => {
    const keys = Array.from({ length: 32 }, (_, i) => `refreshed-${i}`)
    for (const key of keys) retryEmptyReply(key, 'empty')
    retryEmptyReply(keys[0]!, 'empty')
    retryEmptyReply('refreshed-new', 'empty')
    expect(isNudged(withRetryNudge(CONTENTS, keys[0]!))).toBe(true)
    expect(isNudged(withRetryNudge(CONTENTS, keys[1]!))).toBe(false)
    for (const key of [...keys, 'refreshed-new']) clearEmptyReply(key)
  })

  test('a request that ends on a model turn gets the nudge as a user turn of its own', () => {
    const key = 'model-last'
    retryEmptyReply(key, 'thinking-only')
    const contents: GeminiContent[] = [...CONTENTS, { role: 'model', parts: [{ text: 'partial' }] }]
    expect(withRetryNudge(contents, key).at(-1)).toEqual({
      role: 'user',
      parts: [
        {
          text: '[System: You previously generated thoughts but failed to provide a final user-facing response. Please ensure you provide your final answer or call a tool now.]',
        },
      ],
    })
    clearEmptyReply(key)
  })

  test('the key follows the request, not its generation config', () => {
    const body = { contents: CONTENTS, systemInstruction: { parts: [{ text: 'A' }] }, generationConfig: { maxOutputTokens: 64 } }
    expect(geminiRequestKey({ ...body, generationConfig: { maxOutputTokens: 32 } })).toBe(geminiRequestKey(body))
    expect(geminiRequestKey({ ...body, systemInstruction: { parts: [{ text: 'B' }] } })).not.toBe(geminiRequestKey(body))
    expect(geminiRequestKey({ ...body, tools: [{ functionDeclarations: [] }] })).not.toBe(geminiRequestKey(body))
  })
})
