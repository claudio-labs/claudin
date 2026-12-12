// A pure decoder for the uncompressed BMPs a clipboard hands over — what
// Windows gives WSL2 by default. sharp/libvips cannot read BMP at all, so the
// paste path decodes here and hands sharp raw RGBA to encode as PNG.
//
// Supported: BI_RGB and BI_BITFIELDS, 24- and 32-bit, bottom-up (positive
// height) and top-down (negative height), any DIB header from
// BITMAPINFOHEADER (40 bytes) to BITMAPV5HEADER (124). Anything else
// (palettes, 16-bit, RLE, embedded JPEG/PNG) is refused with the reason.

import { ClaudeError } from 'src/shared/errors.js'

const FILE_HEADER_SIZE = 14
const INFO_HEADER_SIZE = 40
const BI_RGB = 0
const BI_BITFIELDS = 3

export class BmpDecodeError extends ClaudeError {}

export type DecodedBitmap = {
  width: number
  height: number
  /** width * height * 4 bytes, RGBA, rows from the top. */
  rgba: Buffer
}

/** Whether the bytes start with the BMP signature `BM`. */
export function isBmp(bytes: Buffer): boolean {
  return bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d
}

type Channel = { mask: number; shift: number; max: number }

function channelOf(mask: number): Channel {
  if (mask === 0) return { mask: 0, shift: 0, max: 0 }
  let shift = 0
  while (((mask >>> shift) & 1) === 0) shift++
  let bits = 0
  while (shift + bits < 32 && ((mask >>> (shift + bits)) & 1) === 1) bits++
  return { mask, shift, max: 2 ** bits - 1 }
}

function readChannel(pixel: number, channel: Channel): number {
  if (channel.max === 0) return 0
  const value = ((pixel & channel.mask) >>> 0) >>> channel.shift
  return channel.max === 255 ? value : Math.round((value * 255) / channel.max)
}

/**
 * Decode an uncompressed BMP to RGBA.
 * @throws BmpDecodeError naming what is unsupported or malformed
 */
export function decodeBmp(bytes: Buffer): DecodedBitmap {
  if (!isBmp(bytes)) throw new BmpDecodeError('not a BMP (no "BM" signature)')
  if (bytes.length < FILE_HEADER_SIZE + INFO_HEADER_SIZE) {
    throw new BmpDecodeError('BMP header is truncated')
  }
  const dataOffset = bytes.readUInt32LE(10)
  const headerSize = bytes.readUInt32LE(14)
  if (headerSize < INFO_HEADER_SIZE) {
    throw new BmpDecodeError(`BMP header of ${headerSize} bytes is not supported`)
  }
  const width = bytes.readInt32LE(18)
  const rawHeight = bytes.readInt32LE(22)
  const bpp = bytes.readUInt16LE(28)
  const compression = bytes.readUInt32LE(30)
  const height = Math.abs(rawHeight)
  const topDown = rawHeight < 0
  if (width <= 0 || height === 0) {
    throw new BmpDecodeError(`BMP size ${width}x${rawHeight} is not valid`)
  }
  if (bpp !== 24 && bpp !== 32) {
    throw new BmpDecodeError(`${bpp}-bit BMP is not supported (only 24 and 32)`)
  }
  if (compression !== BI_RGB && compression !== BI_BITFIELDS) {
    throw new BmpDecodeError(`BMP compression ${compression} is not supported`)
  }
  if (compression === BI_BITFIELDS && bpp !== 32) {
    throw new BmpDecodeError('BI_BITFIELDS is supported only at 32 bits')
  }

  // Masks sit right after the 40-byte header, whether they belong to a V2+
  // header or follow a BITMAPINFOHEADER; alpha has a slot only from V3 on.
  const masksAt = FILE_HEADER_SIZE + INFO_HEADER_SIZE
  const bitfields = compression === BI_BITFIELDS
  if (bitfields && bytes.length < masksAt + 12) {
    throw new BmpDecodeError('BMP color masks are truncated')
  }
  const red = channelOf(bitfields ? bytes.readUInt32LE(masksAt) : 0x00ff0000)
  const green = channelOf(bitfields ? bytes.readUInt32LE(masksAt + 4) : 0x0000ff00)
  const blue = channelOf(bitfields ? bytes.readUInt32LE(masksAt + 8) : 0x000000ff)
  const alpha = channelOf(
    bitfields && headerSize >= 56 ? bytes.readUInt32LE(masksAt + 12) : 0,
  )

  const bytesPerPixel = bpp / 8
  const rowSize = Math.ceil((bpp * width) / 32) * 4
  if (dataOffset + rowSize * height > bytes.length) {
    throw new BmpDecodeError('BMP pixel data is truncated')
  }

  const rgba = Buffer.alloc(width * height * 4)
  let anyAlpha = false
  for (let row = 0; row < height; row++) {
    const srcRow = topDown ? row : height - 1 - row
    const src = dataOffset + srcRow * rowSize
    for (let x = 0; x < width; x++) {
      const at = src + x * bytesPerPixel
      const pixel =
        bpp === 32
          ? bytes.readUInt32LE(at)
          : bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16)
      const out = (row * width + x) * 4
      rgba[out] = readChannel(pixel, red)
      rgba[out + 1] = readChannel(pixel, green)
      rgba[out + 2] = readChannel(pixel, blue)
      const a = readChannel(pixel, alpha)
      rgba[out + 3] = a
      if (a !== 0) anyAlpha = true
    }
  }
  // No alpha channel, or one left all zero (common in 32-bit clipboard
  // bitmaps): the image is opaque, not invisible.
  if (!anyAlpha) {
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255
  }
  return { width, height, rgba }
}
