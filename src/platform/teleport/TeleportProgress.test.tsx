// Characterization of TeleportProgress as it renders today — the spinner glyph
// it takes from the shared animation clock, and the step checklist under it.
//
// Determinism: each render gets a fake `ClockContext` whose `now()` is fixed;
// `useAnimationFrame` seeds its state from it, so the first frame already
// shows the glyph for that time. `teleportWithProgress` reaches the network
// (`teleportResumeCodeSession`) and is not covered here.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import figures from 'figures'
import * as React from 'react'

import { TeleportProgress } from 'src/platform/teleport/TeleportProgress.js'
import type { TeleportProgressStep } from 'src/platform/teleport/teleport.js'
import { lastFrame, mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { type Clock, ClockContext } from 'src/terminal/ink/components/ClockContext.js'
import { renderToAnsiString, renderToString } from 'src/terminal/render/staticRender.js'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'

const FRAMES = ['◐', '◓', '◑', '◒']
const LABELS = ['Validating session', 'Fetching session logs', 'Getting branch info', 'Checking out branch']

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

function at(now: number, props: React.ComponentProps<typeof TeleportProgress>, clock = fakeClock(now)) {
  return (
    <ClockContext.Provider value={clock}>
      <TeleportProgress {...props} />
    </ClockContext.Provider>
  )
}

function rows(out: string): string[] {
  return out.split('\n').map(l => l.trimEnd()).filter(l => l.trim().length > 0)
}

describe('TeleportProgress — the header spinner', () => {
  test('one glyph per 100 ms of clock time, in ◐◓◑◒ order', async () => {
    for (let i = 0; i < FRAMES.length; i++) {
      const out = await renderToString(at(i * 100 + 50, { currentStep: 'validating' }))
      expect(rows(out)[0]).toBe(` ${FRAMES[i]} Teleporting session…`)
    }
  })

  test('wraps back to the first glyph after four frames', async () => {
    const out = await renderToString(at(400, { currentStep: 'validating' }))
    expect(rows(out)[0]).toBe(` ${FRAMES[0]} Teleporting session…`)
  })

  test('subscribes to the clock as a keep-alive animation', async () => {
    const clock = fakeClock(0)
    await renderToString(at(0, { currentStep: 'validating' }, clock))
    expect(clock.subscriptions).toEqual([true])
  })
})

describe('TeleportProgress — the step checklist', () => {
  test('the first step spins, the rest wait', async () => {
    const out = await renderToString(at(0, { currentStep: 'validating' }))
    expect(rows(out).slice(1)).toEqual([
      `   ${FRAMES[0]} ${LABELS[0]}`,
      `   ${figures.circle} ${LABELS[1]}`,
      `   ${figures.circle} ${LABELS[2]}`,
      `   ${figures.circle} ${LABELS[3]}`,
    ])
  })

  test('earlier steps tick, the current one carries the same glyph as the header', async () => {
    const out = await renderToString(at(200, { currentStep: 'fetching_branch' }))
    expect(rows(out)).toEqual([
      ` ${FRAMES[2]} Teleporting session…`,
      `   ${figures.tick} ${LABELS[0]}`,
      `   ${figures.tick} ${LABELS[1]}`,
      `   ${FRAMES[2]} ${LABELS[2]}`,
      `   ${figures.circle} ${LABELS[3]}`,
    ])
  })

  test('the last step spins with every other step ticked', async () => {
    const out = await renderToString(at(300, { currentStep: 'checking_out' }))
    expect(rows(out).slice(1)).toEqual([
      `   ${figures.tick} ${LABELS[0]}`,
      `   ${figures.tick} ${LABELS[1]}`,
      `   ${figures.tick} ${LABELS[2]}`,
      `   ${FRAMES[3]} ${LABELS[3]}`,
    ])
  })

  test('a step outside the list leaves every step waiting', async () => {
    const out = await renderToString(at(0, { currentStep: 'done' as TeleportProgressStep }))
    expect(rows(out).slice(1)).toEqual(LABELS.map(l => `   ${figures.circle} ${l}`))
  })

  test('the session id sits between the header and the steps', async () => {
    const out = await renderToString(at(0, { currentStep: 'fetching_logs', sessionId: 'session_abc123' }))
    expect(rows(out).slice(0, 3)).toEqual([
      ` ${FRAMES[0]} Teleporting session…`,
      ' session_abc123',
      `   ${figures.tick} ${LABELS[0]}`,
    ])
  })

  test('the layout is padded one row above and a blank row under the header', async () => {
    const out = await renderToString(at(0, { currentStep: 'validating' }))
    const lines = out.split('\n')
    expect(lines[0]!.trim()).toBe('')
    expect(lines[1]!.trim()).toBe(`${FRAMES[0]} Teleporting session…`)
    expect(lines[2]!.trim()).toBe('')
  })
})

describe('TeleportProgress — styles', () => {
  let savedLevel: typeof chalk.level
  beforeAll(() => {
    savedLevel = chalk.level
    chalk.level = 3
  })
  afterAll(() => {
    chalk.level = savedLevel
  })

  const BOLD = '\u001b[1m'

  test('the header and the current step are bold, a finished step is not', async () => {
    const out = await renderToAnsiString(at(0, { currentStep: 'fetching_logs' }))
    const before = (text: string) => out.slice(Math.max(0, out.indexOf(text) - 30), out.indexOf(text))
    expect(before(`${FRAMES[0]} Teleporting`)).toContain(BOLD)
    expect(before(LABELS[1]!)).toContain(BOLD)
    expect(before(LABELS[0]!)).not.toContain(BOLD)
  })

  test('a finished step, the current step and a waiting step draw their icons in three different styles', async () => {
    const out = await renderToAnsiString(at(0, { currentStep: 'fetching_logs' }))
    const styleOf = (icon: string, label: string) => {
      const row = out.slice(0, out.indexOf(label))
      const at = row.lastIndexOf(icon)
      return row.slice(Math.max(0, at - 24), at)
    }
    const done = styleOf(figures.tick, LABELS[0]!)
    const current = styleOf(FRAMES[0]!, LABELS[1]!)
    const waiting = styleOf(figures.circle, LABELS[2]!)
    expect(new Set([done, current, waiting]).size).toBe(3)
  })
})

// ── reduced motion ──────────────────────────────────────────────────────────
// RED until the spinner honors `prefersReducedMotion`. Mounted on a real Ink
// root with a clock the test advances by hand.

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

  async function mountProgress(reducedMotion: boolean) {
    const state = getDefaultAppState()
    const initialState = reducedMotion ? { ...state, settings: { ...state.settings, prefersReducedMotion: true } } : state
    const driven = drivenClock()
    const m = await mountHook(
      <AppStateProvider initialState={initialState}>
        <ClockContext.Provider value={driven.clock}>
          <TeleportProgress currentStep="validating" />
        </ClockContext.Provider>
      </AppStateProvider>,
      { columns: 60 },
    )
    await Bun.sleep(30)
    return { frame: () => lastFrame(m.streams.getOutput()), advance: driven.advance, cleanup: m.cleanup }
  }

  test('control: without the setting, 100 ms moves the spinner to the next glyph', async () => {
    const ui = await mountProgress(false)
    try {
      expect(ui.frame()).toContain(`${FRAMES[0]} Teleporting`)
      ui.advance(100)
      await waitForCondition(() => ui.frame().includes(`${FRAMES[1]} Teleporting`), { timeoutMs: 3000, label: 'second glyph' })
    } finally {
      await ui.cleanup()
    }
  })

  test('the spinner holds its glyph while the clock advances', async () => {
    const ui = await mountProgress(true)
    try {
      const before = rows(ui.frame())
      for (let i = 0; i < 3; i++) {
        ui.advance(100)
        await Bun.sleep(20)
      }
      await Bun.sleep(30)
      expect(rows(ui.frame())).toEqual(before)
    } finally {
      await ui.cleanup()
    }
  })
})
