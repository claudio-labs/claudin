import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import * as React from 'react'

import { mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import type { RobotMood } from 'src/terminal/logo/bannerRobot.js'
import {
  ROBOT_REST_AFTER_MS,
  type RobotRestDeps,
  robotMood,
  useBannerRobotRest,
} from 'src/terminal/logo/useBannerRobotRest.js'

describe('robotMood', () => {
  test('asleep after 3 idle minutes with nothing running, awake otherwise', () => {
    expect(ROBOT_REST_AFTER_MS).toBe(180_000)
    expect(robotMood(180_000, false)).toBe('asleep')
    expect(robotMood(179_999, false)).toBe('awake')
    expect(robotMood(600_000, true)).toBe('awake')
    expect(robotMood(50, false, 50)).toBe('asleep')
  })
})

describe('useBannerRobotRest', () => {
  /** Mount the hook on a clock and an interaction time the test moves. */
  async function mountRest(initialLoading = false, over: Partial<RobotRestDeps> = {}) {
    let now = 1_000_000
    let lastInteraction = now
    const moods: RobotMood[] = []
    const deps: RobotRestDeps = {
      now: () => now,
      lastInteraction: () => lastInteraction,
      setMood: async mood => {
        moods.push(mood)
      },
      restAfterMs: 60_000,
      checkAwakeMs: 20,
      checkAsleepMs: 5,
      ...over,
    }
    let setLoading: (loading: boolean) => void = () => {}
    function Probe(): null {
      const [loading, set] = React.useState(initialLoading)
      setLoading = set
      useBannerRobotRest(loading, deps)
      return null
    }
    const m = await mountHook(<Probe />)
    return {
      moods,
      idleFor: (ms: number) => {
        now = lastInteraction + ms
      },
      touch: () => {
        lastInteraction = now
      },
      setLoading: (loading: boolean) => setLoading(loading),
      cleanup: m.cleanup,
    }
  }

  test('dozes off once idle past the threshold, and a key wakes it', async () => {
    const ui = await mountRest()
    try {
      await Bun.sleep(60)
      expect(ui.moods.every(m => m === 'awake')).toBe(true)
      ui.idleFor(60_000)
      await waitForCondition(() => ui.moods.at(-1) === 'asleep', { timeoutMs: 2000, label: 'asleep' })
      ui.touch()
      await waitForCondition(() => ui.moods.at(-1) === 'awake', { timeoutMs: 2000, label: 'awake again' })
    } finally {
      await ui.cleanup()
    }
  })

  test('never dozes off while something runs, and a run starting wakes it at once', async () => {
    // Asleep, the next check is a minute away: only the run itself can wake it.
    const ui = await mountRest(true, { checkAsleepMs: 60_000 })
    try {
      ui.idleFor(600_000)
      await Bun.sleep(80)
      expect(ui.moods).not.toContain('asleep')
      ui.setLoading(false)
      await waitForCondition(() => ui.moods.at(-1) === 'asleep', { timeoutMs: 2000, label: 'asleep' })
      const before = ui.moods.length
      ui.setLoading(true)
      await waitForCondition(() => ui.moods.length > before && ui.moods.at(-1) === 'awake', {
        timeoutMs: 2000,
        label: 'awake on a run',
      })
    } finally {
      await ui.cleanup()
    }
  })

  test('the REPL drives it from its loading state', () => {
    const repl = readFileSync(join(import.meta.dir, '..', '..', 'agent', 'repl', 'REPL.tsx'), 'utf8')
    expect(repl).toContain('const isLoading = isQueryActive || isExternalLoading;')
    expect(repl).toContain('useBannerRobotRest(isLoading);')
  })
})
