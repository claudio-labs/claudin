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
 * Decode `fileBuf`, pick its cell footprint and re-encode it as a PNG sized
 * to that footprint at `cell` pixels per cell — the terminal's real cell
 * size makes it sharp on a HiDPI screen — ready for `transmitKittyImage`.
 */
export async function prepareKittyImage(
  fileBuf: Buffer,
  maxRows: number,
  maxCols: number,
  cell: CellPixelSize = DEFAULT_CELL,
): Promise<{ pngBuf: Buffer; rows: number; cols: number }> {
  const sharp = await getImageProcessor()
  const metadata = await sharp(fileBuf).metadata()
  const pixelW = metadata.width ?? 1
  const pixelH = metadata.height ?? 1
  const { rows, cols } = computeCellBox(pixelW, pixelH, maxRows, maxCols, cell)

  const targetPxW = cols * cell.width
  const targetPxH = rows * cell.height
  const pngBuf = await sharp(fileBuf)
    .resize(targetPxW, targetPxH, { fit: 'inside' })
    .png()
    .toBuffer()
  return { pngBuf, rows, cols }
}
