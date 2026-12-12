// Facts the opencode-round image fixes rest on (2026-12-12). All CONTROL:
// green on main, and they must stay green — if one turns, the design's
// premise moved (an SDK bump widened the media types, or a sharp bump
// dropped a format or learned BMP).
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { createRequire } from 'module'
import { dirname, join } from 'path'

import { bmp2x2, sharp, solid, SVG } from 'src/terminal/image/__testutils__/imageFixtures.js'

const SDK_MESSAGES_DTS = join(
  dirname(createRequire(import.meta.url).resolve('@anthropic-ai/sdk/package.json')),
  'resources/messages/messages.d.ts',
)

const BASE64_IMAGE_SOURCE_RE = /interface Base64ImageSource \{[^}]*media_type: ([^;]+);/

describe('facts', () => {
  test('CONTROL: the SDK Base64ImageSource media_type is exactly png/jpeg/gif/webp', () => {
    const m = readFileSync(SDK_MESSAGES_DTS, 'utf8').match(BASE64_IMAGE_SOURCE_RE)
    expect(m?.[1]).toBe("'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp'")
  })

  test('CONTROL: sharp in this build rasterizes SVG (and reads TIFF/AVIF) to PNG', async () => {
    const out = await sharp(SVG).png().toBuffer()
    expect((await sharp(out).metadata()).format).toBe('png')
    expect((await sharp(await sharp(await solid('tiff')).png().toBuffer()).metadata()).format).toBe('png')
    expect((await sharp(await sharp(await solid('avif')).png().toBuffer()).metadata()).format).toBe('png')
  })

  test('CONTROL: sharp cannot read BMP (must be converted elsewhere or refused)', async () => {
    await expect(sharp(bmp2x2()).metadata()).rejects.toThrow('unsupported image format')
  })
})
