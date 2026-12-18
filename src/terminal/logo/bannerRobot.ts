import { getImageProcessor } from 'src/terminal/image/imageProcessor.js'
import {
  placeholderLines,
  transmitKittyAnimation,
} from 'src/terminal/image/kittyImageProtocol.js'
import type { KittyFrame } from 'src/terminal/image/kittyInlineImage.js'
import type { CellPixelSize, InlineImageProtocol } from 'src/terminal/ink/terminal.js'
import {
  rasterizeRobot,
  ROBOT_COLS,
  ROBOT_ROWS,
  robotFrames,
} from 'src/terminal/logo/robotSprite.js'

// The banner robot, drawn by the terminal: on a terminal that speaks Kitty
// graphics its frames go out once with the placement and the terminal loops
// them, so the banner never repaints for them. The image is never deleted —
// once the banner scrolls into the scrollback the robot keeps playing there.

const DEFAULT_CELL: CellPixelSize = { width: 10, height: 20 }

// Its own id, in the upper half of the 24-bit range: InlineImage's ids count
// up from 1, and another session's robot in this window's scrollback was
// drawn under a different random id, so a new transmit replaces neither.
const ROBOT_IMAGE_ID = 0x80_00_00 + Math.floor(Math.random() * 0x7f_ff_ff)

/** Each frame of the robot as a PNG at `cell` pixels per cell. */
export async function encodeRobotFrames(cell: CellPixelSize): Promise<KittyFrame[]> {
  const sharp = await getImageProcessor()
  return Promise.all(
    robotFrames().map(async frame => {
      const { data, width, height } = rasterizeRobot(frame.art, cell.width, cell.height)
      const png = await sharp(data, { raw: { width, height, channels: 4 } })
        .png()
        .toBuffer()
      return { png, gapMs: frame.gapMs }
    }),
  )
}

export type BannerRobotDeps = {
  whenProbed: () => Promise<void>
  protocol: () => InlineImageProtocol
  cellPx: () => CellPixelSize | undefined
  encode: (cell: CellPixelSize) => Promise<KittyFrame[]>
  write: (data: string) => void
  imageId: number
}

/**
 * Wait for the startup probe; on a terminal that draws placeholders, send the
 * robot's animation and resolve to the 3 rows of placeholders that show it.
 * Elsewhere resolve to null, and the banner keeps its text robot.
 */
export async function transmitBannerRobot(deps: BannerRobotDeps): Promise<string[] | null> {
  await deps.whenProbed()
  if (deps.protocol() !== 'kitty') return null
  const frames = await deps.encode(deps.cellPx() ?? DEFAULT_CELL)
  deps.write(transmitKittyAnimation(frames, deps.imageId, ROBOT_ROWS, ROBOT_COLS))
  return placeholderLines(deps.imageId, ROBOT_ROWS, ROBOT_COLS)
}

export { ROBOT_IMAGE_ID }
