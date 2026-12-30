import type { Base64ImageSource, ImageBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { setImagePasteId } from 'src/agent/messages/imagePasteIds.js'
import type { PastedContent } from 'src/platform/config/config.js'
import { type ImageDimensions, maybeResizeAndDownsampleImageBlock } from 'src/terminal/image/imageResizer.js'
import { cacheImagePath, storeImage, takePasteId } from 'src/terminal/image/imageStore.js'

/**
 * Numbers an image pasted in a dialog and writes its file where the transcript
 * looks for it. `firstId` is the first number the transcript leaves free.
 */
export function keepPastedImage(
  firstId: number,
  base64Image: string,
  mediaType?: string,
  filename?: string,
  dimensions?: ImageDimensions,
): PastedContent {
  const image: PastedContent = {
    id: takePasteId(firstId),
    type: 'image',
    content: base64Image,
    mediaType: mediaType || 'image/png',
    filename: filename || 'Pasted image',
    dimensions,
  }
  cacheImagePath(image)
  void storeImage(image)
  return image
}

/** The blocks that send a dialog's images, each tied to the number it was shown with. */
export async function convertImagesToBlocks(images: PastedContent[]): Promise<ImageBlockParam[] | undefined> {
  if (images.length === 0) return undefined
  return Promise.all(
    images.map(async image => {
      const { block } = await maybeResizeAndDownsampleImageBlock({
        type: 'image',
        source: {
          type: 'base64',
          media_type: (image.mediaType || 'image/png') as Base64ImageSource['media_type'],
          data: image.content,
        },
      })
      setImagePasteId(block, image.id)
      return block
    }),
  )
}
