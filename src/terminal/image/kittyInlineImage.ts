import { getImageProcessor } from 'src/terminal/image/imageProcessor.js'
import { MAX_CELLS as MAX_PLACEHOLDER_CELLS } from 'src/terminal/image/kittyImageProtocol.js'
import type { CellPixelSize } from 'src/terminal/ink/terminal.js'

// The sharp half of InlineImage. It sits outside the component because the
// component is behind `feature('INLINE_IMAGES')`, which reads false under
// `bun test`, so nothing inside it can run in a test.

// The cell size in pixels to assume when the terminal never said (the
// startup probe asks with CSI 16 t / 14 t). Real cell size varies by font
// and DPI; a wrong assumption shifts the aspect ratio and the sharpness but
// never breaks layout (we still clamp to maxRows/maxCols).
export const CELL_W = 10
export const CELL_H = 20
const DEFAULT_CELL: CellPixelSize = { width: CELL_W, height: CELL_H }

// An animated image (a GIF) plays through Kitty frames up to these limits;
// past them it shows its first frame, as it did before. Each frame is a PNG
// at the box's size, so the bytes are what goes through the pty.
export const MAX_ANIMATION_FRAMES = 60
export const MAX_ANIMATION_BYTES = 6 * 1024 * 1024
// Browsers play a GIF delay under 20 ms (0 and 10 included) at 100 ms.
const MIN_FRAME_GAP_MS = 20
const DEFAULT_FRAME_GAP_MS = 100

export type KittyFrame = { png: Buffer; gapMs: number }

/**
 * Compute the (rows, cols) footprint for an image with given pixel dims,
 * clamped to (maxRows × maxCols) and respecting the terminal viewport
 * minus a safety margin for surrounding chrome.
 */
export function computeCellBox(
  pixelW: number,
  pixelH: number,
  maxRows: number,
  maxCols: number,
  cell: CellPixelSize = DEFAULT_CELL,
): { rows: number; cols: number } {
  const term = process.stdout.getWindowSize?.() ?? [80, 24]
  const termCols = Math.max(1, term[0])
  const termRows = Math.max(1, term[1])

  // Reserve 2 cells in each axis for the surrounding Box border.
  const boundCols = Math.max(
    1,
    Math.min(maxCols, termCols - 2, MAX_PLACEHOLDER_CELLS),
  )
  const boundRows = Math.max(
    1,
    Math.min(maxRows, termRows - 4, MAX_PLACEHOLDER_CELLS),
  )

  const aspect = pixelW / pixelH // > 1 = wide, < 1 = tall
  const cellAspect = cell.width / cell.height

  // Try fitting by width first.
  let cols = boundCols
  let rows = Math.round((cols / aspect) * cellAspect)
  if (rows > boundRows) {
    rows = boundRows
    cols = Math.round(rows / cellAspect * aspect)
  }
  return {
    rows: Math.max(1, Math.min(rows, boundRows)),
    cols: Math.max(1, Math.min(cols, boundCols)),
  }
}

/**
 * Decode `fileBuf`, pick its cell footprint and re-encode it as PNG frames
 * sized to that footprint at `cell` pixels per cell — the terminal's real
 * cell size makes it sharp on a HiDPI screen — ready for
 * `transmitKittyAnimation`. A still image is one frame; an animated one is
 * every frame with its delay when `animate` is on and it fits the limits
 * above, else its first frame.
 */
export async function prepareKittyImage(
  fileBuf: Buffer,
  maxRows: number,
  maxCols: number,
  cell: CellPixelSize = DEFAULT_CELL,
  animate = false,
  limits = { frames: MAX_ANIMATION_FRAMES, bytes: MAX_ANIMATION_BYTES },
): Promise<{ frames: KittyFrame[]; rows: number; cols: number }> {
  const sharp = await getImageProcessor()
  const metadata = await sharp(fileBuf).metadata()
  const pixelW = metadata.width ?? 1
  const pixelH = metadata.height ?? 1
  const { rows, cols } = computeCellBox(pixelW, pixelH, maxRows, maxCols, cell)

  const targetPxW = cols * cell.width
  const targetPxH = rows * cell.height
  const frame = (page: number) =>
    sharp(fileBuf, { page })
      .resize(targetPxW, targetPxH, { fit: 'inside' })
      .png()
      .toBuffer()

  const pages = metadata.pages ?? 1
  const first: KittyFrame = { png: await frame(0), gapMs: frameGap(metadata.delay?.[0]) }
  if (!animate || pages < 2 || pages > limits.frames) {
    return { frames: [first], rows, cols }
  }
  const frames = [first]
  let bytes = first.png.length
  for (let page = 1; page < pages; page++) {
    const png = await frame(page)
    bytes += png.length
    if (bytes > limits.bytes) return { frames: [first], rows, cols }
    frames.push({ png, gapMs: frameGap(metadata.delay?.[page]) })
  }
  return { frames, rows, cols }
}

function frameGap(delayMs: number | undefined): number {
  return delayMs !== undefined && delayMs >= MIN_FRAME_GAP_MS
    ? delayMs
    : DEFAULT_FRAME_GAP_MS
}
