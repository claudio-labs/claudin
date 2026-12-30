import type {
  ContentBlockParam,
  ImageBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
import type { Message } from 'src/shared/types/message.js'

/**
 * Side-channel from a permission dialog to the tool_result message: the N of
 * the `[Image #N]` a pasted image was shown as, keyed by its block. The block
 * goes to the API as it is, so it cannot carry the number itself.
 */
const shownAs = new WeakMap<ContentBlockParam, number>()

export function setImagePasteId(block: ImageBlockParam, id: number): void {
  shownAs.set(block, id)
}

/** The first id after those the messages' pasted images have. */
export function getNextImagePasteId(messages: Message[]): number {
  let maxId = 0
  for (const message of messages) {
    for (const id of pastedImageIds(message) ?? []) {
      if (id > maxId) maxId = id
    }
  }
  return maxId + 1
}

/** A prompt sent in the middle of a turn is an attachment, not a user message. */
function pastedImageIds(message: Message): number[] | undefined {
  if (message.type === 'user') return message.imagePasteIds
  if (message.type === 'attachment' && message.attachment.type === 'queued_command') {
    return message.attachment.imagePasteIds
  }
  return undefined
}

/** An id for each image block: the one it was shown with, or the next free one. */
export function imagePasteIdsOf(
  blocks: ContentBlockParam[] | undefined,
  messages: Message[],
): number[] | undefined {
  const images = blocks?.filter(block => block.type === 'image')
  if (!images?.length) return undefined
  const startId = getNextImagePasteId(messages)
  return images.map((image, i) => shownAs.get(image) ?? startId + i)
}
