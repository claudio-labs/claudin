// Characterization of useRampedNumber as it behaves today: it climbs toward
// the target `step` units per `intervalMs`, snaps down when the target drops,
// and resets to 0 when the target is 0.
//
// Determinism: the suites pass an unusual `intervalMs` and intercept only the
// `setInterval` calls with that delay, so a test fires the ticks itself. Every
// other timer (Ink's own) goes to the real `setInterval`. The interceptor is
// installed per test and removed in `afterEach`; an intercepted timer never
// reaches the real scheduler, so nothing it armed can fire after the file ends.
// One test keeps the default 100 ms interval and waits in real time.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as React from 'react'

import {
  lastFrame,
  type MountedHook,
  mountHook,
  waitForCondition,
} from 'src/providers/ui/__testutils__/inkHookHarness.js'
import { useRampedNumber } from 'src/terminal/hooks/useRampedNumber.js'
import { Text } from 'src/terminal/ink.js'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'

const TICK = 4321

type FakeInterval = { fn: (...args: unknown[]) => void; args: unknown[]; ms: number; cleared: boolean }

const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
let fakes: FakeInterval[] = []

beforeEach(() => {
  fakes = []
  globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms !== TICK) return realSetInterval(fn, ms, ...args)
    const fake: FakeInterval = { fn, args, ms, cleared: false }
    fakes.push(fake)
    return fake as unknown as ReturnType<typeof setInterval>
  }) as typeof setInterval
  globalThis.clearInterval = ((id: unknown) => {
    const fake = fakes.find(f => f === id)
    if (fake) fake.cleared = true
    else realClearInterval(id as ReturnType<typeof setInterval>)
  }) as typeof clearInterval
})

const mounted: MountedHook[] = []
afterEach(async () => {
  while (mounted.length > 0) await mounted.pop()!.cleanup()
  for (const fake of fakes) fake.cleared = true
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
})

function live(): FakeInterval[] {
  return fakes.filter(f => !f.cleared)
}

function tick(): void {
  const running = live()
  expect(running.length).toBe(1)
  running[0]!.fn(...running[0]!.args)
}

let setTarget: (n: number) => void = () => {}

function Probe({ initial, step, intervalMs }: { initial: number; step?: number; intervalMs?: number }) {
  const [target, set] = React.useState(initial)
  setTarget = set
  const shown = useRampedNumber(target, step, intervalMs)
  return <Text>{`shown=${shown}`}</Text>
}

async function mount(node: React.ReactNode): Promise<MountedHook> {
  const m = await mountHook(node, { columns: 40 })
  mounted.push(m)
  return m
}

async function expectShown(m: MountedHook, value: number): Promise<void> {
  await waitForCondition(() => lastFrame(m.streams.getOutput()).includes(`shown=${value} `) ||
    lastFrame(m.streams.getOutput()).trimEnd().endsWith(`shown=${value}`), {
    timeoutMs: 3000,
    label: `shown=${value}`,
  })
}

describe('useRampedNumber', () => {
  test('starts at 0 and climbs one step per interval, clamped at the target', async () => {
    const m = await mount(<Probe initial={25} step={10} intervalMs={TICK} />)
    await expectShown(m, 0)
    expect(live().map(f => f.ms)).toEqual([TICK])
    tick()
    await expectShown(m, 10)
    tick()
    await expectShown(m, 20)
    tick()
    await expectShown(m, 25)
    tick()
    await expectShown(m, 25)
  })

  test('a target of 0 shows 0 and arms no interval', async () => {
    const m = await mount(<Probe initial={0} step={10} intervalMs={TICK} />)
    await expectShown(m, 0)
    expect(fakes).toEqual([])
  })

  test('a larger target keeps climbing from where it was', async () => {
    const m = await mount(<Probe initial={20} step={10} intervalMs={TICK} />)
    tick()
    tick()
    await expectShown(m, 20)
    setTarget(35)
    await waitForCondition(() => live().length === 1 && fakes.length === 2, { label: 'new interval for the new target' })
    await expectShown(m, 20)
    tick()
    await expectShown(m, 30)
    tick()
    await expectShown(m, 35)
  })

  test('a smaller target snaps down at once, without a tick', async () => {
    const m = await mount(<Probe initial={30} step={10} intervalMs={TICK} />)
    tick()
    tick()
    tick()
    await expectShown(m, 30)
    setTarget(12)
    await expectShown(m, 12)
  })

  test('a target that drops to 0 resets to 0 and clears the interval', async () => {
    const m = await mount(<Probe initial={30} step={10} intervalMs={TICK} />)
    tick()
    await expectShown(m, 10)
    setTarget(0)
    await expectShown(m, 0)
    expect(live()).toEqual([])
  })

  test('unmounting clears the interval', async () => {
    const m = await mount(<Probe initial={30} step={10} intervalMs={TICK} />)
    await expectShown(m, 0)
    expect(live().length).toBe(1)
    await m.cleanup()
    expect(live()).toEqual([])
  })

  test('by default it climbs 500 every 100 ms', async () => {
    const m = await mount(<Probe initial={1200} />)
    await expectShown(m, 0)
    await expectShown(m, 500)
    await expectShown(m, 1000)
    await expectShown(m, 1200)
  })
})

// RED until the hook honors `prefersReducedMotion`. The control is 'starts at
// 0 and climbs one step per interval, clamped at the target' above.
describe('with reduced motion', () => {
  function reduced(node: React.ReactNode): React.ReactNode {
    const state = getDefaultAppState()
    return (
      <AppStateProvider initialState={{ ...state, settings: { ...state.settings, prefersReducedMotion: true } }}>
        {node}
      </AppStateProvider>
    )
  }

  function shown(m: MountedHook): string | undefined {
    return lastFrame(m.streams.getOutput()).match(/shown=(\d+)/)?.[1]
  }

  test('the value shows its target at once, with no tick', async () => {
    const m = await mount(reduced(<Probe initial={25} step={10} intervalMs={TICK} />))
    await Bun.sleep(50)
    expect(shown(m)).toBe('25')
  })

  test('a new target is shown at once, with no tick', async () => {
    const m = await mount(reduced(<Probe initial={25} step={10} intervalMs={TICK} />))
    await Bun.sleep(30)
    setTarget(40)
    await Bun.sleep(50)
    expect(shown(m)).toBe('40')
  })
})
