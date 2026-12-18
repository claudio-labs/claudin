import { beforeEach, describe, expect, test } from 'bun:test'
import realSharp from 'sharp'
import {
  placeholderLines,
  transmitKittyAnimation,
} from 'src/terminal/image/kittyImageProtocol.js'
import type { KittyFrame } from 'src/terminal/image/kittyInlineImage.js'
import type { CellPixelSize, InlineImageProtocol } from 'src/terminal/ink/terminal.js'
import {
  type BannerRobotDeps,
  encodeRobotFrames,
  resetBannerRobotForTests,
  ROBOT_IMAGE_ID,
  type RobotMood,
  setBannerRobotMood,
  transmitBannerRobot,
} from 'src/terminal/logo/bannerRobot.js'
import { PALETTE, robotFrames, robotSleepFrames } from 'src/terminal/logo/robotSprite.js'

const FRAMES: KittyFrame[] = [
  { png: Buffer.from([1]), gapMs: 1800 },
  { png: Buffer.from([2]), gapMs: 140 },
]
const SLEEP: KittyFrame[] = [{ png: Buffer.from([9]), gapMs: 900 }]

function deps(over: Partial<BannerRobotDeps> = {}) {
  const written: string[] = []
  const encodedAt: CellPixelSize[] = []
  const moods: RobotMood[] = []
  const d: BannerRobotDeps = {
    whenProbed: () => Promise.resolve(),
    protocol: () => 'kitty',
    cellPx: () => ({ width: 10, height: 21 }),
    encode: async (cell, mood) => {
      encodedAt.push(cell)
      moods.push(mood)
      return mood === 'awake' ? FRAMES : SLEEP
    },
    write: data => written.push(data),
    imageId: 0x812345,
    ...over,
  }
  return { d, written, encodedAt, moods }
}

beforeEach(() => resetBannerRobotForTests())

describe('transmitBannerRobot', () => {
  test("on a placeholder terminal it sends the animation and returns the robot's 3 rows", async () => {
    const { d, written, encodedAt } = deps()
    const rows = await transmitBannerRobot(d)
    expect(written).toEqual([transmitKittyAnimation(FRAMES, 0x812345, 3, 7)])
    expect(rows).toEqual(placeholderLines(0x812345, 3, 7))
    expect(encodedAt).toEqual([{ width: 10, height: 21 }])
  })

  test('it never deletes the image, so the robot keeps playing in the scrollback', async () => {
    const { d, written } = deps()
    await transmitBannerRobot(d)
    expect(written.join('')).not.toContain('a=d')
  })

  test('a terminal that never said its cell size gets 10 × 20 px cells', async () => {
    const { d, encodedAt } = deps({ cellPx: () => undefined })
    await transmitBannerRobot(d)
    expect(encodedAt).toEqual([{ width: 10, height: 20 }])
  })

  test('elsewhere it sends nothing and the text robot stays', async () => {
    const { d, written, encodedAt } = deps({ protocol: () => null })
    expect(await transmitBannerRobot(d)).toBeNull()
    expect(written).toEqual([])
    expect(encodedAt).toEqual([])
  })

  test('it decides only once the startup probe has answered', async () => {
    let answer: () => void = () => {}
    let protocol: InlineImageProtocol = null
    const { d, written } = deps({
      whenProbed: () => new Promise<void>(resolve => (answer = resolve)),
      protocol: () => protocol,
    })
    const rows = transmitBannerRobot(d)
    protocol = 'kitty'
    answer()
    expect(await rows).not.toBeNull()
    expect(written).toHaveLength(1)
  })

  test('a banner gone before the probe answered sends nothing', async () => {
    const { d, written } = deps({ isCancelled: () => true })
    expect(await transmitBannerRobot(d)).toBeNull()
    expect(written).toEqual([])
    await setBannerRobotMood('asleep')
    expect(written).toEqual([])
  })
})

describe('setBannerRobotMood', () => {
  test('with no robot on screen it does nothing, and the next robot starts awake', async () => {
    await expect(setBannerRobotMood('asleep')).resolves.toBeUndefined()
    const { d, moods } = deps()
    await transmitBannerRobot(d)
    expect(moods).toEqual(['awake'])
  })

  test('asleep re-sends the robot under the same id with the sleep loop, at the same cell', async () => {
    const { d, written, encodedAt, moods } = deps()
    await transmitBannerRobot(d)
    await setBannerRobotMood('asleep')
    expect(written).toEqual([
      transmitKittyAnimation(FRAMES, 0x812345, 3, 7),
      transmitKittyAnimation(SLEEP, 0x812345, 3, 7),
    ])
    expect(moods).toEqual(['awake', 'asleep'])
    expect(encodedAt).toEqual([{ width: 10, height: 21 }, { width: 10, height: 21 }])
  })

  test('the same mood twice sends once, and waking sends the awake loop back', async () => {
    const { d, written } = deps()
    await transmitBannerRobot(d)
    await setBannerRobotMood('awake')
    await setBannerRobotMood('asleep')
    await setBannerRobotMood('asleep')
    await setBannerRobotMood('awake')
    expect(written).toEqual([
      transmitKittyAnimation(FRAMES, 0x812345, 3, 7),
      transmitKittyAnimation(SLEEP, 0x812345, 3, 7),
      transmitKittyAnimation(FRAMES, 0x812345, 3, 7),
    ])
  })
})

describe('encodeRobotFrames', () => {
  test('one PNG per frame at the 7 × 3 cell box, with the sprite gaps', async () => {
    const frames = await encodeRobotFrames({ width: 10, height: 21 })
    expect(frames.map(f => f.gapMs)).toEqual(robotFrames().map(f => f.gapMs))
    const { data, info } = await realSharp(frames[0]!.png).raw().toBuffer({ resolveWithObject: true })
    expect([info.width, info.height, info.channels]).toEqual([70, 63, 4])
    // Art pixel (2, 0) is the body, (0, 0) the terminal background.
    const px = (x: number, y: number) => [...data.subarray((y * 70 + x) * 4, (y * 70 + x) * 4 + 4)]
    expect(px(6, 0)).toEqual([...PALETTE.B!])
    expect(px(0, 0)).toEqual([0, 0, 0, 0])
  })

  test('asleep encodes the sleep loop', async () => {
    const frames = await encodeRobotFrames({ width: 10, height: 21 }, 'asleep')
    expect(frames.map(f => f.gapMs)).toEqual(robotSleepFrames().map(f => f.gapMs))
  })
})

describe('ROBOT_IMAGE_ID', () => {
  test('sits in the upper half of the 24-bit range, away from InlineImage ids', () => {
    expect(ROBOT_IMAGE_ID).toBeGreaterThanOrEqual(0x80_00_00)
    expect(ROBOT_IMAGE_ID).toBeLessThanOrEqual(0xff_ff_ff)
  })
})
