import { afterEach, beforeAll, describe, expect, test } from 'bun:test'
import realSharp from 'sharp'
import { getImageCreator, getImageProcessor } from 'src/terminal/image/imageProcessor.js'
import {
  CELL_H,
  CELL_W,
  computeCellBox,
  prepareKittyImage,
} from 'src/terminal/image/kittyInlineImage.js'

// computeCellBox reads the viewport from process.stdout.getWindowSize, which
// is absent when stdout is not a TTY (the [80, 24] default) — pin both.
const originalDescriptor = Object.getOwnPropertyDescriptor(
  process.stdout,
  'getWindowSize',
)

function setWindowSize(size: [number, number] | undefined): void {
  Object.defineProperty(process.stdout, 'getWindowSize', {
    configurable: true,
    writable: true,
    value: size === undefined ? undefined : () => size,
  })
}

afterEach(() => {
  if (originalDescriptor) {
    Object.defineProperty(process.stdout, 'getWindowSize', originalDescriptor)
  } else {
    delete (process.stdout as { getWindowSize?: unknown }).getWindowSize
  }
})

describe('computeCellBox', () => {
  test('assumes 10×20 px cells', () => {
    expect(CELL_W).toBe(10)
    expect(CELL_H).toBe(20)
  })

  test('a wide image fits by width: cols hit the bound, rows follow the aspect', () => {
    setWindowSize([200, 60])
    // 200×100 px, aspect 2 → 80 cols, 80/2 × 0.5 = 20 rows, clamped to 10.
    // Then rows=10 → cols = round(10 × 2 × 2) = 40.
    expect(computeCellBox(200, 100, 10, 80)).toEqual({ rows: 10, cols: 40 })
  })

  test('a very wide image keeps the full width and few rows', () => {
    setWindowSize([200, 60])
    // aspect 8 → 80 cols, round(80/8 × 0.5) = 5 rows, within the bound.
    expect(computeCellBox(800, 100, 10, 80)).toEqual({ rows: 5, cols: 80 })
  })

  test('a tall image fits by height', () => {
    setWindowSize([200, 60])
    // aspect 0.5 → 80 cols would need 80 rows; rows=10 → cols = round(10×0.5×2)=10.
    expect(computeCellBox(100, 200, 10, 80)).toEqual({ rows: 10, cols: 10 })
  })

  test('the viewport bounds the box: 2 columns and 4 rows reserved for chrome', () => {
    setWindowSize([42, 10])
    // boundCols = min(80, 40) = 40, boundRows = min(10, 6) = 6.
    // aspect 4 → 40 cols, round(40/4 × 0.5) = 5 rows.
    expect(computeCellBox(400, 100, 10, 80)).toEqual({ rows: 5, cols: 40 })
    // A square image on the same viewport: 40 cols needs 20 rows → rows 6,
    // cols = round(6 × 1 × 2) = 12.
    expect(computeCellBox(100, 100, 10, 80)).toEqual({ rows: 6, cols: 12 })
  })

  test('without getWindowSize it falls back to an 80×24 viewport', () => {
    setWindowSize(undefined)
    // boundCols = min(200, 78) = 78; aspect 10 → round(78/10 × 0.5) = 4 rows.
    expect(computeCellBox(1000, 100, 50, 200)).toEqual({ rows: 4, cols: 78 })
  })

  test('the box never exceeds the placeholder diacritic table (297 cells)', () => {
    setWindowSize([1000, 1000])
    expect(computeCellBox(1000, 100, 1000, 1000).cols).toBe(297)
  })

  test('a tiny viewport still yields at least a 1×1 box', () => {
    setWindowSize([1, 1])
    expect(computeCellBox(100, 100, 10, 80)).toEqual({ rows: 1, cols: 1 })
    setWindowSize([0, 0])
    expect(computeCellBox(10_000, 1, 10, 80)).toEqual({ rows: 1, cols: 1 })
  })
})

describe('prepareKittyImage', () => {
  let sharp: Awaited<ReturnType<typeof getImageProcessor>>
  let png200x100: Buffer

  beforeAll(async () => {
    sharp = await getImageProcessor()
    png200x100 = await (await getImageCreator())({
      create: {
        width: 200,
        height: 100,
        channels: 4,
        background: { r: 255, g: 0, b: 0 },
      },
    })
      .png()
      .toBuffer()
  })

  test('returns the cell box and a PNG resized to cols×10 by rows×20 px', async () => {
    setWindowSize([200, 60])
    const { frames: [{ png: pngBuf }], rows, cols } = await prepareKittyImage(png200x100, 10, 80)
    expect({ rows, cols }).toEqual({ rows: 10, cols: 40 })
    const meta = await sharp(pngBuf).metadata()
    expect(meta.format).toBe('png')
    // 400×200 target box, fit inside, aspect 2 kept.
    expect(meta.width).toBe(400)
    expect(meta.height).toBe(200)
  })

  test('the resize keeps the aspect when the box is wider than the image', async () => {
    setWindowSize([200, 60])
    // 200×100 with maxRows 2 → rows 2, cols round(2×2×2)=8 → 80×40 px box.
    const { frames: [{ png: pngBuf }], rows, cols } = await prepareKittyImage(png200x100, 2, 80)
    expect({ rows, cols }).toEqual({ rows: 2, cols: 8 })
    const meta = await sharp(pngBuf).metadata()
    expect(meta.width).toBe(80)
    expect(meta.height).toBe(40)
  })

  test("Ghostty's 10×21 cell: the box follows that aspect and the PNG is drawn at it", async () => {
    setWindowSize([186, 47])
    // aspect 2, cell aspect 10/21 → 80 cols needs round(40 × 10/21) = 19
    // rows, over 10 → rows 10, cols round(10 / (10/21) × 2) = 42.
    const { frames: [{ png: pngBuf }], rows, cols } = await prepareKittyImage(png200x100, 10, 80, { width: 10, height: 21 })
    expect({ rows, cols }).toEqual({ rows: 10, cols: 42 })
    const meta = await sharp(pngBuf).metadata()
    // 420×210 box, fit inside at aspect 2.
    expect(meta.width).toBe(420)
    expect(meta.height).toBe(210)
  })

  test('a HiDPI cell keeps the box and doubles the pixels, so the image is sharp', async () => {
    setWindowSize([186, 47])
    const big = await (await getImageCreator())({
      create: { width: 1600, height: 800, channels: 3, background: { r: 0, g: 0, b: 255 } },
    })
      .png()
      .toBuffer()
    const at1x = await prepareKittyImage(big, 10, 80, { width: 10, height: 20 })
    const at2x = await prepareKittyImage(big, 10, 80, { width: 20, height: 40 })
    expect({ rows: at2x.rows, cols: at2x.cols }).toEqual({ rows: at1x.rows, cols: at1x.cols })
    expect((await sharp(at2x.frames[0]!.png).metadata()).width).toBe(
      2 * (await sharp(at1x.frames[0]!.png).metadata()).width,
    )
  })

  describe('an animated GIF', () => {
    // A 20×10 GIF of solid frames, each its own color and delay.
    async function gif(colors: Array<[number, number, number]>, delays: number[]): Promise<Buffer> {
      const w = 20
      const h = 10
      const strip = Buffer.alloc(w * h * 4 * colors.length)
      colors.forEach(([r, g, b], i) => {
        for (let p = 0; p < w * h; p++) strip.set([r, g, b, 255], (i * w * h + p) * 4)
      })
      return realSharp(strip, { raw: { width: w, height: h * colors.length, channels: 4, pageHeight: h } })
        .gif({ delay: delays, loop: 0 })
        .toBuffer()
    }
    const RGB: Array<[number, number, number]> = [
      [255, 0, 0],
      [0, 255, 0],
      [0, 0, 255],
    ]
    const centerColor = async (png: Buffer) => {
      const { data, info } = await realSharp(png).raw().toBuffer({ resolveWithObject: true })
      const i = (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) * info.channels
      return [...data.subarray(i, i + 3)]
    }

    test('plays every frame, each with its delay, at the cell box', async () => {
      setWindowSize([186, 47])
      const { frames, rows, cols } = await prepareKittyImage(await gif(RGB, [50, 200, 0]), 10, 80, undefined, true)
      expect(frames.map(f => f.gapMs)).toEqual([50, 200, 100])
      expect(await Promise.all(frames.map(f => centerColor(f.png)))).toEqual(RGB)
      for (const f of frames) {
        const meta = await sharp(f.png).metadata()
        expect([meta.width, meta.height]).toEqual([cols * CELL_W, rows * CELL_H])
      }
    })

    test('without animate it is its first frame', async () => {
      setWindowSize([186, 47])
      const { frames } = await prepareKittyImage(await gif(RGB, [50, 200, 0]), 10, 80, undefined, false)
      expect(frames).toHaveLength(1)
      expect(await centerColor(frames[0]!.png)).toEqual(RGB[0]!)
    })

    test('past the frame limit or the byte limit it is its first frame', async () => {
      setWindowSize([186, 47])
      const animated = await gif(RGB, [50, 50, 50])
      expect((await prepareKittyImage(animated, 10, 80, undefined, true, { frames: 2, bytes: 1e9 })).frames).toHaveLength(1)
      expect((await prepareKittyImage(animated, 10, 80, undefined, true, { frames: 60, bytes: 100 })).frames).toHaveLength(1)
      expect((await prepareKittyImage(animated, 10, 80, undefined, true, { frames: 3, bytes: 1e9 })).frames).toHaveLength(3)
    })

    test('a still image is one frame with the default gap', async () => {
      setWindowSize([186, 47])
      const { frames } = await prepareKittyImage(png200x100, 10, 80, undefined, true)
      expect(frames).toHaveLength(1)
      expect(frames[0]!.gapMs).toBe(100)
    })
  })

  test('a buffer sharp cannot decode rejects', async () => {
    await expect(
      prepareKittyImage(Buffer.from('not an image'), 10, 80),
    ).rejects.toThrow()
  })
})
