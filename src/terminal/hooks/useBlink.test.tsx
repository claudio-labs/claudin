// useBlink on a real Ink root with a clock the test advances by hand: the
// blink toggles every 600 ms of clock time, stays visible when disabled, and —
// RED until the hook honors `prefersReducedMotion` — stays visible with
// reduced motion on.

import { describe, expect, test } from 'bun:test'
import * as React from 'react'

import { lastFrame, mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { useBlink } from 'src/terminal/hooks/useBlink.js'
import { type Clock, ClockContext } from 'src/terminal/ink/components/ClockContext.js'
import { Box, Text } from 'src/terminal/ink.js'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'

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

function Probe({ enabled }: { enabled: boolean }) {
  const [ref, isVisible] = useBlink(enabled)
  return (
    <Box ref={ref}>
      <Text>{isVisible ? 'blink=on' : 'blink=off'}</Text>
    </Box>
  )
}

async function mountBlink(options: { enabled?: boolean; reducedMotion?: boolean } = {}) {
  const state = getDefaultAppState()
  const initialState = options.reducedMotion
    ? { ...state, settings: { ...state.settings, prefersReducedMotion: true } }
    : state
  const driven = drivenClock()
  const m = await mountHook(
    <AppStateProvider initialState={initialState}>
      <ClockContext.Provider value={driven.clock}>
        <Probe enabled={options.enabled ?? true} />
      </ClockContext.Provider>
    </AppStateProvider>,
    { columns: 40 },
  )
  await Bun.sleep(30)
  const blink = () => lastFrame(m.streams.getOutput()).match(/blink=(on|off)/)?.[1]
  return { blink, advance: driven.advance, cleanup: m.cleanup }
}

/** Advance the clock 600 ms at a time, collecting the state after each step. */
async function sample(ui: Awaited<ReturnType<typeof mountBlink>>, steps: number): Promise<Array<string | undefined>> {
  const seen: Array<string | undefined> = []
  for (let i = 0; i < steps; i++) {
    ui.advance(600)
    await Bun.sleep(30)
    seen.push(ui.blink())
  }
  return seen
}

describe('useBlink', () => {
  test('control: enabled, it hides after 600 ms and shows again after 1200', async () => {
    const ui = await mountBlink()
    try {
      expect(ui.blink()).toBe('on')
      ui.advance(600)
      await waitForCondition(() => ui.blink() === 'off', { timeoutMs: 3000, label: 'blink=off' })
      ui.advance(600)
      await waitForCondition(() => ui.blink() === 'on', { timeoutMs: 3000, label: 'blink=on' })
    } finally {
      await ui.cleanup()
    }
  })

  test('disabled, it stays visible', async () => {
    const ui = await mountBlink({ enabled: false })
    try {
      expect(await sample(ui, 3)).toEqual(['on', 'on', 'on'])
    } finally {
      await ui.cleanup()
    }
  })
})

describe('with reduced motion', () => {
  test('the blink stays visible while the clock advances', async () => {
    const ui = await mountBlink({ reducedMotion: true })
    try {
      expect(ui.blink()).toBe('on')
      expect(await sample(ui, 3)).toEqual(['on', 'on', 'on'])
    } finally {
      await ui.cleanup()
    }
  })
})
