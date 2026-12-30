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
    if (message.type === 'user' && message.imagePasteIds) {
      for (const id of message.imagePasteIds) {
        if (id > maxId) maxId = id
      }
    }
  }
  return maxId + 1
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
