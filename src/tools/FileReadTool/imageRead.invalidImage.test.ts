// I1 (opencode round 2026-12-12): a Read of a `.png` whose bytes are not an
// image the API can decode must not put an image block in the transcript —
// one such block makes every later request 400 ("Could not process image").
//
// RED tests assert the correct behavior and fail on main for the reason in
// their name; CONTROL tests pass on main and must keep passing. The outcome
// is read off the API tool_result the Read result maps to: refusing the file
// (the call rejects) or answering without an image are both correct; an
// image block, if any, must be a valid png/jpeg/gif/webp matching its label.
import { describe, expect, test } from 'bun:test'
import { writeFileSync } from 'fs'
import { join } from 'path'

import {
  fixtureDir,
  read,
  useFileReadEnv,
} from 'src/tools/FileReadTool/__testutils__/fileReadHarness.js'
import { readImageWithTokenBudget } from 'src/tools/FileReadTool/imageRead.js'
import { mapReadResultToToolResultBlock } from 'src/tools/FileReadTool/resultContent.js'
import {
  allImageProblems,
  bmp2x2,
  solid,
  SVG,
  useRealImageProcessor,
} from 'src/terminal/image/__testutils__/imageFixtures.js'

useFileReadEnv()
useRealImageProcessor()

function writeFixture(name: string, content: Buffer | string): string {
  const p = join(fixtureDir(), name)
  writeFileSync(p, content)
  return p
}

/** Read a file through the real Read tool and return the API tool_result's image problems. */
async function readToolOutcome(filePath: string): Promise<string[] | 'rejected' | 'not-an-image-result'> {
  let result
  try {
    result = await read(filePath)
  } catch {
    return 'rejected'
  }
  const data = (result as { data: { type: string } }).data
  if (data.type !== 'image') return 'not-an-image-result'
  const block = mapReadResultToToolResultBlock(data as never, 'toolu_1')
  return allImageProblems(block.content)
}

describe('I1 Read of a .png whose bytes are not a valid image', () => {
  test('RED I1a: a text file named .png is not sent as an image/png block', async () => {
    const p = writeFixture('notes.png', 'hello, this is plain text and not an image\n')
    const outcome = await readToolOutcome(p)
    if (Array.isArray(outcome)) expect(outcome).toEqual([])
  })

  test('RED I1a (imageRead seam): readImageWithTokenBudget rejects undecodable bytes', async () => {
    const p = writeFixture('notes2.png', 'plain text\n')
    const outcome = await readImageWithTokenBudget(p).then(
      r => ({ resolved: r.file.type, bytes: Buffer.from(r.file.base64, 'base64').toString('utf8') }),
      () => 'rejected',
    )
    expect(outcome).toBe('rejected')
  })

  test('RED I1b: a truncated PNG (header intact, half the bytes) is not sent as image/png', async () => {
    const png = await solid('png')
    const p = writeFixture('truncated.png', png.subarray(0, Math.floor(png.length / 2)))
    const outcome = await readToolOutcome(p)
    if (Array.isArray(outcome)) expect(outcome).toEqual([])
  })

  test("RED I1b': a PNG cut inside the header (40 bytes) is not sent as image/png", async () => {
    const png = await solid('png')
    const p = writeFixture('truncated40.png', png.subarray(0, 40))
    const outcome = await readToolOutcome(p)
    if (Array.isArray(outcome)) expect(outcome).toEqual([])
  })

  test('RED I1c: an SVG saved as .png is not sent with media_type image/svg', async () => {
    const p = writeFixture('icon.png', SVG)
    const outcome = await readToolOutcome(p)
    if (Array.isArray(outcome)) expect(outcome).toEqual([])
  })

  test('RED I1d: a TIFF saved as .png is not sent with media_type image/tiff', async () => {
    const p = writeFixture('scan.png', await solid('tiff'))
    const outcome = await readToolOutcome(p)
    if (Array.isArray(outcome)) expect(outcome).toEqual([])
  })

  test('RED I1e: a BMP saved as .png is not sent labelled image/png', async () => {
    const p = writeFixture('bitmap.png', bmp2x2())
    const outcome = await readToolOutcome(p)
    if (Array.isArray(outcome)) expect(outcome).toEqual([])
  })

  test('CONTROL I1: a real PNG reads as a valid image/png block', async () => {
    const p = writeFixture('real.png', await solid('png'))
    expect(await readToolOutcome(p)).toEqual([])
  })

  test('CONTROL I1: JPEG bytes in a .png are relabelled image/jpeg (content sniffed, valid)', async () => {
    const p = writeFixture('photo.png', await solid('jpeg'))
    expect(await readToolOutcome(p)).toEqual([])
  })
})
