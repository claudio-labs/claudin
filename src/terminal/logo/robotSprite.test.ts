import { describe, expect, test } from 'bun:test'
import {
  ART_H,
  ART_W,
  PALETTE,
  ROBOT_COLS,
  ROBOT_ROWS,
  rasterizeRobot,
  robotFrames,
  robotSleepFrames,
  stamp,
} from 'src/terminal/logo/robotSprite.js'

const at = (art: readonly string[], x: number, y: number) => art[y]![x]!
const count = (art: readonly string[], ch: string) =>
  art.join('').split('').filter(c => c === ch).length

describe('robotFrames', () => {
  const frames = robotFrames()

  test('every frame is a 28 × 24 grid of palette characters with a positive gap', () => {
    expect(frames.length).toBeGreaterThan(1)
    for (const { art, gapMs } of frames) {
      expect(art).toHaveLength(ART_H)
      for (const row of art) {
        expect(row).toHaveLength(ART_W)
        for (const ch of row) expect(PALETTE[ch]).toBeDefined()
      }
      expect(gapMs).toBeGreaterThan(0)
    }
  })

  test('the first frame is the text robot, each quadrant 2 × 4 art pixels', () => {
    // StartupScreen.ts LOGO_LINES as quadrants: rows are top/bottom halves of
    // '▐▛███▜▌', '▐█████▌', ' ▘▘ ▝▝ '.
    const quadrants = [
      '01111111111110',
      '01101111110110',
      '01111111111110',
      '01111111111110',
      '00101000010100',
      '00000000000000',
    ]
    const art = frames[0]!.art
    for (let y = 0; y < ART_H; y++) {
      for (let x = 0; x < ART_W; x++) {
        const filled = quadrants[Math.floor(y / 4)]![Math.floor(x / 2)] === '1'
        expect(at(art, x, y)).toBe(filled ? 'B' : '.')
      }
    }
  })

  test('the blink closes both eyes down to a one-pixel slit', () => {
    const blink = frames[1]!.art
    for (const x of [6, 7, 20, 21]) {
      for (const y of [4, 5, 6]) expect(at(blink, x, y)).toBe('B')
      expect(at(blink, x, 7)).toBe('.')
    }
  })

  test('the code on the laptop screen only grows while typing, then all of it shows', () => {
    const typed = frames.map(f => ['G', 'Y', 'P'].reduce((n, c) => n + count(f.art, c), 0))
    const start = typed.findIndex(n => n > 0)
    const end = typed.lastIndexOf(Math.max(...typed))
    expect(start).toBeGreaterThan(0)
    for (let i = start; i < end; i++) {
      expect(typed[i + 1]!).toBeGreaterThanOrEqual(typed[i]!)
    }
    expect(Math.max(...typed)).toBe(9 + 9 + 6)
  })

  test('the hands alternate while typing', () => {
    const typingFrames = frames.filter(f => count(f.art, 'S') > 0 && count(f.art, 'C') > 0)
    const leftUp = typingFrames.map(f => at(f.art, 8, 16) === 'B')
    expect(leftUp).toContain(true)
    expect(leftUp).toContain(false)
  })

  test('the loop ends without the laptop, so it restarts on the idle robot', () => {
    expect(frames.at(-1)!.art).toEqual(frames[0]!.art)
  })

  test('after the laptop it has a coffee: the mug steams, then goes up for a sip', () => {
    const laptopGone = frames.findLastIndex(f => count(f.art, 'K') > 0) + 1
    const coffee = frames.slice(laptopGone).filter(f => count(f.art, 'O') > 0)
    expect(coffee.length).toBeGreaterThan(3)
    expect(coffee.some(f => count(f.art, 'V') > 0)).toBe(true)
    const mugTop = (art: readonly string[]) => art.findIndex(row => row.includes('O'))
    const sip = coffee.find(f => count(f.art, 'V') === 0)!
    expect(mugTop(sip.art)).toBeLessThan(Math.min(...coffee.filter(f => f !== sip).map(f => mugTop(f.art))))
    // Its eyes are half shut while it sips.
    expect(at(sip.art, 6, 4)).toBe('B')
    expect(at(sip.art, 6, 7)).toBe('.')
  })
})

describe('robotSleepFrames', () => {
  const frames = robotSleepFrames()

  test('every frame is a 28 × 24 grid of palette characters, slow', () => {
    for (const { art, gapMs } of frames) {
      expect(art).toHaveLength(ART_H)
      for (const row of art) {
        expect(row).toHaveLength(ART_W)
        for (const ch of row) expect(PALETTE[ch]).toBeDefined()
      }
      expect(gapMs).toBeGreaterThanOrEqual(900)
    }
  })

  test('it slumps two pixels with its eyes shut', () => {
    for (const { art } of frames) {
      expect(art[0]!.includes('B')).toBe(false)
      expect(art[1]!.includes('B')).toBe(false)
      // The eyes, two rows lower than awake, are a one-pixel slit.
      for (const y of [6, 7, 8]) expect(at(art, 6, y)).toBe('B')
      expect(at(art, 6, 9)).toBe('.')
    }
  })

  test('its z drifts up, then the loop rests without one', () => {
    const topZ = (art: readonly string[]) => art.findIndex(row => row.includes('Z'))
    const rising = frames.slice(0, 4).map(f => topZ(f.art))
    for (let i = 1; i < rising.length; i++) expect(rising[i]!).toBeLessThan(rising[i - 1]!)
    expect(count(frames.at(-1)!.art, 'Z')).toBe(0)
  })
})

describe('stamp', () => {
  test('a space keeps what is underneath and the edges clip', () => {
    expect(stamp(['....', '....'], 2, 1, ['X X', 'YY'])).toEqual(['....', '..X.'])
    expect(stamp(['....'], -1, 0, ['ZZ'])).toEqual(['Z...'])
  })
})

describe('rasterizeRobot', () => {
  test('fills the 7 × 3 cell box at the given cell size, nearest neighbor', () => {
    const art = robotFrames()[0]!.art
    const { data, width, height } = rasterizeRobot(art, 10, 21)
    expect(width).toBe(ROBOT_COLS * 10)
    expect(height).toBe(ROBOT_ROWS * 21)
    expect(data).toHaveLength(width * height * 4)
    const px = (x: number, y: number) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)]
    // Art pixel (0,0) is background, (2,0) is body, the eye at (6,4) is background.
    expect(px(0, 0)).toEqual([0, 0, 0, 0])
    expect(px(Math.ceil((2 * width) / ART_W), 0)).toEqual([...PALETTE.B!])
    expect(px(Math.ceil((6 * width) / ART_W), Math.ceil((4 * height) / ART_H))).toEqual([0, 0, 0, 0])
  })

  test('an unknown character draws nothing', () => {
    const art = Array<string>(ART_H).fill('?'.repeat(ART_W))
    const { data } = rasterizeRobot(art, 2, 2)
    expect(data.every(b => b === 0)).toBe(true)
  })
})
