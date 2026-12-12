// The request-boundary image guard (opencode round 2026-12-12, design
// "Boundary guard" + N4): the last step of normalizeMessagesForAPI must not
// let an image block through that the API would reject — it is the only
// place a session ALREADY saved with a bad image (resume) can be healed.
//
// Per block, top-level and inside tool_result.content: empty or invalid
// base64 → a text block; bytes that are not png/jpeg/gif/webp → a text
// block; an allowed type under the wrong label → relabelled; a tool_result
// image over the size limit → a text block (a throw on a history block would
// fail every later turn). A user's own oversized top-level image keeps
// today's ImageSizeError, and valid images come out byte-identical (the
// prompt-cache prefix must not move).
//
// RED tests assert the correct behavior and fail on main for the reason in
// their name; CONTROL tests pass on main and must keep passing.
import { describe, expect, spyOn, test } from 'bun:test'

import { createAssistantMessage, createUserMessage } from 'src/agent/messages/factories.js'
import { normalizeMessagesForAPI } from 'src/agent/messages/normalize.js'
import type { Message, UserMessage } from 'src/shared/types/message.js'
import * as imageResizer from 'src/terminal/image/imageResizer.js'
import { ImageSizeError } from 'src/terminal/image/imageValidation.js'
import { pngHeaderPaddedTo, solid } from 'src/terminal/image/__testutils__/imageFixtures.js'

type Block = Record<string, unknown>

const user = (content: string | Block[]): UserMessage => createUserMessage({ content: content as never })
const assistant = (content: Block[]) => createAssistantMessage({ content: content as never })
const contentOf = (m: Message) => (m as UserMessage).message.content as unknown as Block[]
const text = (t: string): Block => ({ type: 'text', text: t })

const image = (media_type: string, data: string): Block => ({
  type: 'image',
  source: { type: 'base64', media_type, data },
})
const imageOf = (media_type: string, bytes: Buffer) => image(media_type, bytes.toString('base64'))

/** A turn where tool t1 returned `content`; returns the tool_result block as sent. */
function sendToolResult(content: Block[]): Block {
  const out = normalizeMessagesForAPI([
    user('look at the screenshot'),
    assistant([{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]),
    user([{ type: 'tool_result', tool_use_id: 't1', content }]),
  ])
  const result = contentOf(out[2]!).find(b => b.type === 'tool_result')
  if (!result) throw new Error('tool_result missing from the normalized request')
  return result
}

const types = (blocks: Block[]) => blocks.map(b => b.type)

const TEXT_BYTES = Buffer.from('this is plain text and not an image\n')

describe('RED: bad image blocks become text at the request boundary', () => {
  test('RED: a resumed tool_result holding an image/png block whose bytes are text sends a text block instead', () => {
    const result = sendToolResult([text('screenshot:'), imageOf('image/png', TEXT_BYTES)])
    expect(types(result.content as Block[])).toEqual(['text', 'text'])
  })

  test('RED: a resumed top-level image/png block whose bytes are text sends a text block instead', () => {
    const out = normalizeMessagesForAPI([user([imageOf('image/png', TEXT_BYTES), text('what is this')])])
    expect(types(contentOf(out[0]!))).toEqual(['text', 'text'])
  })

  test('RED: an image block with empty data sends a text block instead', () => {
    const out = normalizeMessagesForAPI([user([image('image/png', ''), text('q')])])
    expect(types(contentOf(out[0]!))).toEqual(['text', 'text'])
  })

  test('RED: a tool_result image whose data is not base64 sends a text block instead', () => {
    const result = sendToolResult([image('image/png', '%%% not base64 at all %%%')])
    expect(types(result.content as Block[])).toEqual(['text'])
  })

  test('RED: a JPEG labelled image/png inside a tool_result is relabelled image/jpeg, bytes untouched', async () => {
    const jpeg = await solid('jpeg')
    const result = sendToolResult([imageOf('image/png', jpeg)])
    expect(result.content).toEqual([imageOf('image/jpeg', jpeg)])
  })

  test('RED: a top-level JPEG labelled image/png is relabelled image/jpeg, bytes untouched', async () => {
    const jpeg = await solid('jpeg')
    const out = normalizeMessagesForAPI([user([imageOf('image/png', jpeg), text('q')])])
    expect(contentOf(out[0]!)).toEqual([imageOf('image/jpeg', jpeg), text('q')])
  })

  test('RED (N4): a tool_result image over the API size limit sends a text block, and does not throw', () => {
    const oversized = imageOf('image/png', pngHeaderPaddedTo(4 * 1024 * 1024))
    let result: Block | undefined
    expect(() => {
      result = sendToolResult([text('big:'), oversized])
    }).not.toThrow()
    expect(types(result!.content as Block[])).toEqual(['text', 'text'])
  })
})

describe('CONTROL: valid images pass byte-identical; a user’s own oversized paste still throws', () => {
  test.each(['png', 'jpeg', 'gif', 'webp'] as const)(
    'CONTROL: a valid top-level %s block is byte-identical',
    async fmt => {
      const blocks = [text('before'), imageOf(`image/${fmt}`, await solid(fmt)), text('after')]
      const out = normalizeMessagesForAPI([user(blocks)])
      expect(contentOf(out[0]!)).toEqual(blocks)
    },
  )

  test.each(['png', 'jpeg', 'gif', 'webp'] as const)(
    'CONTROL: a valid %s block inside a tool_result is byte-identical',
    async fmt => {
      const content = [text('shot:'), imageOf(`image/${fmt}`, await solid(fmt))]
      expect(sendToolResult(content).content).toEqual(content)
    },
  )

  test('CONTROL: a user’s own oversized top-level image still throws ImageSizeError', () => {
    const oversized = imageOf('image/png', pngHeaderPaddedTo(4 * 1024 * 1024))
    expect(() => normalizeMessagesForAPI([user([oversized, text('look')])])).toThrow(ImageSizeError)
  })
})

// Review round 2026-12-12, R10: the guard runs on every request over the whole
// history, and the base64 check is linear in the payload (about 3 ms per 2 MB
// image), so a block already judged is not judged again. The sniff runs once
// per judgement, which makes it the count.
describe('each image block is judged once across requests', () => {
  test('two normalize calls over the same history sniff each image once', () => {
    const history = [
      user([imageOf('image/png', pngHeaderPaddedTo(2048)), text('what is this')]),
      assistant([{ type: 'tool_use', id: 't1', name: 'Read', input: {} }]),
      user([{ type: 'tool_result', tool_use_id: 't1', content: [imageOf('image/png', pngHeaderPaddedTo(4096))] }]),
    ]
    const sniff = spyOn(imageResizer, 'detectImageFormatFromBuffer')
    try {
      const first = normalizeMessagesForAPI(history)
      const second = normalizeMessagesForAPI(history)
      expect(contentOf(second[0]!)).toEqual(contentOf(first[0]!))
      expect(sniff).toHaveBeenCalledTimes(2)
    } finally {
      sniff.mockRestore()
    }
  })

  test('control: an equal block that is a different object is judged on its own', () => {
    const bytes = pngHeaderPaddedTo(2048)
    const sniff = spyOn(imageResizer, 'detectImageFormatFromBuffer')
    try {
      normalizeMessagesForAPI([user([imageOf('image/png', bytes), text('a')])])
      normalizeMessagesForAPI([user([imageOf('image/png', bytes), text('b')])])
      expect(sniff).toHaveBeenCalledTimes(2)
    } finally {
      sniff.mockRestore()
    }
  })
})
