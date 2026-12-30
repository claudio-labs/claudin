import type { Base64ImageSource, ImageBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { setImagePasteId } from 'src/agent/messages/imagePasteIds.js'
import type { PastedContent } from 'src/platform/config/config.js'
import { type ImageDimensions, maybeResizeAndDownsampleImageBlock } from 'src/terminal/image/imageResizer.js'
import { cacheImagePath, storeImage } from 'src/terminal/image/imageStore.js'

/** An image pasted in a dialog, its file written where the transcript looks for it. */
export function keepPastedImage(
  id: number,
  base64Image: string,
  mediaType?: string,
  filename?: string,
  dimensions?: ImageDimensions,
  sourcePath?: string,
): PastedContent {
  const image: PastedContent = {
    id,
    type: 'image',
    content: base64Image,
    mediaType: mediaType || 'image/png',
    filename: filename || 'Pasted image',
    dimensions,
    sourcePath,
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
