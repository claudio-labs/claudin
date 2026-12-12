// Cover suite for imageValidation.ts: ImageSizeError's wording and the
// request-boundary size check, driven through normalizeMessagesForAPI — the
// one production caller, whose last step runs it — so the suite survives the
// check being reworked into a sanitizer.
//
// Pinned: a user's own oversized top-level image throws ImageSizeError, and
// valid images pass byte-identical. How a bad or oversized image INSIDE a
// tool_result is handled changes with the fix; that is the red suite's
// (imageValidation.test.ts).
import { describe, expect, test } from 'bun:test'

import { createAssistantMessage, createUserMessage } from 'src/agent/messages/factories.js'
import { normalizeMessagesForAPI } from 'src/agent/messages/normalize.js'
import { API_IMAGE_MAX_BASE64_SIZE } from 'src/shared/constants/apiLimits.js'
import type { Message, UserMessage } from 'src/shared/types/message.js'
import { ImageSizeError } from 'src/terminal/image/imageValidation.js'
import { pngHeaderPaddedTo, solid } from 'src/terminal/image/__testutils__/imageFixtures.js'

type Block = Record<string, unknown>

const user = (content: string | Block[]): UserMessage => createUserMessage({ content: content as never })
const assistant = (content: Block[]) => createAssistantMessage({ content: content as never })
const contentOf = (m: Message): unknown => (m as UserMessage).message.content

const base64Image = (media_type: string, bytes: Buffer): Block => ({
  type: 'image',
  source: { type: 'base64', media_type, data: bytes.toString('base64') },
})

// A real PNG signature + IHDR, padded so its base64 is past the 5MB limit.
const oversizedPng = () => base64Image('image/png', pngHeaderPaddedTo(4 * 1024 * 1024))

describe('ImageSizeError', () => {
  test('one image: its size against the limit', () => {
    const e = new ImageSizeError([{ index: 1, size: 6 * 1024 * 1024 }], API_IMAGE_MAX_BASE64_SIZE)
    expect(e.name).toBe('ImageSizeError')
    expect(e.message).toBe(
      'Image base64 size (6MB) exceeds API limit (5MB). Please resize the image before sending.',
    )
  })

  test('several images: each one by index', () => {
    const e = new ImageSizeError(
      [
        { index: 2, size: 6 * 1024 * 1024 },
        { index: 5, size: 7 * 1024 * 1024 },
      ],
      API_IMAGE_MAX_BASE64_SIZE,
    )
    expect(e.message).toBe(
      '2 images exceed the API limit (5MB): Image 2: 6MB, Image 5: 7MB. Please resize these images before sending.',
    )
  })
})

describe('the size check at the end of normalizeMessagesForAPI', () => {
  test('a user’s own image over the 5MB base64 limit is refused with ImageSizeError', () => {
    const msgs = [user([oversizedPng(), { type: 'text', text: 'look' }])]
    expect(() => normalizeMessagesForAPI(msgs)).toThrow(ImageSizeError)
    expect(() => normalizeMessagesForAPI(msgs)).toThrow(/^Image base64 size \(5\.\d+MB\) exceeds API limit \(5MB\)/)
  })

  test('two oversized images, even in different messages, are reported together', () => {
    const msgs = [user([oversizedPng()]), assistant([{ type: 'text', text: 'ok' }]), user([oversizedPng()])]
    expect(() => normalizeMessagesForAPI(msgs)).toThrow(/^2 images exceed the API limit \(5MB\): Image 1: .*, Image 2: /)
  })

  test('an image exactly at the limit is accepted', () => {
    // 5MB of base64 = 3.75MB of bytes.
    const atLimit = base64Image('image/png', pngHeaderPaddedTo((API_IMAGE_MAX_BASE64_SIZE / 4) * 3))
    expect((atLimit.source as { data: string }).data.length).toBe(API_IMAGE_MAX_BASE64_SIZE)
    expect(() => normalizeMessagesForAPI([user([atLimit])])).not.toThrow()
  })

  test.each(['png', 'jpeg', 'gif', 'webp'] as const)(
    'a valid %s image passes byte-identical',
    async fmt => {
      const image = base64Image(`image/${fmt}`, await solid(fmt))
      const out = normalizeMessagesForAPI([user([image, { type: 'text', text: 'what is it' }])])
      expect(contentOf(out[0]!)).toEqual([image, { type: 'text', text: 'what is it' }])
    },
  )

  test('a url image is left alone', () => {
    const image = { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }
    const out = normalizeMessagesForAPI([user([image, { type: 'text', text: 'q' }])])
    expect(contentOf(out[0]!)).toEqual([image, { type: 'text', text: 'q' }])
  })

  test('string-only conversations have nothing to check', () => {
    const out = normalizeMessagesForAPI([user('hi'), assistant([{ type: 'text', text: 'hello' }]), user('bye')])
    expect(out).toHaveLength(3)
  })
})
