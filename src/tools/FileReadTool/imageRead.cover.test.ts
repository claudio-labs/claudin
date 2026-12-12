// Cover suite for readImageWithTokenBudget (imageRead.ts): the read, the
// standard resize, and the token-budget ladder (aggressive compression, then
// a direct 400px JPEG) — on real images, with the resizer's two entry points
// spied only where a test needs one of them to fail.
//
// Pinned only where the opencode-round fixes keep the outcome: a valid image
// in, a valid png/jpeg out. Its raw-buffer fallbacks on bytes that are not
// an image are the red suite's (imageRead.invalidImage.test.ts).
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import * as resizer from 'src/terminal/image/imageResizer.js'
import { readImageWithTokenBudget } from 'src/tools/FileReadTool/imageRead.js'
import {
  imageBlockProblems,
  pngHeaderPaddedTo,
  sharp,
  solid,
  useRealImageProcessor,
} from 'src/terminal/image/__testutils__/imageFixtures.js'

useRealImageProcessor()

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'image-read-cover-'))
})
afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const spies: Array<{ mockRestore(): void }> = []
afterEach(() => {
  for (const s of spies.splice(0)) s.mockRestore()
})

function fixture(name: string, bytes: Buffer): string {
  const p = join(dir, name)
  writeFileSync(p, bytes)
  return p
}

const asBlock = (file: { base64: string; type: string }) => ({
  type: 'image',
  source: { type: 'base64', media_type: file.type, data: file.base64 },
})

describe('readImageWithTokenBudget', () => {
  test('an empty file is refused, naming the path', async () => {
    const p = fixture('empty.png', Buffer.alloc(0))
    await expect(readImageWithTokenBudget(p)).rejects.toThrow(`Image file is empty: ${p}`)
  })

  test('a small PNG is returned byte-identical with its type, size, dimensions and path', async () => {
    const png = await solid('png', 30, 20)
    const p = fixture('small.png', png)
    const out = await readImageWithTokenBudget(p)
    expect(out).toEqual({
      type: 'image',
      file: {
        base64: png.toString('base64'),
        type: 'image/png',
        originalSize: png.length,
        dimensions: { originalWidth: 30, originalHeight: 20, displayWidth: 30, displayHeight: 20 },
        filePath: p,
      },
    })
  })

  test('JPEG bytes in a .png file are labelled image/jpeg', async () => {
    const p = fixture('photo.png', await solid('jpeg'))
    expect((await readImageWithTokenBudget(p)).file.type).toBe('image/jpeg')
  })

  test('maxBytes caps how much of the file is read', async () => {
    const png = await solid('png')
    const p = fixture('capped.png', png)
    const read = spyOn(resizer, 'maybeResizeAndDownsampleImageBuffer')
    spies.push(read)
    await readImageWithTokenBudget(p, 100_000, 16).catch(() => undefined)
    expect(read.mock.calls[0]?.[0].length).toBe(16)
  })

  test('an ImageResizeError from the resize is the caller’s to see', async () => {
    // A PNG header declaring 3000x2000 that no decoder can open.
    const p = fixture('huge.png', pngHeaderPaddedTo(64, 3000, 2000))
    await expect(readImageWithTokenBudget(p)).rejects.toBeInstanceOf(resizer.ImageResizeError)
  })

  test('any other resize failure falls back to the bytes as read, typed from their magic bytes', async () => {
    const png = await solid('png')
    const p = fixture('fallback.png', png)
    spies.push(
      spyOn(resizer, 'maybeResizeAndDownsampleImageBuffer').mockRejectedValue(new TypeError('boom')),
    )
    const out = await readImageWithTokenBudget(p)
    expect(out.file).toEqual({
      base64: png.toString('base64'),
      type: 'image/png',
      originalSize: png.length,
      dimensions: undefined,
      filePath: p,
    })
  })

  test('over the token budget: compressed from the same buffer into a valid image', async () => {
    const png = await solid('png', 200, 200)
    const p = fixture('budget.png', png)
    const out = await readImageWithTokenBudget(p, 40)
    expect(out.file.filePath).toBe(p)
    expect(out.file.originalSize).toBe(png.length)
    expect(out.file.dimensions).toBeUndefined()
    expect(await imageBlockProblems(asBlock(out.file))).toEqual([])
  })

  test('the compression gets the budget and the detected media type', async () => {
    const p = fixture('budget-args.png', await solid('jpeg', 200, 200))
    const compress = spyOn(resizer, 'compressImageBufferWithTokenLimit')
    spies.push(compress)
    await readImageWithTokenBudget(p, 40)
    expect(compress.mock.calls[0]?.slice(1)).toEqual([40, 'image/jpeg'])
  })

  test('when that compression fails, a 400px JPEG at quality 20 is made directly', async () => {
    const png = await solid('png', 1000, 500)
    const p = fixture('budget-fallback.png', png)
    spies.push(
      spyOn(resizer, 'compressImageBufferWithTokenLimit').mockRejectedValue(new Error('no')),
    )
    const out = await readImageWithTokenBudget(p, 10)
    expect(out.file.type).toBe('image/jpeg')
    expect(out.file.originalSize).toBe(png.length)
    expect(out.file.filePath).toBe(p)
    const meta = await sharp(Buffer.from(out.file.base64, 'base64')).metadata()
    expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 400, 200])
  })
})
