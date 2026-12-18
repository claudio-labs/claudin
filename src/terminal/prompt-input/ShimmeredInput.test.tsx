// Characterization of HighlightedInput (ShimmeredInput.tsx) as it renders
// today: how highlights split the prompt text into lines and styled parts, and
// where the shimmer glimmer sits for a given clock time.
//
// Determinism: the shimmer reads time from `ClockContext`, so each render gets
// a fake clock whose `now()` is fixed. `useAnimationFrame` seeds its state from
// `clock.now()`, so the first frame already carries that time. The fake clock
// also records the subscriptions, which shows when the 50 ms frame is asked for.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import * as React from 'react'

import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { TextHighlight } from 'src/shared/text/textHighlighting.js'
import { type Clock, ClockContext } from 'src/terminal/ink/components/ClockContext.js'
import { HighlightedInput } from 'src/terminal/prompt-input/ShimmeredInput.js'
import { renderToAnsiString, renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'
import { getTheme, type Theme } from 'src/terminal/theme/theme.js'

type FakeClock = Clock & { subscriptions: boolean[] }

function fakeClock(now: number): FakeClock {
  const subscriptions: boolean[] = []
  return {
    subscriptions,
    subscribe(_onChange, keepAlive) {
      subscriptions.push(keepAlive)
      return () => {}
    },
    now: () => now,
    setTickInterval() {},
  }
}

function input(text: string, highlights: TextHighlight[], clock: FakeClock = fakeClock(0)) {
  return (
    <ClockContext.Provider value={clock}>
      <HighlightedInput text={text} highlights={highlights} />
    </ClockContext.Provider>
  )
}

function hl(start: number, end: number, extra: Partial<TextHighlight> = {}): TextHighlight {
  return { start, end, color: undefined, priority: 0, ...extra }
}

describe('HighlightedInput — text and lines', () => {
  test('text with no highlights renders as is', async () => {
    const out = await renderToString(input('hello world', []))
    expect(out.trimEnd()).toBe('hello world')
  })

  test('each newline starts a new row', async () => {
    const out = await renderToString(input('one\ntwo\nthree', []))
    expect(out.split('\n').map(l => l.trimEnd())).toEqual(['one', 'two', 'three'])
  })

  test('an empty line keeps its row', async () => {
    const out = await renderToString(input('one\n\nthree', []))
    expect(out.split('\n').map(l => l.trimEnd())).toEqual(['one', '', 'three'])
  })

  test('a highlight that spans a newline is split across the two rows', async () => {
    const out = await renderToString(input('ab\ncd', [hl(1, 4, { color: 'warning' })]))
    expect(out.split('\n').map(l => l.trimEnd())).toEqual(['ab', 'cd'])
  })

  test('ANSI already in the text is interpreted, not printed', async () => {
    const out = await renderToString(input('\u001b[31mred\u001b[39m plain', []))
    expect(out.trimEnd()).toBe('red plain')
  })

  test('no shimmer highlight asks for no animation frame', async () => {
    const clock = fakeClock(0)
    await renderToString(input('abc', [hl(0, 3, { color: 'warning' })], clock))
    expect(clock.subscriptions).toEqual([])
  })

  test('a shimmer highlight keeps the clock alive', async () => {
    const clock = fakeClock(0)
    await renderToString(input('abc', [hl(0, 3, { color: 'warning', shimmerColor: 'suggestion' })], clock))
    expect(clock.subscriptions).toEqual([true])
  })
})

describe('HighlightedInput — styles', () => {
  let savedLevel: typeof chalk.level
  beforeAll(() => {
    savedLevel = chalk.level
    chalk.level = 3
  })
  afterAll(() => {
    chalk.level = savedLevel
  })

  const theme = getTheme('dark')
  const sgr = (key: keyof Theme) => `\u001b[38;2;${(theme[key] as string).match(/\d+/g)!.join(';')}m`

  // The color SGR in force at each visible character of the first row.
  function colorsPerChar(ansi: string): Array<{ char: string; color: string | undefined }> {
    const row = ansi.split('\n')[0]!
    const result: Array<{ char: string; color: string | undefined }> = []
    let color: string | undefined
    const re = /\u001b\[([\d;]*)m|([^\u001b])/gu
    for (const m of row.matchAll(re)) {
      if (m[1] !== undefined) {
        if (m[1].startsWith('38;')) color = `\u001b[${m[1]}m`
        else if (m[1] === '39' || m[1] === '0' || m[1] === '') color = undefined
      } else if (m[2] !== undefined) {
        result.push({ char: m[2], color })
      }
    }
    return result
  }

  test('a colored highlight paints only its range', async () => {
    const out = await renderToAnsiString(input('abcdef', [hl(2, 4, { color: 'warning' })]))
    const colors = colorsPerChar(out).slice(0, 6)
    expect(colors.map(c => c.char).join('')).toBe('abcdef')
    expect(colors.map(c => c.color === sgr('warning'))).toEqual([false, false, true, true, false, false])
  })

  test('inverse and dimColor highlights carry those attributes', async () => {
    const inverse = await renderToAnsiString(input('abc', [hl(0, 3, { color: undefined, inverse: true })]))
    expect(inverse).toContain('\u001b[7m')
    const dim = await renderToAnsiString(input('abc', [hl(0, 3, { color: undefined, dimColor: true })]))
    // ThemedText draws dim in the theme's inactive color
    expect(dim).toContain(sgr('inactive'))
  })

  // 'shimmer' spans 4..11 of the text below; the sweep starts 10 cells before
  // the first shimmer cell and runs over (hi - lo + 20) cells, one per 50 ms.
  const TEXT = 'say shimmer now'
  const SHIMMER = [hl(4, 11, { color: 'warning', shimmerColor: 'suggestion' })]

  async function shimmerFlags(now: number): Promise<boolean[]> {
    const out = await renderToAnsiString(input(TEXT, SHIMMER, fakeClock(now)))
    const colors = colorsPerChar(out).slice(0, TEXT.length)
    expect(colors.map(c => c.char).join('')).toBe(TEXT)
    return colors.map(c => c.color === sgr('suggestion'))
  }

  function expectedFlags(glimmer: number): boolean[] {
    return [...TEXT].map((_, i) => i >= 4 && i < 11 && Math.abs(i - glimmer) <= 1)
  }

  test('at time 0 the glimmer is off the text and the shimmer range has its message color', async () => {
    const out = await renderToAnsiString(input(TEXT, SHIMMER, fakeClock(0)))
    const colors = colorsPerChar(out).slice(0, TEXT.length)
    expect(colors.map(c => c.color === sgr('warning'))).toEqual([...TEXT].map((_, i) => i >= 4 && i < 11))
    expect(colors.some(c => c.color === sgr('suggestion'))).toBe(false)
  })

  test('after ten 50 ms steps the glimmer lands on the first shimmer cell', async () => {
    // glimmer = 4 → cells 4 and 5 (3 is outside the shimmer range)
    expect(await shimmerFlags(10 * 50)).toEqual(expectedFlags(4))
  })

  test('the glimmer lights the cell it sits on and both neighbours', async () => {
    // glimmer = -6 + 13 = 7
    expect(await shimmerFlags(13 * 50)).toEqual(expectedFlags(7))
    expect((await shimmerFlags(13 * 50)).filter(Boolean).length).toBe(3)
  })

  test('a step is 50 ms: 49 ms later nothing has moved, at 50 ms it has', async () => {
    expect(await shimmerFlags(13 * 50 + 49)).toEqual(expectedFlags(7))
    expect(await shimmerFlags(14 * 50)).toEqual(expectedFlags(8))
  })

  test('the sweep wraps after (hi - lo + 20) steps', async () => {
    // 7 + 20 = 27 steps per cycle
    expect(await shimmerFlags(27 * 50 + 13 * 50)).toEqual(expectedFlags(7))
    expect(await shimmerFlags(27 * 50)).toEqual(expectedFlags(-6))
  })

  test('a shimmer highlight without a message color renders plain', async () => {
    const out = await renderToAnsiString(
      input('abc', [hl(0, 3, { color: undefined, shimmerColor: 'suggestion' })], fakeClock(10 * 50)),
    )
    expect(out).not.toContain(sgr('suggestion'))
  })
})

// ── reduced motion ──────────────────────────────────────────────────────────
// RED until the shimmer honors `prefersReducedMotion`. Mounted on a real Ink
// root with a clock the test advances by hand: whatever the component draws
// first, advancing the clock must not light the shimmer color.

describe('with reduced motion', () => {
  let savedLevel: typeof chalk.level
  beforeAll(() => {
    savedLevel = chalk.level
    chalk.level = 3
  })
  afterAll(() => {
    chalk.level = savedLevel
  })

  const theme = getTheme('dark')
  const shimmerSgr = `\u001b[38;2;${(theme.suggestion as string).match(/\d+/g)!.join(';')}m`
  const TEXT = 'say shimmer now'
  const SHIMMER = [hl(4, 11, { color: 'warning', shimmerColor: 'suggestion' })]

  function drivenClock() {
    let now = 0
    const subs = new Set<() => void>()
    const clock: Clock = {
      subscribe(onChange) {
        subs.add(onChange)
        return () => subs.delete(onChange)
      },
      now: () => now,
      setTickInterval() {},
    }
    return {
      clock,
      advance(ms: number) {
        now += ms
        for (const onChange of [...subs]) onChange()
      },
    }
  }

  async function mountShimmer(reducedMotion: boolean): Promise<{ output: () => string; advance: (ms: number) => void; cleanup: () => Promise<void> }> {
    const state = getDefaultAppState()
    const initialState = reducedMotion ? { ...state, settings: { ...state.settings, prefersReducedMotion: true } } : state
    const driven = drivenClock()
    const m = await mountHook(
      <AppStateProvider initialState={initialState}>
        <ClockContext.Provider value={driven.clock}>
          <HighlightedInput text={TEXT} highlights={SHIMMER} />
        </ClockContext.Provider>
      </AppStateProvider>,
      { columns: 40 },
    )
    await Bun.sleep(30)
    return { output: m.streams.getOutput, advance: driven.advance, cleanup: m.cleanup }
  }

  test('control: without the setting, 13 steps of 50 ms light the shimmer', async () => {
    const ui = await mountShimmer(false)
    try {
      expect(ui.output()).not.toContain(shimmerSgr)
      ui.advance(13 * 50)
      await waitForCondition(() => ui.output().includes(shimmerSgr), { timeoutMs: 3000, label: 'shimmer lit' })
    } finally {
      await ui.cleanup()
    }
  })

  test('the shimmer never lights, however far the clock advances', async () => {
    const ui = await mountShimmer(true)
    try {
      for (let step = 0; step < 27; step++) {
        ui.advance(50)
        await Bun.sleep(5)
      }
      await Bun.sleep(50)
      const lit = ui.output().includes(shimmerSgr)
      expect(lit).toBe(false)
    } finally {
      await ui.cleanup()
    }
  })
})
