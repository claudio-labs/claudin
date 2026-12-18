import { feature } from 'bun:bundle'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import React from 'react'
import { getImageCreator } from 'src/terminal/image/imageProcessor.js'
import { InlineImage } from 'src/terminal/image/InlineImage.js'
import { createRoot, Text } from 'src/terminal/ink.js'
import realSharp from 'sharp'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'
import { renderToolResultMessage } from 'src/tools/MCPTool/UI.js'
import {
  resetTerminalProbeForTests,
  setTerminalGraphicsProbe,
  setXtversionName,
} from 'src/terminal/ink/terminal.js'

// The component's Kitty path is behind feature('INLINE_IMAGES'), which reads
// false under a plain `bun test`. Run this suite with
// `bun test --feature=INLINE_IMAGES src/terminal/image/InlineImage.kitty.test.tsx`.
const INLINE_IMAGES = feature('INLINE_IMAGES') ? true : false

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

describe.skipIf(!INLINE_IMAGES)('InlineImage with INLINE_IMAGES on', () => {
  const ENV_KEYS = ['TMUX', 'TERM', 'TERM_PROGRAM', 'KITTY_WINDOW_ID'] as const
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]))
  const origIsTTY = process.stdout.isTTY
  // A piped stdout has no real window size; the cell box needs one.
  const origWindowSize = Object.getOwnPropertyDescriptor(process.stdout, 'getWindowSize')
  let dir: string
  let png: string

  beforeAll(async () => {
    resetTerminalProbeForTests()
    dir = mkdtempSync(join(tmpdir(), 'inline-image-'))
    png = join(dir, 'red.png')
    const create = await getImageCreator()
    writeFileSync(
      png,
      await create({ create: { width: 40, height: 20, channels: 4, background: { r: 255, g: 0, b: 0 } } })
        .png()
        .toBuffer(),
    )
    for (const key of ENV_KEYS) delete process.env[key]
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true })
    Object.defineProperty(process.stdout, 'getWindowSize', {
      value: () => [80, 24],
      configurable: true,
      writable: true,
    })
  })

  afterAll(() => {
    resetTerminalProbeForTests()
    Object.defineProperty(process.stdout, 'isTTY', { value: origIsTTY, configurable: true, writable: true })
    if (origWindowSize) Object.defineProperty(process.stdout, 'getWindowSize', origWindowSize)
    else delete (process.stdout as { getWindowSize?: unknown }).getWindowSize
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    rmSync(dir, { recursive: true, force: true })
  })

  /** Mount `node` (an InlineImage of the fixture by default), run `then`, and
   *  collect what went to the real stdout. */
  async function mountImage(
    then: () => void,
    node: React.ReactNode = <InlineImage path={png} fallback={<Text>label</Text>} />,
  ): Promise<string[]> {
    const written: string[] = []
    const write = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    const stdout = new PassThrough()
    ;(stdout as unknown as { columns: number }).columns = 80
    stdout.resume()
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode: () => {},
      ref: () => {},
      unref: () => {},
    })
    const root = await createRoot({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      patchConsole: false,
    })
    try {
      root.render(node)
      await Bun.sleep(50)
      then()
      await waitFor(() => written.some(w => w.includes('\x1b_Ga=T')), 'the image transmit')
      return written
    } finally {
      root.unmount()
      write.mockRestore()
    }
  }

  test('an image mounted before the terminal answers is drawn once it does', async () => {
    // Over SSH there is no TERM_PROGRAM: the terminal is only known from its
    // replies, which land after the first messages have mounted.
    process.env.TERM = 'xterm-256color'
    await mountImage(() => {
      setXtversionName('ghostty 1.4.0')
      setTerminalGraphicsProbe({ graphics: true, placeholders: false })
    })
  })

  // Control, and it runs second on purpose: the replies above are in by now,
  // so this shows the harness sees a transmit whenever one happens.
  test('an image mounted after the terminal answered is drawn', async () => {
    const written = await mountImage(() => {})
    expect(written.join('')).toContain('\x1b_Ga=T,f=100')
  })

  test("the box follows the terminal's cell size", async () => {
    // 40×20 px on an 80×24 viewport: a 10×20 cell gives 40 × 10 cells, the
    // 10×21 cell Ghostty reported gives 42 × 10.
    setTerminalGraphicsProbe({ graphics: true, placeholders: false, cellPx: { width: 10, height: 21 } })
    const written = await mountImage(() => {})
    expect(written.join('')).toContain(',U=1,c=42,r=10,')
  })

  test('an image handed over as base64 is drawn too', async () => {
    const base64 = readFileSync(png).toString('base64')
    const written = await mountImage(() => {}, <InlineImage base64={base64} fallback={<Text>label</Text>} />)
    expect(written.join('')).toContain('\x1b_Ga=T,f=100')
  })

  describe('an animated GIF', () => {
    const gifPath = () => join(dir, 'blink.gif')
    beforeAll(async () => {
      const strip = Buffer.alloc(8 * 4 * 4 * 2)
      strip.fill(255, 0, 8 * 4 * 4)
      writeFileSync(
        gifPath(),
        await realSharp(strip, { raw: { width: 8, height: 8, channels: 4, pageHeight: 4 } })
          .gif({ delay: [300, 300], loop: 0 })
          .toBuffer(),
      )
    })

    test('plays its frames in the terminal', async () => {
      const written = (await mountImage(() => {}, <InlineImage path={gifPath()} fallback={<Text>label</Text>} />)).join('')
      expect(written).toContain('\x1b_Ga=f,')
      expect(written).toContain(',s=3,v=1,')
    })

    test('under reduced motion it is its first frame, standing still', async () => {
      const state = getDefaultAppState()
      const written = (
        await mountImage(
          () => {},
          <AppStateProvider initialState={{ ...state, settings: { ...state.settings, prefersReducedMotion: true } }}>
            <InlineImage path={gifPath()} fallback={<Text>label</Text>} />
          </AppStateProvider>,
        )
      ).join('')
      expect(written).toContain('\x1b_Ga=T,f=100')
      expect(written).not.toContain('\x1b_Ga=f,')
    })
  })

  test("an MCP tool's image result is drawn, not just labelled", async () => {
    const data = readFileSync(png).toString('base64')
    const result = renderToolResultMessage(
      [
        { type: 'text', text: 'screenshot taken' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data } },
      ],
      [],
      { verbose: false },
    )
    const written = await mountImage(() => {}, <>{result}</>)
    expect(written.join('')).toContain('\x1b_Ga=T,f=100')
  })
})
