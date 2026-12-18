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
  robotSleepFrames,
} from 'src/terminal/logo/robotSprite.js'

// The banner robot, drawn by the terminal: on a terminal that speaks Kitty
// graphics its frames go out once with the placement and the terminal loops
// them, so the banner never repaints for them. The image is never deleted —
// once the banner scrolls into the scrollback the robot keeps playing there.
// It has two loops: awake (the banner's), and asleep, for when nobody has
// used the terminal for a while. Sending the other loop under the same id
// swaps it wherever the robot's placeholders are, scrollback included.

const DEFAULT_CELL: CellPixelSize = { width: 10, height: 20 }

// Its own id, in the upper half of the 24-bit range: InlineImage's ids count
// up from 1, and another session's robot in this window's scrollback was
// drawn under a different random id, so a new transmit replaces neither.
const ROBOT_IMAGE_ID = 0x80_00_00 + Math.floor(Math.random() * 0x7f_ff_ff)

export type RobotMood = 'awake' | 'asleep'

/** Each frame of the robot's `mood` loop as a PNG at `cell` pixels per cell. */
export async function encodeRobotFrames(
  cell: CellPixelSize,
  mood: RobotMood = 'awake',
): Promise<KittyFrame[]> {
  const sharp = await getImageProcessor()
  const frames = mood === 'awake' ? robotFrames() : robotSleepFrames()
  return Promise.all(
    frames.map(async frame => {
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
  encode: (cell: CellPixelSize, mood: RobotMood) => Promise<KittyFrame[]>
  write: (data: string) => void
  imageId: number
  /** True once the banner that asked is gone: the first send is dropped. */
  isCancelled?: () => boolean
}

// The robot on screen, if any: what it was sent with and its current loop.
// It outlives the banner, which unmounts once it scrolls away.
let shown: (Pick<BannerRobotDeps, 'encode' | 'write' | 'imageId'> & {
  cell: CellPixelSize
  mood: RobotMood
}) | null = null

/**
 * Wait for the startup probe; on a terminal that draws placeholders, send the
 * robot's awake loop and resolve to the 3 rows of placeholders that show it.
 * Elsewhere, or once cancelled, resolve to null, and the banner keeps its
 * text robot.
 */
export async function transmitBannerRobot(deps: BannerRobotDeps): Promise<string[] | null> {
  await deps.whenProbed()
  if (deps.protocol() !== 'kitty') return null
  const cell = deps.cellPx() ?? DEFAULT_CELL
  const frames = await deps.encode(cell, 'awake')
  if (deps.isCancelled?.()) return null
  deps.write(transmitKittyAnimation(frames, deps.imageId, ROBOT_ROWS, ROBOT_COLS))
  shown = { encode: deps.encode, write: deps.write, imageId: deps.imageId, cell, mood: 'awake' }
  return placeholderLines(deps.imageId, ROBOT_ROWS, ROBOT_COLS)
}

/** Switch the robot on screen to `mood`'s loop. Nothing happens when no
 *  robot was sent or it is already in that mood. */
export async function setBannerRobotMood(mood: RobotMood): Promise<void> {
  const robot = shown
  if (!robot || robot.mood === mood) return
  robot.mood = mood
  const frames = await robot.encode(robot.cell, mood)
  robot.write(transmitKittyAnimation(frames, robot.imageId, ROBOT_ROWS, ROBOT_COLS))
}

/** Forget the robot on screen, for tests. */
export function resetBannerRobotForTests(): void {
  shown = null
}

export { ROBOT_IMAGE_ID }
