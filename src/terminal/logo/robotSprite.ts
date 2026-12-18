// The banner robot as pixel art, for terminals that draw Kitty graphics. The
// text robot (StartupScreen.ts LOGO_LINES) is 7 cells × 3 rows of quadrant
// blocks; this one keeps that footprint, so the banner's text column does not
// move, and draws it on a 28 × 24 grid — 4 × 8 art pixels per cell.
//
// Each frame is a list of rows, one character per art pixel (PALETTE below).
// The terminal plays the frames itself (kitty `a=f` + `a=a`), so Ink never
// repaints for them.

export const ROBOT_COLS = 7
export const ROBOT_ROWS = 3
export const ART_W = 28
export const ART_H = 24

type Rgba = readonly [number, number, number, number]

export const PALETTE: Readonly<Record<string, Rgba>> = {
  '.': [0, 0, 0, 0], // terminal background (eyes and gaps, as in the text robot)
  B: [79, 165, 252, 255], // body — StartupScreen.ts BLUE
  L: [168, 174, 188, 255], // laptop shell
  K: [112, 118, 134, 255], // laptop keyboard deck
  S: [22, 26, 36, 255], // screen
  G: [122, 222, 142, 255], // code
  Y: [240, 198, 96, 255],
  P: [196, 140, 245, 255],
  C: [236, 236, 236, 255], // cursor
}

// The text robot's quadrants, each 2 × 4 art pixels.
const ROBOT: readonly string[] = [
  ...Array<string>(4).fill('..BBBBBBBBBBBBBBBBBBBBBBBB..'),
  ...Array<string>(4).fill('..BBBB..BBBBBBBBBBBB..BBBB..'),
  ...Array<string>(8).fill('..BBBBBBBBBBBBBBBBBBBBBBBB..'),
  ...Array<string>(4).fill('....BB..BB........BB..BB....'),
  ...Array<string>(4).fill('............................'),
]

const DECK = 'KKKKKKKKKKKKKKKKKK'
const LAPTOP_CLOSED = ['LLLLLLLLLLLLLLLLLL', DECK, DECK]
const LAPTOP_HALF = [
  ' LLLLLLLLLLLLLLLL ',
  ' LSSSSSSSSSSSSSSL ',
  ' LLLLLLLLLLLLLLLL ',
  DECK,
  DECK,
]
const LAPTOP_OPEN = [
  ' LLLLLLLLLLLLLLLL ',
  ...Array<string>(6).fill(' LSSSSSSSSSSSSSSL '),
  ' LLLLLLLLLLLLLLLL ',
  DECK,
  DECK,
]
const HAND = ['BB', 'BB']
const EYELID = ['BB', 'BB', 'BB']

// Code typed on the screen: [row, first column, length, color].
const CODE_LINES: readonly (readonly [number, number, number, string])[] = [
  [11, 8, 9, 'G'],
  [13, 10, 9, 'Y'],
  [15, 10, 6, 'P'],
]
const CODE_CHARS = CODE_LINES.reduce((n, [, , len]) => n + len, 0)

/** Draw `patch` over `art` with its top-left at (x, y). A space keeps what is
 *  underneath; any other character replaces it. */
export function stamp(
  art: readonly string[],
  x: number,
  y: number,
  patch: readonly string[],
): string[] {
  const out = [...art]
  patch.forEach((line, dy) => {
    const row = out[y + dy]
    if (row === undefined) return
    const cells = [...row]
    ;[...line].forEach((ch, dx) => {
      if (ch !== ' ' && x + dx >= 0 && x + dx < cells.length) cells[x + dx] = ch
    })
    out[y + dy] = cells.join('')
  })
  return out
}

/** The open laptop with its first `typed` code characters on screen, a
 *  cursor after them, and the hands on the keys (`leftUp` raises the left). */
function typing(typed: number, leftUp: boolean, cursor: boolean): string[] {
  let art = stamp(ROBOT, 5, 9, LAPTOP_OPEN)
  let left = typed
  let cursorAt: [number, number] | undefined
  for (const [row, col, len, color] of CODE_LINES) {
    const shown = Math.max(0, Math.min(len, left))
    if (shown > 0) art = stamp(art, col, row, [color.repeat(shown)])
    if (cursorAt === undefined && shown < len) cursorAt = [col + shown, row]
    left -= shown
  }
  if (cursor && cursorAt) art = stamp(art, cursorAt[0], cursorAt[1], ['C'])
  art = stamp(art, 8, leftUp ? 16 : 17, HAND)
  art = stamp(art, 18, leftUp ? 17 : 16, HAND)
  return art
}

export type RobotFrame = { art: readonly string[]; gapMs: number }

/** One loop of the banner animation: idle with a blink, the laptop comes
 *  out, three lines of code get typed, the laptop goes away. */
export function robotFrames(): RobotFrame[] {
  const idle = [...ROBOT]
  const blink = stamp(stamp(ROBOT, 6, 4, EYELID), 20, 4, EYELID)
  const closed = stamp(stamp(stamp(ROBOT, 5, 16, LAPTOP_CLOSED), 3, 16, HAND), 23, 16, HAND)
  const half = stamp(ROBOT, 5, 14, LAPTOP_HALF)
  const stages = [0, 4, 9, 13, 18, 21, CODE_CHARS]
  return [
    { art: idle, gapMs: 1800 },
    { art: blink, gapMs: 140 },
    { art: idle, gapMs: 900 },
    { art: closed, gapMs: 280 },
    { art: half, gapMs: 140 },
    ...stages.map((typed, i) => ({
      art: typing(typed, i % 2 === 1, true),
      gapMs: i === stages.length - 1 ? 260 : 160,
    })),
    { art: typing(CODE_CHARS, false, false), gapMs: 300 },
    { art: typing(CODE_CHARS, false, true), gapMs: 300 },
    { art: typing(CODE_CHARS, false, false), gapMs: 300 },
    { art: half, gapMs: 140 },
    { art: closed, gapMs: 240 },
    { art: idle, gapMs: 1000 },
  ]
}

/** Scale `art` to the robot's cell box at `cellW × cellH` pixels per cell,
 *  nearest neighbor so the pixel art stays sharp, as raw RGBA. */
export function rasterizeRobot(
  art: readonly string[],
  cellW: number,
  cellH: number,
): { data: Buffer; width: number; height: number } {
  const width = ROBOT_COLS * cellW
  const height = ROBOT_ROWS * cellH
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    const row = art[Math.floor((y * ART_H) / height)] ?? ''
    for (let x = 0; x < width; x++) {
      const rgba = PALETTE[row[Math.floor((x * ART_W) / width)] ?? '.']
      if (rgba && rgba[3] > 0) data.set(rgba, (y * width + x) * 4)
    }
  }
  return { data, width, height }
}
