// Shared image fixtures for the image suites (resizer, Read, MCP results,
// paste, the request-boundary guard).
//
// Every fixture is built in memory: real PNG/JPEG/GIF/WebP/TIFF/AVIF bytes
// from sharp, an SVG string, and uncompressed BMPs written byte by byte
// (sharp/libvips cannot read BMP, so those bytes are assembled here).
//
// `useRealImageProcessor()` pins `getImageProcessor()` to the sharp this file
// imports, through a spy restored after each test. It is defensive: no suite
// `mock.module`s the processor module (`imageResizer.test.ts` stubs it with a
// restorable spy), but a module mock would outlive its file under `bun test`,
// so a suite that needs the real decoder calls this at its top level and the
// run order can never hand it a stub.
//
// This is NOT a `*.test.ts` file: it declares no tests and bun does not
// collect it. It is only ever imported.

import { afterEach, beforeEach, spyOn } from 'bun:test'
import sharp from 'sharp'

import * as imageProcessor from 'src/tools/FileReadTool/imageProcessor.js'
import type { SharpFunction } from 'src/tools/FileReadTool/imageProcessor.js'

export { sharp }

/** The real sharp, typed as the processor seam the resizer expects. */
export const realSharp = sharp as unknown as SharpFunction

type ProcessorSpy = ReturnType<typeof spyOn<typeof imageProcessor, 'getImageProcessor'>>

let processorSpy: ProcessorSpy | undefined

/** The live spy installed by `useRealImageProcessor()` (for per-test overrides). */
export function processorSeam(): ProcessorSpy {
  if (!processorSpy) throw new Error('useRealImageProcessor() was not called in this file')
  return processorSpy
}

export function useRealImageProcessor(): void {
  beforeEach(() => {
    processorSpy = spyOn(imageProcessor, 'getImageProcessor').mockImplementation(
      async () => realSharp,
    )
  })
  afterEach(() => {
    processorSpy?.mockRestore()
    processorSpy = undefined
  })
}

export type SolidFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'tiff' | 'avif'

/** A real `width`x`height` image of one colour in the given format. */
export function solid(fmt: SolidFormat, width = 64, height = 64): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 10, b: 10 } },
  })
    [fmt]()
    .toBuffer()
}

export const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10" fill="red"/></svg>',
)

/** 2x2 24-bit BMP with a constant body (sharp/libvips cannot read BMP). */
export function bmp2x2(): Buffer {
  const b = Buffer.alloc(70)
  b.write('BM', 0, 'ascii')
  b.writeUInt32LE(70, 2)
  b.writeUInt32LE(54, 10)
  b.writeUInt32LE(40, 14)
  b.writeInt32LE(2, 18)
  b.writeInt32LE(2, 22)
  b.writeUInt16LE(1, 26)
  b.writeUInt16LE(24, 28)
  b.writeUInt32LE(16, 34)
  b.fill(0x7f, 54)
  return b
}

export type Rgb = readonly [number, number, number]

/**
 * The 2x2 picture every BMP fixture encodes, as rows from the TOP:
 *   red   green
 *   blue  white
 */
export const BMP_PIXELS: readonly (readonly Rgb[])[] = [
  [
    [255, 0, 0],
    [0, 255, 0],
  ],
  [
    [0, 0, 255],
    [255, 255, 255],
  ],
]

/**
 * Uncompressed 24-bit BI_RGB BMP, BITMAPINFOHEADER (40 bytes), stored
 * bottom-up (positive height) with rows padded to 4 bytes — what Windows
 * writes by default.
 */
export function bmp24BottomUp(pixels = BMP_PIXELS): Buffer {
  const height = pixels.length
  const width = pixels[0]!.length
  const rowSize = Math.ceil((width * 3) / 4) * 4
  const dataOffset = 14 + 40
  const size = dataOffset + rowSize * height
  const b = Buffer.alloc(size)
  b.write('BM', 0, 'ascii')
  b.writeUInt32LE(size, 2)
  b.writeUInt32LE(dataOffset, 10)
  b.writeUInt32LE(40, 14) // BITMAPINFOHEADER
  b.writeInt32LE(width, 18)
  b.writeInt32LE(height, 22) // positive = bottom-up
  b.writeUInt16LE(1, 26) // planes
  b.writeUInt16LE(24, 28) // bpp
  b.writeUInt32LE(0, 30) // BI_RGB
  b.writeUInt32LE(rowSize * height, 34)
  b.writeInt32LE(2835, 38)
  b.writeInt32LE(2835, 42)
  for (let y = 0; y < height; y++) {
    const row = pixels[height - 1 - y]!
    const rowStart = dataOffset + y * rowSize
    for (let x = 0; x < width; x++) {
      const [r, g, bl] = row[x]!
      b[rowStart + x * 3] = bl
      b[rowStart + x * 3 + 1] = g
      b[rowStart + x * 3 + 2] = r
    }
  }
  return b
}

/**
 * Uncompressed 32-bit BI_BITFIELDS BMP with a BITMAPV5HEADER (124 bytes),
 * stored top-down (negative height), BGRA masks and an opaque alpha — the
 * shape a Windows clipboard DIBV5 converts to.
 */
export function bmp32TopDownBitfields(pixels = BMP_PIXELS): Buffer {
  const height = pixels.length
  const width = pixels[0]!.length
  const headerSize = 124
  const dataOffset = 14 + headerSize
  const size = dataOffset + width * 4 * height
  const b = Buffer.alloc(size)
  b.write('BM', 0, 'ascii')
  b.writeUInt32LE(size, 2)
  b.writeUInt32LE(dataOffset, 10)
  b.writeUInt32LE(headerSize, 14) // BITMAPV5HEADER
  b.writeInt32LE(width, 18)
  b.writeInt32LE(-height, 22) // negative = top-down
  b.writeUInt16LE(1, 26)
  b.writeUInt16LE(32, 28)
  b.writeUInt32LE(3, 30) // BI_BITFIELDS
  b.writeUInt32LE(width * 4 * height, 34)
  b.writeInt32LE(2835, 38)
  b.writeInt32LE(2835, 42)
  b.writeUInt32LE(0x00ff0000, 54) // red mask
  b.writeUInt32LE(0x0000ff00, 58) // green mask
  b.writeUInt32LE(0x000000ff, 62) // blue mask
  b.writeUInt32LE(0xff000000, 66) // alpha mask
  b.write('BGRs', 70, 'latin1') // LCS_WINDOWS_COLOR_SPACE, little-endian 'sRGB'
  b.writeUInt32LE(4, 122) // bV5Intent = LCS_GM_IMAGES
  for (let y = 0; y < height; y++) {
    const row = pixels[y]!
    const rowStart = dataOffset + y * width * 4
    for (let x = 0; x < width; x++) {
      const [r, g, bl] = row[x]!
      b[rowStart + x * 4] = bl
      b[rowStart + x * 4 + 1] = g
      b[rowStart + x * 4 + 2] = r
      b[rowStart + x * 4 + 3] = 0xff
    }
  }
  return b
}

/** The RGB pixels of an encoded image, rows from the top. */
export async function decodePixels(bytes: Buffer): Promise<readonly (readonly Rgb[])[]> {
  const { data, info } = await sharp(bytes)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true })
  const rows: Rgb[][] = []
  for (let y = 0; y < info.height; y++) {
    const row: Rgb[] = []
    for (let x = 0; x < info.width; x++) {
      const i = (y * info.width + x) * info.channels
      row.push([data[i]!, data[i + 1]!, data[i + 2]!])
    }
    rows.push(row)
  }
  return rows
}

/** A buffer with a valid PNG signature + IHDR, padded to `totalBytes`. */
export function pngHeaderPaddedTo(totalBytes: number, width = 10, height = 10): Buffer {
  const buf = Buffer.alloc(Math.max(totalBytes, 33))
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  return buf
}

// The four media types the Anthropic API accepts for a base64 image
// (node_modules/@anthropic-ai/sdk/resources/messages/messages.d.ts, Base64ImageSource).
export const API_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp']

type ImageBlockLike = {
  type: string
  source?: { type: string; media_type?: string; data?: string }
}

/**
 * What the provider would object to in an image block: an unsupported
 * media_type, bytes that do not decode, or a label that does not match the
 * bytes. Empty list = the block is safe to send.
 */
export async function imageBlockProblems(block: ImageBlockLike): Promise<string[]> {
  const problems: string[] = []
  const mt = block.source?.media_type ?? '(none)'
  if (!API_IMAGE_TYPES.includes(mt)) problems.push(`media_type ${mt} is not one the API accepts`)
  const bytes = Buffer.from(block.source?.data ?? '', 'base64')
  if (bytes.length === 0) {
    problems.push('empty image data')
    return problems
  }
  try {
    const meta = await sharp(bytes).metadata()
    await sharp(bytes).raw().toBuffer() // full decode, not just the header
    const fmt = meta.format
    if (`image/${fmt}` !== mt) problems.push(`labelled ${mt} but the bytes are ${fmt}`)
  } catch (e) {
    problems.push(`labelled ${mt} but the bytes do not decode (${(e as Error).message.split('\n')[0]})`)
  }
  return problems
}

/** Problems of every image block in a content array. */
export async function allImageProblems(content: unknown): Promise<string[]> {
  if (!Array.isArray(content)) return []
  const out: string[] = []
  for (const b of content as ImageBlockLike[]) {
    if (b.type === 'image') out.push(...(await imageBlockProblems(b)))
  }
  return out
}
