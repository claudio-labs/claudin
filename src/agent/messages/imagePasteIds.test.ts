import type { ContentBlockParam, ImageBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { describe, expect, test } from 'bun:test'

import { createAttachmentMessage } from 'src/agent/attachments/shared.js'
import { getNextImagePasteId, imagePasteIdsOf, setImagePasteId } from 'src/agent/messages/imagePasteIds.js'
import { createAssistantMessage, createUserMessage } from 'src/agent/messages/messages.js'

const image = (): ImageBlockParam => ({
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' },
})
const text: ContentBlockParam = { type: 'text', text: 'look' }

const messages = [
  createUserMessage({ content: 'two', imagePasteIds: [7, 3] }),
  createAssistantMessage({ content: 'seen' }),
  createUserMessage({ content: 'one', imagePasteIds: [5] }),
  createUserMessage({ content: 'none' }),
]

describe('getNextImagePasteId', () => {
  test('is one past the highest id in the transcript, wherever it is', () => {
    expect(getNextImagePasteId(messages)).toBe(8)
    expect(getNextImagePasteId([])).toBe(1)
  })

  test('counts a prompt sent in the middle of a turn, kept as an attachment', () => {
    const sentMidTurn = createAttachmentMessage({ type: 'queued_command', prompt: 'this too', imagePasteIds: [9] })
    expect(getNextImagePasteId([...messages, sentMidTurn])).toBe(10)
  })
})

describe('imagePasteIdsOf', () => {
  test('counts on from the transcript for images nobody numbered', () => {
    expect(imagePasteIdsOf([image(), text, image()], messages)).toEqual([8, 9])
  })

  test('an image keeps the number it was shown with', () => {
    const shown = image()
    setImagePasteId(shown, 12)
    expect(imagePasteIdsOf([shown, text], messages)).toEqual([12])
  })

  test('is undefined without an image, so the message carries no empty list', () => {
    expect(imagePasteIdsOf(undefined, messages)).toBeUndefined()
    expect(imagePasteIdsOf([], messages)).toBeUndefined()
    expect(imagePasteIdsOf([text], messages)).toBeUndefined()
  })
})
