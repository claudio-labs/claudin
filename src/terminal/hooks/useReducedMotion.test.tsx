import { describe, expect, test } from 'bun:test'
import * as React from 'react'

import { lastFrame, mountHook } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { useMotionFrame, useReducedMotion } from 'src/terminal/hooks/useReducedMotion.js'
import { type Clock, ClockContext } from 'src/terminal/ink/components/ClockContext.js'
import { Box, Text } from 'src/terminal/ink.js'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'
import { renderToString } from 'src/terminal/render/staticRender.js'

function drivenClock() {
  let now = 1000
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
    subscribers: () => subs.size,
    advance(ms: number) {
      now += ms
      for (const onChange of [...subs]) onChange()
    },
  }
}

function withSetting(node: React.ReactNode, reducedMotion: boolean): React.ReactNode {
  const state = getDefaultAppState()
  return (
    <AppStateProvider
      initialState={{ ...state, settings: { ...state.settings, prefersReducedMotion: reducedMotion } }}
    >
      {node}
    </AppStateProvider>
  )
}

function Setting() {
  return <Text>{`reduced=${useReducedMotion()}`}</Text>
}

function Frame({ intervalMs }: { intervalMs: number | null }) {
  const [ref, time] = useMotionFrame(intervalMs)
  return (
    <Box ref={ref}>
      <Text>{`time=${time}`}</Text>
    </Box>
  )
}

async function mountFrame(reducedMotion: boolean, intervalMs: number | null = 100) {
  const driven = drivenClock()
  const m = await mountHook(
    withSetting(
      <ClockContext.Provider value={driven.clock}>
        <Frame intervalMs={intervalMs} />
      </ClockContext.Provider>,
      reducedMotion,
    ),
    { columns: 40 },
  )
  await Bun.sleep(30)
  const time = () => lastFrame(m.streams.getOutput()).match(/time=(\d+)/)?.[1]
  return { ...driven, time, cleanup: m.cleanup }
}

describe('useReducedMotion', () => {
  test('reads prefersReducedMotion from the app state', async () => {
    expect(await renderToString(withSetting(<Setting />, true), 40)).toContain('reduced=true')
    expect(await renderToString(withSetting(<Setting />, false), 40)).toContain('reduced=false')
  })

  test('outside an AppStateProvider motion stays on', async () => {
    expect(await renderToString(<Setting />, 40)).toContain('reduced=false')
  })
})

describe('useMotionFrame', () => {
  test('without reduced motion it follows the clock', async () => {
    const ui = await mountFrame(false)
    try {
      expect(ui.time()).toBe('1000')
      expect(ui.subscribers()).toBe(1)
      ui.advance(250)
      await Bun.sleep(30)
      expect(ui.time()).toBe('1250')
    } finally {
      await ui.cleanup()
    }
  })

  test('with reduced motion it never subscribes, so the time holds', async () => {
    const ui = await mountFrame(true)
    try {
      expect(ui.subscribers()).toBe(0)
      ui.advance(250)
      await Bun.sleep(30)
      expect(ui.time()).toBe('1000')
    } finally {
      await ui.cleanup()
    }
  })

  test('a null interval pauses it as useAnimationFrame does', async () => {
    const ui = await mountFrame(false, null)
    try {
      expect(ui.subscribers()).toBe(0)
    } finally {
      await ui.cleanup()
    }
  })
})
