// Characterization of useShimmerAnimation as it behaves today — the glimmer
// position it derives from the shared animation clock, per spinner mode.
//
// Determinism: the hook reads time from `ClockContext`, so each render gets a
// fake clock whose `now()` is fixed. `useAnimationFrame` seeds its state from
// `clock.now()`, which makes the very first frame carry that time — no waiting.
// The fake clock also records who subscribed, which is how the "stalled
// unsubscribes" contract is observed.

import { describe, expect, test } from 'bun:test'
import * as React from 'react'

import { lastFrame, mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { type Clock, ClockContext } from 'src/terminal/ink/components/ClockContext.js'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'
import { Box, Text } from 'src/terminal/ink.js'
import { renderToString } from 'src/terminal/render/staticRender.js'
import type { SpinnerMode } from 'src/terminal/spinner/types.js'
import { useShimmerAnimation } from 'src/terminal/spinner/useShimmerAnimation.js'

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

function Probe({ mode, message, isStalled }: { mode: SpinnerMode; message: string; isStalled: boolean }) {
  const [ref, glimmerIndex] = useShimmerAnimation(mode, message, isStalled)
  return (
    <Box ref={ref}>
      <Text>{`glimmer=${glimmerIndex}`}</Text>
    </Box>
  )
}

async function glimmerAt(
  now: number,
  mode: SpinnerMode,
  message: string,
  isStalled = false,
): Promise<{ index: number; clock: FakeClock }> {
  const clock = fakeClock(now)
  const out = await renderToString(
    <ClockContext.Provider value={clock}>
      <Probe mode={mode} message={message} isStalled={isStalled} />
    </ClockContext.Provider>,
  )
  const match = out.match(/glimmer=(-?\d+)/)
  expect(match).not.toBeNull()
  return { index: Number(match![1]), clock }
}

describe('useShimmerAnimation — requesting sweeps left to right at 50 ms a step', () => {
  test('starts ten cells before the message', async () => {
    expect((await glimmerAt(0, 'requesting', 'abc')).index).toBe(-10)
  })

  test('moves one cell per 50 ms of clock time', async () => {
    expect((await glimmerAt(49, 'requesting', 'abc')).index).toBe(-10)
    expect((await glimmerAt(50, 'requesting', 'abc')).index).toBe(-9)
    expect((await glimmerAt(13 * 50, 'requesting', 'abc')).index).toBe(3)
  })

  test('wraps after message width + 20 steps', async () => {
    // 'abc' is 3 wide → a 23-step cycle
    expect((await glimmerAt(22 * 50, 'requesting', 'abc')).index).toBe(12)
    expect((await glimmerAt(23 * 50, 'requesting', 'abc')).index).toBe(-10)
  })

  test('the cycle is measured in terminal cells, not code units', async () => {
    // '日本' is 2 code units but 4 cells → a 24-step cycle
    expect((await glimmerAt(23 * 50, 'requesting', '日本')).index).toBe(13)
    expect((await glimmerAt(24 * 50, 'requesting', '日本')).index).toBe(-10)
  })
})

describe('useShimmerAnimation — every other mode sweeps right to left at 200 ms a step', () => {
  test('starts ten cells past the end of the message', async () => {
    expect((await glimmerAt(0, 'responding', 'abc')).index).toBe(13)
  })

  test('moves one cell per 200 ms, not per 50', async () => {
    expect((await glimmerAt(199, 'responding', 'abc')).index).toBe(13)
    expect((await glimmerAt(200, 'responding', 'abc')).index).toBe(12)
    expect((await glimmerAt(5 * 200, 'thinking', 'abc')).index).toBe(8)
  })

  test('wraps after message width + 20 steps', async () => {
    expect((await glimmerAt(22 * 200, 'responding', 'abc')).index).toBe(-9)
    expect((await glimmerAt(23 * 200, 'responding', 'abc')).index).toBe(13)
  })
})

describe('useShimmerAnimation — the clock subscription', () => {
  test('a running shimmer keeps the clock alive', async () => {
    const { clock } = await glimmerAt(0, 'requesting', 'abc')
    expect(clock.subscriptions).toEqual([true])
  })

  test('a stalled shimmer parks the glimmer off-screen at -100', async () => {
    expect((await glimmerAt(0, 'requesting', 'abc', true)).index).toBe(-100)
    expect((await glimmerAt(5_000, 'responding', 'abc', true)).index).toBe(-100)
  })

  test('a stalled shimmer never subscribes to the clock', async () => {
    const { clock } = await glimmerAt(1_000, 'requesting', 'abc', true)
    expect(clock.subscriptions).toEqual([])
  })
})

// ── reduced motion ──────────────────────────────────────────────────────────
// RED until the hook honors `prefersReducedMotion`. Mounted on a real Ink root
// with a clock the test advances by hand.

describe('with reduced motion', () => {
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

  async function mountProbe(reducedMotion: boolean, mode: SpinnerMode) {
    const state = getDefaultAppState()
    const initialState = reducedMotion ? { ...state, settings: { ...state.settings, prefersReducedMotion: true } } : state
    const driven = drivenClock()
    const m = await mountHook(
      <AppStateProvider initialState={initialState}>
        <ClockContext.Provider value={driven.clock}>
          <Probe mode={mode} message="abc" isStalled={false} />
        </ClockContext.Provider>
      </AppStateProvider>,
      { columns: 40 },
    )
    await Bun.sleep(30)
    const glimmer = () => lastFrame(m.streams.getOutput()).match(/glimmer=(-?\d+)/)?.[1]
    return { glimmer, advance: driven.advance, cleanup: m.cleanup }
  }

  test('control: without the setting, the glimmer follows the clock', async () => {
    const ui = await mountProbe(false, 'requesting')
    try {
      expect(ui.glimmer()).toBe('-10')
      ui.advance(3 * 50)
      await waitForCondition(() => ui.glimmer() === '-7', { timeoutMs: 3000, label: 'glimmer=-7' })
    } finally {
      await ui.cleanup()
    }
  })

  for (const mode of ['requesting', 'responding'] as const) {
    test(`${mode}: the glimmer holds still while the clock advances`, async () => {
      const ui = await mountProbe(true, mode)
      try {
        const before = ui.glimmer()
        expect(before).toBeDefined()
        for (let i = 0; i < 3; i++) {
          ui.advance(200)
          await Bun.sleep(20)
        }
        await Bun.sleep(30)
        expect(ui.glimmer()).toBe(before)
      } finally {
        await ui.cleanup()
      }
    })
  }
})
