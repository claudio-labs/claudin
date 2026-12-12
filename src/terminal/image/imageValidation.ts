import { API_IMAGE_MAX_BASE64_SIZE } from 'src/shared/constants/apiLimits.js'
import { logForDebugging } from 'src/shared/debug.js'
import { formatFileSize } from 'src/shared/text/format.js'
import { detectImageFormatFromBuffer } from 'src/terminal/image/imageResizer.js'

// Standard base64, padded or not. Checked over the whole payload: one stray
// character makes the API reject the request, not just the image.
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

// 64 base64 chars decode to 48 bytes, enough for every magic number
// detectImageFormatFromBuffer reads (WebP's is the longest, at 12).
const SNIFF_BASE64_CHARS = 64

/**
 * Information about an oversized image.
 */
export type OversizedImage = {
  index: number
  size: number
}

/**
 * Error thrown when one or more images exceed the API size limit.
 */
export class ImageSizeError extends Error {
  constructor(oversizedImages: OversizedImage[], maxSize: number) {
    let message: string
    const firstImage = oversizedImages[0]
    if (oversizedImages.length === 1 && firstImage) {
      message =
        `Image base64 size (${formatFileSize(firstImage.size)}) exceeds API limit (${formatFileSize(maxSize)}). ` +
        `Please resize the image before sending.`
    } else {
      message =
        `${oversizedImages.length} images exceed the API limit (${formatFileSize(maxSize)}): ` +
        oversizedImages
          .map(img => `Image ${img.index}: ${formatFileSize(img.size)}`)
          .join(', ') +
        `. Please resize these images before sending.`
    }
    super(message)
    this.name = 'ImageSizeError'
  }
}

/**
 * Type guard to check if a block is a base64 image block
 */
function isBase64ImageBlock(
  block: unknown,
): block is Base64ImageBlock {
  if (typeof block !== 'object' || block === null) return false
  const b = block as Record<string, unknown>
  if (b.type !== 'image') return false
  if (typeof b.source !== 'object' || b.source === null) return false
  const source = b.source as Record<string, unknown>
  return source.type === 'base64' && typeof source.data === 'string'
}

type Base64ImageBlock = {
  type: 'image'
  source: { type: 'base64'; data: string; media_type?: string }
}

type ImageVerdict =
  | { kind: 'ok' }
  | { kind: 'relabel'; mediaType: string }
  | { kind: 'refuse'; reason: string }

// Every request re-sends the whole history, and the base64 check is linear in
// the payload, so each block is judged once. Keyed by the block object: a
// history block is the same object from one request to the next, and a
// verdict never outlives its block.
const verdicts = new WeakMap<Base64ImageBlock, ImageVerdict>()

function verdictFor(block: Base64ImageBlock): ImageVerdict {
  let verdict = verdicts.get(block)
  if (!verdict) {
    verdict = judgeImage(block)
    verdicts.set(block, verdict)
  }
  return verdict
}

/**
 * What the API would make of one image's bytes, read from a 64-byte sniff
 * and a charset check — never a decode, so it can run on every request. A
 * truncated image with an intact header passes; the resizer catches those
 * where images enter.
 */
function judgeImage(block: Base64ImageBlock): ImageVerdict {
  const { data, media_type: declared } = block.source
  if (data.length === 0) {
    return { kind: 'refuse', reason: 'the image data is empty' }
  }
  if (!BASE64_RE.test(data)) {
    return { kind: 'refuse', reason: 'the image data is not valid base64' }
  }
  const detected = detectImageFormatFromBuffer(
    Buffer.from(data.slice(0, SNIFF_BASE64_CHARS), 'base64'),
  )
  if (!detected) {
    return {
      kind: 'refuse',
      reason: `the bytes labelled ${declared ?? '(no type)'} are not a PNG, JPEG, GIF or WebP image`,
    }
  }
  return detected === declared
    ? { kind: 'ok' }
    : { kind: 'relabel', mediaType: detected }
}

function refusedImageText(reason: string): { type: 'text'; text: string } {
  return { type: 'text', text: `[image could not be sent: ${reason}]` }
}

/**
 * One image block as the API will take it: the same object when it is fine
 * (so the prompt-cache prefix does not move), relabelled when its bytes are
 * another API format, or a text block saying why it was dropped.
 */
function sanitizeImageBlock(block: Base64ImageBlock): unknown {
  const verdict = verdictFor(block)
  if (verdict.kind === 'ok') return block
  if (verdict.kind === 'relabel') {
    return {
      ...block,
      source: { ...block.source, media_type: verdict.mediaType },
    }
  }
  logForDebugging(`Image block replaced with text: ${verdict.reason}`, {
    level: 'warn',
  })
  return refusedImageText(verdict.reason)
}

/** A tool_result's images, sanitized; the same block when none changed. */
function sanitizeToolResultImages(block: Record<string, unknown>): unknown {
  const content = block.content
  if (!Array.isArray(content)) return block
  let changed = false
  const next = content.map((inner: unknown) => {
    if (!isBase64ImageBlock(inner)) return inner
    // A history block that throws would fail every later turn, so an
    // oversized tool_result image becomes text instead of an ImageSizeError.
    const size = inner.source.data.length
    const out =
      size > API_IMAGE_MAX_BASE64_SIZE
        ? refusedImageText(
            `its base64 size (${formatFileSize(size)}) exceeds the API limit (${formatFileSize(API_IMAGE_MAX_BASE64_SIZE)})`,
          )
        : sanitizeImageBlock(inner)
    if (out !== inner) changed = true
    return out
  })
  return changed ? { ...block, content: next } : block
}

function isToolResultBlock(block: unknown): block is Record<string, unknown> {
  return (
    typeof block === 'object' &&
    block !== null &&
    (block as Record<string, unknown>).type === 'tool_result'
  )
}

/**
 * The request-boundary image guard, the last step of normalizeMessagesForAPI.
 * It walks every image block of every user message — top-level and inside
 * tool_result content — and lets through only what the API decodes: empty
 * or non-base64 data, or bytes that are not png/jpeg/gif/webp, become a text
 * block; an API format under the wrong label is relabelled. It is the only
 * place a session already saved with a bad image (resume) can heal.
 *
 * Size: a user's own top-level image over the limit still throws
 * ImageSizeError (its "esc esc" UX); a tool_result image over it becomes text.
 *
 * Note: The API's 5MB limit applies to the base64-encoded string length,
 * not the decoded raw bytes.
 *
 * Works with UserMessage/AssistantMessage types (which have { type, message }).
 *
 * @param messages - Array of messages to sanitize
 * @returns the messages; one with nothing to change is the same object
 * @throws ImageSizeError if any top-level image exceeds the API limit
 */
export function sanitizeImagesForAPI<T>(messages: T[]): T[] {
  const oversizedImages: OversizedImage[] = []
  let imageIndex = 0

  const sanitized = messages.map(msg => {
    if (typeof msg !== 'object' || msg === null) return msg

    const m = msg as Record<string, unknown>

    // Handle wrapped message format { type: 'user', message: { role, content } }
    // Only check user messages
    if (m.type !== 'user') return msg

    const innerMessage = m.message as Record<string, unknown> | undefined
    if (!innerMessage) return msg

    const content = innerMessage.content
    if (typeof content === 'string' || !Array.isArray(content)) return msg

    let changed = false
    const next = content.map((block: unknown) => {
      let out = block
      if (isBase64ImageBlock(block)) {
        imageIndex++
        // Check the base64-encoded string length directly (not decoded bytes)
        // The API limit applies to the base64 payload size
        const base64Size = block.source.data.length
        if (base64Size > API_IMAGE_MAX_BASE64_SIZE) {
          oversizedImages.push({ index: imageIndex, size: base64Size })
        } else {
          out = sanitizeImageBlock(block)
        }
      } else if (isToolResultBlock(block)) {
        out = sanitizeToolResultImages(block)
      }
      if (out !== block) changed = true
      return out
    })
    if (!changed) return msg
    return { ...m, message: { ...innerMessage, content: next } } as T
  })

  if (oversizedImages.length > 0) {
    throw new ImageSizeError(oversizedImages, API_IMAGE_MAX_BASE64_SIZE)
  }
  return sanitized
}
