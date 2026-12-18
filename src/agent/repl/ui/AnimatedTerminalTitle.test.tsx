// Characterization of AnimatedTerminalTitle as it behaves today: the title it
// writes, the two-glyph prefix it cycles every 960 ms while a query runs, and
// when it does not animate at all.
//
// Determinism: the suite provides its own TerminalWriteContext (recording the
// raw title writes) and TerminalFocusContext (to blur the terminal). Only the
// `setInterval` calls with the component's 960 ms delay are intercepted, so a
// test fires the ticks itself; every other timer goes to the real scheduler.
// The interceptor is removed in `afterEach`, and an intercepted timer never
// reaches the real scheduler, so nothing it armed fires after the file ends.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import * as React from 'react'

import {
  AnimatedTerminalTitle,
  TITLE_ANIMATION_FRAMES,
  TITLE_ANIMATION_INTERVAL_MS,
  TITLE_STATIC_PREFIX,
} from 'src/agent/repl/ui/AnimatedTerminalTitle.js'
import { type MountedHook, mountHook, waitForCondition } from 'src/providers/ui/__testutils__/inkHookHarness.js'
import TerminalFocusContext from 'src/terminal/ink/components/TerminalFocusContext.js'
import { TerminalWriteProvider } from 'src/terminal/ink/useTerminalNotification.js'
import { AppStateProvider, getDefaultAppState } from 'src/terminal/state/AppState.js'

type FakeInterval = { fn: (...args: unknown[]) => void; args: unknown[]; ms: number; cleared: boolean }

const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
let fakes: FakeInterval[] = []

beforeEach(() => {
  fakes = []
  globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (ms !== 960) return realSetInterval(fn, ms, ...args)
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

const TITLE_RE = /^\u001b\]0;(.*?)(?:\u0007|\u001b\\)$/s

type Props = React.ComponentProps<typeof AnimatedTerminalTitle>
let rerender: (props: Props) => void = () => {}

function Harness({ initial, focused, writes }: { initial: Props; focused: boolean; writes: string[] }) {
  const [props, setProps] = React.useState(initial)
  rerender = setProps
  return (
    <TerminalWriteProvider value={data => writes.push(data)}>
      <TerminalFocusContext.Provider value={{ isTerminalFocused: focused, terminalFocusState: focused ? 'focused' : 'blurred' }}>
        <AnimatedTerminalTitle {...props} />
      </TerminalFocusContext.Provider>
    </TerminalWriteProvider>
  )
}

async function mount(props: Props, focused = true, reducedMotion = false): Promise<{ titles: () => string[] }> {
  const writes: string[] = []
  const state = getDefaultAppState()
  const initialState = reducedMotion ? { ...state, settings: { ...state.settings, prefersReducedMotion: true } } : state
  const m = await mountHook(
    <AppStateProvider initialState={initialState}>
      <Harness initial={props} focused={focused} writes={writes} />
    </AppStateProvider>,
    { columns: 40 },
  )
  mounted.push(m)
  // Let the first commit's effects run.
  await Bun.sleep(20)
  return {
    titles: () => writes.map(w => w.match(TITLE_RE)?.[1] ?? `<raw ${JSON.stringify(w)}>`),
  }
}

async function waitForTitles(titles: () => string[], count: number): Promise<string[]> {
  await waitForCondition(() => titles().length >= count, { timeoutMs: 3000, label: `${count} title writes` })
  return titles()
}

describe('AnimatedTerminalTitle — constants', () => {
  test('two braille frames, a static ✳ and a 960 ms period', () => {
    expect([...TITLE_ANIMATION_FRAMES]).toEqual(['⠂', '⠐'])
    expect(TITLE_STATIC_PREFIX).toBe('✳')
    expect(TITLE_ANIMATION_INTERVAL_MS).toBe(960)
  })
})

describe('AnimatedTerminalTitle — idle', () => {
  test('writes the title behind the static ✳ and arms no interval', async () => {
    const { titles } = await mount({ isAnimating: false, title: 'my session', disabled: false })
    expect(await waitForTitles(titles, 1)).toEqual(['✳ my session'])
    expect(fakes).toEqual([])
  })

  test('disabled writes no title at all', async () => {
    const { titles } = await mount({ isAnimating: true, title: 'my session', disabled: true })
    await Bun.sleep(20)
    expect(titles()).toEqual([])
    expect(fakes).toEqual([])
  })

  test('ANSI in the title is stripped before it is written', async () => {
    const { titles } = await mount({ isAnimating: false, title: '\u001b[31mred\u001b[39m', disabled: false })
    expect(await waitForTitles(titles, 1)).toEqual(['✳ red'])
  })
})

describe('AnimatedTerminalTitle — animating', () => {
  test('starts on the first frame and cycles the two frames every 960 ms', async () => {
    const { titles } = await mount({ isAnimating: true, title: 'busy', disabled: false })
    expect(await waitForTitles(titles, 1)).toEqual(['⠂ busy'])
    expect(live().map(f => f.ms)).toEqual([960])
    live()[0]!.fn(...live()[0]!.args)
    expect(await waitForTitles(titles, 2)).toEqual(['⠂ busy', '⠐ busy'])
    live()[0]!.fn(...live()[0]!.args)
    expect(await waitForTitles(titles, 3)).toEqual(['⠂ busy', '⠐ busy', '⠂ busy'])
  })

  test('a blurred terminal shows the first frame but arms no interval', async () => {
    const { titles } = await mount({ isAnimating: true, title: 'busy', disabled: false }, false)
    expect(await waitForTitles(titles, 1)).toEqual(['⠂ busy'])
    expect(fakes).toEqual([])
  })

  test('stopping clears the interval and goes back to ✳', async () => {
    const { titles } = await mount({ isAnimating: true, title: 'busy', disabled: false })
    await waitForTitles(titles, 1)
    live()[0]!.fn(...live()[0]!.args)
    await waitForTitles(titles, 2)
    rerender({ isAnimating: false, title: 'busy', disabled: false })
    expect(await waitForTitles(titles, 3)).toEqual(['⠂ busy', '⠐ busy', '✳ busy'])
    expect(live()).toEqual([])
  })

  test('a title change keeps the current frame', async () => {
    const { titles } = await mount({ isAnimating: true, title: 'one', disabled: false })
    await waitForTitles(titles, 1)
    live()[0]!.fn(...live()[0]!.args)
    await waitForTitles(titles, 2)
    rerender({ isAnimating: true, title: 'two', disabled: false })
    expect(await waitForTitles(titles, 3)).toEqual(['⠂ one', '⠐ one', '⠐ two'])
  })

  test('unmounting clears the interval', async () => {
    await mount({ isAnimating: true, title: 'busy', disabled: false })
    expect(live().length).toBe(1)
    await mounted.pop()!.cleanup()
    expect(live()).toEqual([])
  })
})

// RED until the title honors `prefersReducedMotion`. The control is
// 'starts on the first frame and cycles the two frames every 960 ms' above.
describe('with reduced motion', () => {
  test('the title is still written but never flips to the second frame', async () => {
    const { titles } = await mount({ isAnimating: true, title: 'busy', disabled: false }, true, true)
    await waitForTitles(titles, 1)
    for (let i = 0; i < 3; i++) {
      for (const fake of live()) fake.fn(...fake.args)
      await Bun.sleep(20)
    }
    const flipped = titles().filter(t => t.startsWith(TITLE_ANIMATION_FRAMES[1]))
    expect(flipped).toEqual([])
    expect(titles().every(t => t.endsWith(' busy'))).toBe(true)
  })
})
