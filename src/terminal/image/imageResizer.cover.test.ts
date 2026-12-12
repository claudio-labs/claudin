// Cover suite for imageResizer.ts: the resize/compress decisions, the
// processor-failure fallbacks, magic-byte detection and the metadata line.
//
// Two processors drive it, both through the `getImageProcessor()` seam (a
// spy, restored after each test — no module mock):
// - the real sharp, for what a real image does (formats, dimensions, decode);
// - a recording fake, for the size-dependent ladders (PNG palette → JPEG
//   qualities → resize → smaller resize), whose outcome depends on how many
//   bytes each attempt yields. The fake answers every chained call and
//   records it, so a test can say which attempt won.
//
// Only behavior the opencode-round image fixes (2026-12-12) kept is pinned
// here (valid png/jpeg/gif/webp in, the same family out). The fallbacks that
// round removed — unknown bytes passed through as image/png, a truncated image
// returned as-is — are asserted the other way round by the suites that pin it
// (imageRead.invalidImage, toolResult.images, imageValidation).
import { describe, expect, test } from 'bun:test'

import {
  API_IMAGE_MAX_BASE64_SIZE,
  IMAGE_MAX_HEIGHT,
  IMAGE_MAX_WIDTH,
  IMAGE_TARGET_RAW_SIZE,
} from 'src/shared/constants/apiLimits.js'
import {
  compressImageBlock,
  compressImageBuffer,
  compressImageBufferWithTokenLimit,
  createImageMetadataText,
  detectImageFormatFromBase64,
  detectImageFormatFromBuffer,
  ImageResizeError,
  maybeResizeAndDownsampleImageBlock,
  maybeResizeAndDownsampleImageBuffer,
} from 'src/terminal/image/imageResizer.js'
import {
  ImageProcessorUnavailableError,
  type SharpFunction,
} from 'src/tools/FileReadTool/imageProcessor.js'
import {
  pngHeaderPaddedTo,
  processorSeam,
  sharp,
  solid,
  useRealImageProcessor,
} from 'src/terminal/image/__testutils__/imageFixtures.js'

useRealImageProcessor()

// ---------------------------------------------------------------------------
// The recording fake processor
// ---------------------------------------------------------------------------

type FakeMeta = { width?: number; height?: number; format?: string }

/**
 * A sharp stand-in. Each `sharp(input)` call starts a chain; every method
 * call is recorded as `name` or `name:<first arg as JSON>`; `toBuffer()`
 * yields `size(chain)` zero bytes; `metadata()` yields `meta`.
 */
function fakeProcessor(meta: FakeMeta, size: (chain: string[]) => number) {
  const chains: string[][] = []
  const fn = ((_input: Buffer) => {
    const chain: string[] = []
    chains.push(chain)
    const instance: object = new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') return undefined
          if (prop === 'metadata') return async () => meta
          if (prop === 'toBuffer') return async () => Buffer.alloc(size(chain))
          return (...args: unknown[]) => {
            chain.push(args.length > 0 ? `${String(prop)}:${JSON.stringify(args[0])}` : String(prop))
            return instance
          }
        },
      },
    )
    return instance
  }) as unknown as SharpFunction
  return { fn, chains }
}

function useProcessor(fn: SharpFunction): void {
  processorSeam().mockImplementation(async () => fn)
}

function failProcessor(error: unknown): void {
  processorSeam().mockImplementation(async () => {
    throw error
  })
}

const BIG = IMAGE_TARGET_RAW_SIZE + 1
const has = (chain: string[], op: string) => chain.some(c => c.startsWith(op))

// ---------------------------------------------------------------------------
// maybeResizeAndDownsampleImageBuffer — real images
// ---------------------------------------------------------------------------

describe('maybeResizeAndDownsampleImageBuffer with real images', () => {
  test('a small valid PNG comes back byte-identical, labelled png, with its dimensions', async () => {
    const png = await solid('png')
    const out = await maybeResizeAndDownsampleImageBuffer(png, png.length, 'png')
    expect(out.buffer).toBe(png)
    expect(out.mediaType).toBe('png')
    expect(out.dimensions).toEqual({
      originalWidth: 64,
      originalHeight: 64,
      displayWidth: 64,
      displayHeight: 64,
    })
  })

  test.each(['jpeg', 'gif', 'webp'] as const)(
    'a small valid %s is labelled by its content, not by the extension hint',
    async fmt => {
      const bytes = await solid(fmt)
      const out = await maybeResizeAndDownsampleImageBuffer(bytes, bytes.length, 'png')
      expect(out.buffer).toBe(bytes)
      expect(out.mediaType).toBe(fmt)
    },
  )

  test('a PNG wider than the cap is resized to the cap, keeping the aspect ratio', async () => {
    const png = await solid('png', 2000, 1000)
    const out = await maybeResizeAndDownsampleImageBuffer(png, png.length, 'png')
    expect(out.mediaType).toBe('png')
    expect(out.dimensions).toEqual({
      originalWidth: 2000,
      originalHeight: 1000,
      displayWidth: IMAGE_MAX_WIDTH,
      displayHeight: 784,
    })
    const meta = await sharp(out.buffer).metadata()
    expect([meta.width, meta.height]).toEqual([IMAGE_MAX_WIDTH, 784])
  })

  test('an empty buffer is refused before any processing', async () => {
    await expect(maybeResizeAndDownsampleImageBuffer(Buffer.alloc(0), 0, 'png')).rejects.toThrow(
      new ImageResizeError('Image file is empty (0 bytes)'),
    )
  })

  test('ImageResizeError carries its own name', () => {
    expect(new ImageResizeError('x').name).toBe('ImageResizeError')
  })
})

// ---------------------------------------------------------------------------
// maybeResizeAndDownsampleImageBuffer — the size ladders (fake processor)
// ---------------------------------------------------------------------------

describe('maybeResizeAndDownsampleImageBuffer size ladders', () => {
  const input = Buffer.from('input-bytes')
  const dims = (w: number, h: number, dw = w, dh = h) => ({
    originalWidth: w,
    originalHeight: h,
    displayWidth: dw,
    displayHeight: dh,
  })

  test('within the dimension cap but over the byte target: a PNG tries palette PNG first', async () => {
    const fake = fakeProcessor({ width: 800, height: 600, format: 'png' }, () => 100)
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, BIG, 'png')
    expect(out.mediaType).toBe('png')
    expect(out.buffer.length).toBe(100)
    expect(out.dimensions).toEqual(dims(800, 600))
    expect(fake.chains[1]).toEqual(['png:{"compressionLevel":9,"palette":true}'])
  })

  test('a PNG whose palette form is still too big falls to JPEG quality 80', async () => {
    const fake = fakeProcessor({ width: 800, height: 600, format: 'png' }, c =>
      has(c, 'png') ? BIG : 100,
    )
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, BIG, 'png')
    expect(out.mediaType).toBe('jpeg')
    expect(out.dimensions).toEqual(dims(800, 600))
    expect(fake.chains.at(-1)).toEqual(['jpeg:{"quality":80}'])
  })

  test('a JPEG steps down the qualities until one fits (no palette attempt)', async () => {
    const fake = fakeProcessor({ width: 800, height: 600, format: 'jpeg' }, c =>
      c.includes('jpeg:{"quality":40}') ? 100 : BIG,
    )
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, BIG, 'jpg')
    expect(out.mediaType).toBe('jpeg')
    expect(fake.chains.slice(1).map(c => c.join())).toEqual([
      'jpeg:{"quality":80}',
      'jpeg:{"quality":60}',
      'jpeg:{"quality":40}',
    ])
  })

  test('when no quality fits, a plain resize at the same size that fits keeps the format', async () => {
    const fake = fakeProcessor({ width: 800, height: 600, format: 'webp' }, c =>
      c.length === 1 && has(c, 'resize') ? 100 : BIG,
    )
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, BIG, 'webp')
    expect(out.mediaType).toBe('webp')
    expect(out.dimensions).toEqual(dims(800, 600))
    expect(fake.chains.at(-1)).toEqual(['resize:800'])
  })

  test('a wide image is resized to the width cap and its height scaled', async () => {
    const fake = fakeProcessor({ width: 3000, height: 1500, format: 'png' }, () => 100)
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, 10, 'png')
    expect(out.mediaType).toBe('png')
    expect(out.dimensions).toEqual(dims(3000, 1500, IMAGE_MAX_WIDTH, 784))
    expect(fake.chains[1]).toEqual([`resize:${IMAGE_MAX_WIDTH}`])
  })

  test('a tall image is resized to the height cap and its width scaled', async () => {
    const fake = fakeProcessor({ width: 1000, height: 3000, format: 'jpeg' }, () => 100)
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, 10, 'jpeg')
    expect(out.mediaType).toBe('jpeg')
    expect(out.dimensions).toEqual(dims(1000, 3000, 523, IMAGE_MAX_HEIGHT))
  })

  test('an image over the cap whose resize is still too big tries palette PNG at the new size', async () => {
    const fake = fakeProcessor({ width: 3000, height: 1500, format: 'png' }, c =>
      has(c, 'png') ? 100 : BIG,
    )
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, 10, 'png')
    expect(out.mediaType).toBe('png')
    expect(out.dimensions).toEqual(dims(3000, 1500, IMAGE_MAX_WIDTH, 784))
    expect(fake.chains.at(-1)).toEqual([
      `resize:${IMAGE_MAX_WIDTH}`,
      'png:{"compressionLevel":9,"palette":true}',
    ])
  })

  test('then JPEG qualities at the new size', async () => {
    const fake = fakeProcessor({ width: 3000, height: 1500, format: 'png' }, c =>
      c.includes('jpeg:{"quality":60}') ? 100 : BIG,
    )
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, 10, 'png')
    expect(out.mediaType).toBe('jpeg')
    expect(out.dimensions).toEqual(dims(3000, 1500, IMAGE_MAX_WIDTH, 784))
    expect(fake.chains.at(-1)).toEqual([`resize:${IMAGE_MAX_WIDTH}`, 'jpeg:{"quality":60}'])
  })

  test('and as a last resort a 1000px-wide JPEG at quality 20, whatever its size', async () => {
    const fake = fakeProcessor({ width: 3000, height: 1500, format: 'jpeg' }, () => BIG)
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, 10, 'jpeg')
    expect(out.mediaType).toBe('jpeg')
    expect(out.dimensions).toEqual(dims(3000, 1500, 1000, 500))
    expect(fake.chains.at(-1)).toEqual(['resize:1000', 'jpeg:{"quality":20}'])
  })

  test('with no dimensions in the metadata, an input over the target is re-encoded as JPEG', async () => {
    const fake = fakeProcessor({ format: 'png' }, () => 100)
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, BIG, 'png')
    expect(out).toEqual({ buffer: Buffer.alloc(100), mediaType: 'jpeg' })
    expect(fake.chains[1]).toEqual(['jpeg:{"quality":80}'])
  })

  test('with no dimensions and an input within the target, the bytes come back with the format', async () => {
    const fake = fakeProcessor({ format: 'png' }, () => 100)
    useProcessor(fake.fn)
    const out = await maybeResizeAndDownsampleImageBuffer(input, 10, 'png')
    expect(out.buffer).toBe(input)
    expect(out.mediaType).toBe('png')
    expect(out.dimensions).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// maybeResizeAndDownsampleImageBuffer — when processing fails
// ---------------------------------------------------------------------------

describe('maybeResizeAndDownsampleImageBuffer when processing fails', () => {
  test('no processor at all: a PNG under the 5MB base64 limit passes through raw', async () => {
    failProcessor(new ImageProcessorUnavailableError())
    const png = await solid('png')
    const out = await maybeResizeAndDownsampleImageBuffer(png, png.length, 'png')
    expect(out.buffer).toBe(png)
    expect(out.mediaType).toBe('png')
  })

  test('no processor: a JPEG is labelled from its magic bytes, not the extension hint', async () => {
    failProcessor(new ImageProcessorUnavailableError())
    const jpeg = await solid('jpeg')
    const out = await maybeResizeAndDownsampleImageBuffer(jpeg, jpeg.length, 'png')
    expect(out.mediaType).toBe('jpeg')
  })

  test('no processor and over the 5MB base64 limit: refused, naming the missing processor', async () => {
    failProcessor(new ImageProcessorUnavailableError())
    const png = await solid('png')
    const err = await maybeResizeAndDownsampleImageBuffer(png, 4 * 1024 * 1024, 'png').catch(e => e)
    expect(err).toBeInstanceOf(ImageResizeError)
    expect((err as Error).message).toContain('No image processor is available in this build')
  })

  test('a processor failure on a PNG whose header is over the dimension cap is refused', async () => {
    failProcessor(new Error('vips: unsupported image format'))
    const png = pngHeaderPaddedTo(64, 3000, 2000)
    const err = await maybeResizeAndDownsampleImageBuffer(png, png.length, 'png').catch(e => e)
    expect(err).toBeInstanceOf(ImageResizeError)
    expect((err as Error).message).toContain(
      `dimensions exceed the ${IMAGE_MAX_WIDTH}x${IMAGE_MAX_HEIGHT}px limit`,
    )
  })

  test('a processor failure on an input over the 5MB base64 limit is refused', async () => {
    failProcessor(new Error('Input buffer contains unsupported image format'))
    const png = await solid('png')
    const err = await maybeResizeAndDownsampleImageBuffer(png, 4 * 1024 * 1024, 'png').catch(e => e)
    expect(err).toBeInstanceOf(ImageResizeError)
    expect((err as Error).message).toContain('exceeds the 5MB API limit and compression failed')
  })

  // Every failure class the analytics classifier knew about ends the same way
  // for an input too big to pass through: a user-facing ImageResizeError.
  test.each([
    ['a module that fails to load', Object.assign(new Error('x'), { code: 'MODULE_NOT_FOUND' })],
    ['an ESM module that fails to load', Object.assign(new Error('x'), { code: 'ERR_MODULE_NOT_FOUND' })],
    ['a native addon that fails to open', Object.assign(new Error('x'), { code: 'ERR_DLOPEN_FAILED' })],
    ['a permission error', Object.assign(new Error('x'), { code: 'EACCES' })],
    ['an EPERM error', Object.assign(new Error('x'), { code: 'EPERM' })],
    ['an ENOMEM error', Object.assign(new Error('x'), { code: 'ENOMEM' })],
    ['the native wrapper missing', new Error('Native image processor module not available')],
    ['a corrupt header', new Error('Input file has corrupt header')],
    ['a pixel limit', new Error('Input image exceeds pixel limit')],
    ['an allocation failure', new Error('Cannot allocate memory')],
    ['a timeout', new Error('processing timed out')],
    ['a libvips error', new Error('VipsJpeg: bad marker')],
    ['anything else', new Error('something odd')],
    ['a non-Error throw', 'a string'],
  ])('%s', async (_label, error) => {
    failProcessor(error)
    const png = await solid('png')
    await expect(
      maybeResizeAndDownsampleImageBuffer(png, API_IMAGE_MAX_BASE64_SIZE, 'png'),
    ).rejects.toBeInstanceOf(ImageResizeError)
  })
})

// ---------------------------------------------------------------------------
// maybeResizeAndDownsampleImageBlock
// ---------------------------------------------------------------------------

describe('maybeResizeAndDownsampleImageBlock', () => {
  test('a url image is returned as-is, with no dimensions', async () => {
    const block = { type: 'image', source: { type: 'url', url: 'https://x/y.png' } } as never
    const out = await maybeResizeAndDownsampleImageBlock(block)
    expect(out.block).toBe(block)
    expect(out.dimensions).toBeUndefined()
  })

  test('a valid base64 PNG block keeps its bytes and gains its dimensions', async () => {
    const png = await solid('png', 20, 10)
    const out = await maybeResizeAndDownsampleImageBlock({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') },
    })
    expect(out.block).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') },
    })
    expect(out.dimensions).toEqual({
      originalWidth: 20,
      originalHeight: 10,
      displayWidth: 20,
      displayHeight: 10,
    })
  })

  test('a JPEG declared image/png is relabelled image/jpeg', async () => {
    const jpeg = await solid('jpeg')
    const out = await maybeResizeAndDownsampleImageBlock({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: jpeg.toString('base64') },
    })
    expect((out.block.source as { media_type: string }).media_type).toBe('image/jpeg')
  })
})

// ---------------------------------------------------------------------------
// compressImageBuffer / WithTokenLimit / compressImageBlock
// ---------------------------------------------------------------------------

describe('compressImageBuffer', () => {
  test('a real PNG within the byte limit comes back unchanged as image/png', async () => {
    const png = await solid('png')
    const out = await compressImageBuffer(png, png.length)
    expect(out).toEqual({
      base64: png.toString('base64'),
      mediaType: 'image/png',
      originalSize: png.length,
    })
  })

  test('a real JPEG within the limit is image/jpeg', async () => {
    const jpeg = await solid('jpeg')
    expect((await compressImageBuffer(jpeg)).mediaType).toBe('image/jpeg')
  })

  test('with no format in the metadata, the caller-declared media type labels it (jpg → jpeg)', async () => {
    const fake = fakeProcessor({ width: 10, height: 10 }, () => 1)
    useProcessor(fake.fn)
    const out = await compressImageBuffer(Buffer.alloc(5), 10, 'image/jpg')
    expect(out.mediaType).toBe('image/jpeg')
  })

  test('progressive resizing keeps the format and stops at the first scale that fits', async () => {
    const fake = fakeProcessor({ width: 400, height: 200, format: 'png' }, c =>
      c[0] === 'resize:300' ? 10 : 1000,
    )
    useProcessor(fake.fn)
    const out = await compressImageBuffer(Buffer.alloc(500), 100)
    expect(out).toEqual({
      base64: Buffer.alloc(10).toString('base64'),
      mediaType: 'image/png',
      originalSize: 500,
    })
    expect(fake.chains.slice(1).map(c => c.join(' '))).toEqual([
      'resize:400 png:{"compressionLevel":9,"palette":true}',
      'resize:300 png:{"compressionLevel":9,"palette":true}',
    ])
  })

  test.each([
    ['jpeg', 'jpeg:{"quality":80}'],
    ['webp', 'webp:{"quality":80}'],
  ])('a %s is re-encoded in its own format while resizing', async (format, op) => {
    const fake = fakeProcessor({ width: 400, height: 200, format }, () => 10)
    useProcessor(fake.fn)
    const out = await compressImageBuffer(Buffer.alloc(500), 100)
    expect(out.mediaType as string).toBe(`image/${format}`)
    expect(fake.chains[1]).toEqual(['resize:400', op])
  })

  test('a gif is resized with no format-specific re-encode', async () => {
    const fake = fakeProcessor({ width: 400, height: 200, format: 'gif' }, () => 10)
    useProcessor(fake.fn)
    const out = await compressImageBuffer(Buffer.alloc(500), 100)
    expect(out.mediaType).toBe('image/gif')
    expect(fake.chains[1]).toEqual(['resize:400'])
  })

  test('missing dimensions are taken as 2000px for the scale ladder', async () => {
    const fake = fakeProcessor({ format: 'png' }, () => 10)
    useProcessor(fake.fn)
    await compressImageBuffer(Buffer.alloc(500), 100)
    expect(fake.chains[1]?.[0]).toBe('resize:2000')
  })

  test('a PNG no scale fits falls back to a 64-colour palette at 800px', async () => {
    const fake = fakeProcessor({ width: 4000, height: 4000, format: 'png' }, c =>
      c.some(op => op.includes('"colors":64')) ? 10 : 1000,
    )
    useProcessor(fake.fn)
    const out = await compressImageBuffer(Buffer.alloc(500), 100)
    expect(out.mediaType).toBe('image/png')
    expect(fake.chains.at(-1)).toEqual([
      'resize:800',
      'png:{"compressionLevel":9,"palette":true,"colors":64}',
    ])
  })

  test('then a 600px JPEG at quality 50', async () => {
    const fake = fakeProcessor({ width: 4000, height: 4000, format: 'png' }, c =>
      c.includes('jpeg:{"quality":50}') ? 10 : 1000,
    )
    useProcessor(fake.fn)
    const out = await compressImageBuffer(Buffer.alloc(500), 100)
    expect(out.mediaType).toBe('image/jpeg')
    expect(fake.chains.at(-1)).toEqual(['resize:600', 'jpeg:{"quality":50}'])
  })

  test('and last a 400px JPEG at quality 20, returned whatever its size', async () => {
    const fake = fakeProcessor({ width: 4000, height: 4000, format: 'webp' }, () => 1000)
    useProcessor(fake.fn)
    const out = await compressImageBuffer(Buffer.alloc(500), 100)
    expect(out).toEqual({
      base64: Buffer.alloc(1000).toString('base64'),
      mediaType: 'image/jpeg',
      originalSize: 500,
    })
    expect(fake.chains.at(-1)).toEqual(['resize:400', 'jpeg:{"quality":20}'])
    // webp skips the palette step
    expect(fake.chains.some(c => c.some(op => op.includes('"colors":64')))).toBe(false)
  })

  test('no processor: a PNG within the limit passes through, labelled from its magic bytes', async () => {
    failProcessor(new ImageProcessorUnavailableError())
    const png = await solid('png')
    expect(await compressImageBuffer(png, png.length, 'image/webp')).toEqual({
      base64: png.toString('base64'),
      mediaType: 'image/png',
      originalSize: png.length,
    })
  })

  test('a processing failure on an input over the limit is refused', async () => {
    failProcessor(new Error('vips: bad'))
    const err = await compressImageBuffer(Buffer.alloc(500), 100).catch(e => e)
    expect(err).toBeInstanceOf(ImageResizeError)
    expect((err as Error).message).toContain('to fit within')
  })
})

describe('compressImageBufferWithTokenLimit', () => {
  // maxBytes = floor(floor(maxTokens / 0.125) * 0.75) = 600 for 100 tokens
  test('an input within the token budget is not compressed', async () => {
    const fake = fakeProcessor({ width: 10, height: 10, format: 'png' }, () => 1)
    useProcessor(fake.fn)
    const out = await compressImageBufferWithTokenLimit(Buffer.alloc(600), 100)
    expect(out.originalSize).toBe(600)
    expect(fake.chains).toHaveLength(1) // metadata only
  })

  test('an input one byte over the budget is compressed', async () => {
    const fake = fakeProcessor({ width: 10, height: 10, format: 'png' }, () => 1)
    useProcessor(fake.fn)
    await compressImageBufferWithTokenLimit(Buffer.alloc(601), 100, 'image/png')
    expect(fake.chains.length).toBeGreaterThan(1)
  })
})

describe('compressImageBlock', () => {
  test('a url image is returned as-is', async () => {
    const block = { type: 'image', source: { type: 'url', url: 'https://x' } } as never
    expect(await compressImageBlock(block)).toBe(block)
  })

  test('a base64 image within the limit is returned as-is', async () => {
    const block = {
      type: 'image' as const,
      source: { type: 'base64' as const, media_type: 'image/png' as const, data: 'AAAA' },
    }
    expect(await compressImageBlock(block, 3)).toBe(block)
  })

  test('a base64 image over the limit is compressed into a new block', async () => {
    const fake = fakeProcessor({ width: 400, height: 200, format: 'webp' }, () => 2)
    useProcessor(fake.fn)
    const out = await compressImageBlock(
      { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'AAAAAAAA' } },
      3,
    )
    expect(out).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/webp', data: Buffer.alloc(2).toString('base64') },
    })
  })
})

// ---------------------------------------------------------------------------
// Magic-byte detection
// ---------------------------------------------------------------------------

describe('detectImageFormatFromBuffer / Base64', () => {
  test.each(['png', 'jpeg', 'gif', 'webp'] as const)('real %s bytes are detected', async fmt => {
    const bytes = await solid(fmt)
    expect(detectImageFormatFromBuffer(bytes)).toBe(`image/${fmt}`)
    expect(detectImageFormatFromBase64(bytes.toString('base64'))).toBe(`image/${fmt}`)
  })

  test('GIF87a is a gif too', () => {
    expect(detectImageFormatFromBuffer(Buffer.from('GIF87a......'))).toBe('image/gif')
  })
})

// ---------------------------------------------------------------------------
// createImageMetadataText
// ---------------------------------------------------------------------------

describe('createImageMetadataText', () => {
  const same = { originalWidth: 100, originalHeight: 50, displayWidth: 100, displayHeight: 50 }

  test('no dimensions and no source: nothing to say', () => {
    expect(createImageMetadataText({})).toBeNull()
  })

  test('no usable dimensions but a source: the source line', () => {
    expect(createImageMetadataText({ originalWidth: 10 }, '/a.png')).toBe('[Image source: /a.png]')
  })

  test('a zero display size is treated as unusable', () => {
    expect(
      createImageMetadataText({ ...same, displayWidth: 0 }, '/a.png'),
    ).toBe('[Image source: /a.png]')
  })

  test('not resized and no source: nothing to say', () => {
    expect(createImageMetadataText(same)).toBeNull()
  })

  test('not resized with a source: the source only', () => {
    expect(createImageMetadataText(same, '/a.png')).toBe('[Image: source: /a.png]')
  })

  test('resized: the original size, the shown size and the scale factor', () => {
    expect(
      createImageMetadataText({ originalWidth: 3000, originalHeight: 1500, displayWidth: 1500, displayHeight: 750 }),
    ).toBe(
      '[Image: original 3000x1500, displayed at 1500x750. Multiply coordinates by 2.00 to map to original image.]',
    )
  })

  test('resized with a source: both, source first', () => {
    expect(
      createImageMetadataText(
        { originalWidth: 300, originalHeight: 100, displayWidth: 200, displayHeight: 67 },
        '/b.png',
      ),
    ).toBe(
      '[Image: source: /b.png, original 300x100, displayed at 200x67. Multiply coordinates by 1.50 to map to original image.]',
    )
  })
})
