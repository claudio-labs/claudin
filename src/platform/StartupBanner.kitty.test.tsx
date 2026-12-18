import { feature } from 'bun:bundle'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import React from 'react'
import { StartupBanner } from 'src/platform/StartupBanner.js'
import { lastFrame, mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import {
  resetTerminalProbeForTests,
  setTerminalGraphicsProbe,
  setXtversionName,
} from 'src/terminal/ink/terminal.js'
import { setBannerRobotMood } from 'src/terminal/logo/bannerRobot.js'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'

// The banner robot is behind feature('INLINE_IMAGES'), false under a plain
// `bun test`. Run with
// `bun test --feature=INLINE_IMAGES src/platform/StartupBanner.kitty.test.tsx`.
const INLINE_IMAGES = feature('INLINE_IMAGES') ? true : false

;(globalThis as Record<string, unknown>).MACRO = { VERSION: 'test-version' }

describe.skipIf(!INLINE_IMAGES)('StartupBanner on a Kitty graphics terminal', () => {
  const origIsTTY = process.stdout.isTTY
  const origTerm = process.env.TERM

  beforeAll(() => {
    resetTerminalProbeForTests()
    process.env.TERM = 'xterm-ghostty'
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true, writable: true })
  })

  afterAll(() => {
    resetTerminalProbeForTests()
    Object.defineProperty(process.stdout, 'isTTY', { value: origIsTTY, configurable: true, writable: true })
    if (origTerm === undefined) delete process.env.TERM
    else process.env.TERM = origTerm
  })

  async function mountBanner(reducedMotion: boolean) {
    const written: string[] = []
    const write = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    const state = getDefaultAppState()
    const m = await mountHook(
      <AppStateProvider initialState={{ ...state, settings: { ...state.settings, prefersReducedMotion: reducedMotion } }}>
        <StartupBanner />
      </AppStateProvider>,
      { columns: 100 },
    )
    return {
      written,
      frame: () => lastFrame(m.streams.getOutput()),
      cleanup: async () => {
        await m.cleanup()
        write.mockRestore()
      },
    }
  }

  test('the robot is sent as an animation and drawn in the banner once the terminal answers', async () => {
    const ui = await mountBanner(false)
    try {
      await Bun.sleep(50)
      expect(ui.written.join('')).not.toContain('\x1b_G')
      setXtversionName('ghostty 1.4.0')
      setTerminalGraphicsProbe({ graphics: true, placeholders: false, cellPx: { width: 10, height: 21 } })
      await waitForCondition(() => ui.frame().includes('\u{10EEEE}'), { label: 'the robot placeholders' })
      const sent = ui.written.join('')
      expect(sent).toContain(',U=1,c=7,r=3,')
      expect(sent).toContain('\x1b_Ga=f,')
      expect(sent).toContain(',s=3,v=1,')
      expect(sent).not.toContain('a=d')
    } finally {
      await ui.cleanup()
    }
  })

  test('after the banner is gone the robot can still nap and wake, in the scrollback', async () => {
    const ui = await mountBanner(false)
    await waitForCondition(() => ui.frame().includes('\u{10EEEE}'), { label: 'the robot placeholders' })
    await ui.cleanup()
    const written: string[] = []
    const write = spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk))
      return true
    }) as typeof process.stdout.write)
    try {
      await setBannerRobotMood('asleep')
      await setBannerRobotMood('awake')
      const sends = written.filter(w => w.includes(',U=1,c=7,r=3,'))
      expect(sends).toHaveLength(2)
    } finally {
      write.mockRestore()
    }
  })

  test('under reduced motion the text robot stays and nothing is sent', async () => {
    const ui = await mountBanner(true)
    try {
      await Bun.sleep(150)
      expect(ui.written.join('')).not.toContain('\x1b_G')
      expect(ui.frame()).toContain('▐▛███▜▌')
    } finally {
      await ui.cleanup()
    }
  })
})
