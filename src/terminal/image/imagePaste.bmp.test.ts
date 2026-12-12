// N3 (opencode round 2026-12-12): a BMP pasted from the clipboard — what
// Windows hands WSL2 by default — is decoded by bmpDecode.ts (uncompressed
// BI_RGB / BI_BITFIELDS, 24/32-bit, bottom-up and top-down), which hands sharp
// raw RGBA, because libvips cannot read BMP. Before 2026-12-12 the paste
// converted it with `sharp(...).png()`, which threw, and the paste failed
// silently (getImageFromClipboard's bare catch returned null).
//
// The BMPs are assembled byte by byte (imageFixtures.ts) from one 2x2 picture,
// so each N3 test also checks orientation and channel order: the PNG that comes
// out must have the same pixels, row by row. The controls pin a PNG paste and
// the fact that sharp itself reads neither BMP fixture.
import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'fs'
import { join } from 'path'

import { getImageFromClipboard, tryReadImageFromPath } from 'src/terminal/image/imagePaste.js'
import { useFakeClipboard } from 'src/terminal/image/__testutils__/fakeClipboard.js'
import {
  BMP_PIXELS,
  bmp24BottomUp,
  bmp32TopDownBitfields,
  decodePixels,
  sharp,
  solid,
  useRealImageProcessor,
} from 'src/terminal/image/__testutils__/imageFixtures.js'

useRealImageProcessor()
const clipboard = useFakeClipboard()

const onLinux = process.platform === 'linux'

async function pastedPixels(out: { base64: string; mediaType: string } | null) {
  expect(out).not.toBeNull()
  expect(out!.mediaType).toBe('image/png')
  return decodePixels(Buffer.from(out!.base64, 'base64'))
}

describe.skipIf(!onLinux)('N3 BMP from the clipboard', () => {
  test('N3a: a 24-bit bottom-up BI_RGB BMP on the clipboard is pasted as a PNG with the same pixels', async () => {
    clipboard.set({ targets: 'image/bmp', type: 'image/bmp', file: bmp24BottomUp() })
    expect(await pastedPixels(await getImageFromClipboard())).toEqual(BMP_PIXELS)
  })

  test('N3b: a 32-bit top-down BI_BITFIELDS BMP (V5 header) on the clipboard is pasted as a PNG with the same pixels', async () => {
    clipboard.set({ targets: 'image/bmp', type: 'image/bmp', file: bmp32TopDownBitfields() })
    expect(await pastedPixels(await getImageFromClipboard())).toEqual(BMP_PIXELS)
  })

  test('N3c: a dropped file holding a 24-bit BMP is read as a PNG with the same pixels', async () => {
    // `.bmp` is not an image path to the paste handler; a BMP under an image
    // extension is what reaches the conversion.
    const p = join(clipboard.dir(), 'dropped-bitmap.png')
    writeFileSync(p, bmp24BottomUp())
    const out = await tryReadImageFromPath(p).catch((e: Error) => {
      throw new Error(`tryReadImageFromPath threw: ${e.message}`)
    })
    expect(await pastedPixels(out)).toEqual(BMP_PIXELS)
  })

  test('control: a PNG on the clipboard is still pasted byte-identical', async () => {
    const png = await solid('png')
    clipboard.set({ targets: 'image/png', type: 'image/png', file: png })
    expect((await getImageFromClipboard())?.base64).toBe(png.toString('base64'))
  })

  test('control (fact): sharp itself reads neither BMP fixture — the decoder has to be ours', async () => {
    await expect(sharp(bmp24BottomUp()).metadata()).rejects.toThrow('unsupported image format')
    await expect(sharp(bmp32TopDownBitfields()).metadata()).rejects.toThrow('unsupported image format')
  })
})
